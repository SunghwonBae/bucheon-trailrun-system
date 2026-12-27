require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { PrismaClient } = require('@prisma/client');
const cors = require('cors'); // [1] cors 불러오기

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// [3] CORS 미들웨어 적용 (HTTP API용 - scrape 호출 등)
app.use(cors({
    origin: ["https://korea-triathlon-utils.vercel.app", "http://localhost:3000"],
    credentials: true
}));

const prisma = new PrismaClient();

app.use(express.json());

// todo 라우터
const todoRouter = require('./routes/todo');
app.use('/api/todo', todoRouter);

// 크롤링 라우터
const scrapeRouter = require('./routes/scrape'); // 파일 불러오기
app.use('/api/scrape', scrapeRouter);            // 경로 연결

// [추가] 현재 활성화된 대회 연도 (DB RaceSetting.isActive 기준으로 로드)
let currentYear = new Date().getFullYear();

app.use(express.static('public'));

// [변경] DB 연동을 위한 전역 변수 초기화 (loadRaceSettings에서 덮어씀)
const DEFAULT_ADMIN_PW = process.env.DEFAULT_ADMIN_PW || "20260321";
let goalRadius = 20;
let rankLimit = 5;
let seniorYear = currentYear - 48;
let FINISH_LINE = { lat: 37.503, lng: 126.795 };
let isCountingDown = false; // [추가] 카운트다운 진행 상태
let isRegistrationClosed = false; // [추가] 선수 직접 등록 마감 여부
let adminPw = DEFAULT_ADMIN_PW;

// [추가] 기록증 양식지 기본 인쇄 설정값
const DEFAULT_PRINT_SETTINGS = {
    info_top: 450,
    info_left: 300,
    info_lineheight: 2.0,
    info_size: 30,
    date_top: 800,
    date_left: 320,
    input_year: 2026,
    input_month: 3,
    input_day: 21,
    input_gap: 60
};
let printSettings = { ...DEFAULT_PRINT_SETTINGS, input_year: currentYear };

function resolveAdminPw(rawPw) {
    const trimmed = typeof rawPw === 'string' ? rawPw.trim() : '';
    return trimmed || DEFAULT_ADMIN_PW;
}

// [추가] 전화번호 숫자 정규화 헬퍼
function normalizePhoneDigits(rawPhone) {
    return String(rawPhone || '').replace(/\D/g, '');
}

// [추가] 선수 부문 판별 함수 (청년부 / 장년부 / 여성부)
function getRunnerDivision(gender, birthYear, targetSeniorYear = seniorYear) {
    if (gender === '여') return '여성부';
    const parsedBirth = Number(birthYear);
    if (!Number.isNaN(parsedBirth) && parsedBirth <= Number(targetSeniorYear)) {
        return '장년부';
    }
    return '청년부';
}

function applyRaceSettingValues(settings) {
    currentYear = settings.year;
    isRegistrationClosed = Boolean(settings.isRegistrationClosed);
    goalRadius = settings.goalRadius;
    rankLimit = settings.rankLimit;
    seniorYear = settings.seniorYear;
    adminPw = resolveAdminPw(settings.adminPw);
    FINISH_LINE = { lat: settings.finishLineLat, lng: settings.finishLineLng };
    if (settings.printSettings) {
        printSettings = typeof settings.printSettings === 'string'
            ? JSON.parse(settings.printSettings)
            : settings.printSettings;
    } else {
        printSettings = { ...DEFAULT_PRINT_SETTINGS, input_year: currentYear };
    }
}

// [함수] 대회 설정 로드 (DB 연동)
async function loadRaceSettings() {
    try {
        let settings = await prisma.raceSetting.findFirst({
            where: { isActive: true },
            orderBy: { year: 'desc' }
        });

        if (!settings) {
            settings = await prisma.raceSetting.findUnique({ where: { year: currentYear } });
            if (!settings) {
                settings = await prisma.raceSetting.findFirst({ orderBy: { year: 'desc' } });
            }
            if (!settings) {
                settings = await prisma.raceSetting.create({
                    data: {
                        year: currentYear,
                        isActive: true,
                        goalRadius,
                        rankLimit,
                        seniorYear,
                        finishLineLat: FINISH_LINE.lat,
                        finishLineLng: FINISH_LINE.lng,
                        adminPw: DEFAULT_ADMIN_PW,
                        printSettings: printSettings
                    }
                });
            } else {
                settings = await prisma.raceSetting.update({
                    where: { year: settings.year },
                    data: { isActive: true }
                });
            }
        }

        applyRaceSettingValues(settings);
        console.log(`[설정 로드] ${currentYear}년도 설정 적용: 반경 ${goalRadius}m, 장년 ${seniorYear}년생, 순위 ${rankLimit}위, 인쇄설정 적용 완료`);
    } catch (err) {
        console.error("설정 로드 실패:", err);
    }
}

// [함수] 활성 대회 연도 전환
async function switchRaceYear(targetYear) {
    const nextYear = Number(targetYear);
    if (!Number.isInteger(nextYear) || nextYear < 2000 || nextYear > 2100) {
        throw new Error('올바른 연도(2000~2100)를 입력해주세요.');
    }

    const fallbackPrintSettings = { ...DEFAULT_PRINT_SETTINGS, ...printSettings, input_year: nextYear };
    const settings = await prisma.$transaction(async (tx) => {
        await tx.raceSetting.updateMany({ data: { isActive: false } });
        const existing = await tx.raceSetting.findUnique({ where: { year: nextYear } });
        if (existing) {
            return tx.raceSetting.update({
                where: { year: nextYear },
                data: { isActive: true }
            });
        }
        return tx.raceSetting.create({
            data: {
                year: nextYear,
                isActive: true,
                goalRadius,
                rankLimit,
                seniorYear: nextYear - 48,
                finishLineLat: FINISH_LINE.lat,
                finishLineLng: FINISH_LINE.lng,
                adminPw: DEFAULT_ADMIN_PW,
                printSettings: fallbackPrintSettings
            }
        });
    });

    applyRaceSettingValues(settings);
    console.log(`[연도 전환] 활성 대회 연도가 ${currentYear}년으로 변경되었습니다.`);
    return settings;
}

// server.js 상단에 좌표 계산 함수 추가
function getDistance(lat1, lon1, lat2, lon2) {
    const R = 6371e3; // 지구 반지름 (미터)
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
              Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
              Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c; // 거리(m) 반환
}

// [추가] 강제로 KST(한국 시간) Date 객체를 반환하는 함수
function getKstDate() {
    const now = new Date();
    return new Date(now.getTime() + 9 * 60 * 60 * 1000);
}

// [함수] 모든 대회 데이터(입상자, 미골인자, 전체 골인자) 가져오기
async function getRaceData() {
    const maleSenior = await prisma.trailRunner.findMany({
        where: { raceYear: currentYear, gender: '남', birthYear: { lte: seniorYear }, finishTime: { not: null } },
        orderBy: { finishTime: 'asc' }, take: rankLimit
    });
    const maleJunior = await prisma.trailRunner.findMany({
        where: { raceYear: currentYear, gender: '남', birthYear: { gte: seniorYear + 1 }, finishTime: { not: null } },
        orderBy: { finishTime: 'asc' }, take: rankLimit
    });
    const female = await prisma.trailRunner.findMany({
        where: { raceYear: currentYear, gender: '여', finishTime: { not: null } },
        orderBy: { finishTime: 'asc' }, take: rankLimit
    });

    const notFinished = await prisma.trailRunner.findMany({
        where: { raceYear: currentYear, finishTime: null, startTime: { not: null } },
        orderBy: { bibNumber: 'asc' }
    });

    const allFinished = await prisma.trailRunner.findMany({
        where: { raceYear: currentYear, finishTime: { not: null } },
        orderBy: { finishTime: 'desc' }
    });

    return { maleSenior, maleJunior, female, notFinished, allFinished };
}

// [변경] 전체 명단 공개 브로드캐스트 중단 -> 관리자 화면 갱신 신호만 전송
async function broadcastPublicRunners() {
    io.emit('runners_changed');
}

// [API] 현재 대회 설정 조회
app.get('/api/race-settings', (req, res) => {
    res.json({
        raceYear: currentYear,
        isRegistrationClosed,
        rankLimit,
        seniorYear,
        goalRadius,
        finishLine: FINISH_LINE,
        printSettings
    });
});

// [변경] 공개용 등록 선수 전체 목록 조회 차단 (선수조회 API로 대체)
app.get('/api/runners/public', async (req, res) => {
    return res.status(403).json({
        error: '개인정보 보호를 위해 전체 등록 명단은 관리자만 조회할 수 있습니다. [선수조회] 기능을 이용해주세요.'
    });
});

// [추가] 일반 선수 본인 등록 정보 조회 (이름 + 전화번호 일치 시 반환)
app.post('/api/runners/lookup', async (req, res) => {
    try {
        const name = String(req.body?.name || '').trim();
        const phoneDigits = normalizePhoneDigits(req.body?.phone);

        if (!name) {
            return res.status(400).json({ error: '선수 이름을 입력해주세요.' });
        }
        if (phoneDigits.length < 10) {
            return res.status(400).json({ error: '올바른 핸드폰 번호를 입력해주세요.' });
        }

        const candidates = await prisma.trailRunner.findMany({
            where: {
                raceYear: currentYear,
                name
            },
            select: {
                id: true,
                bibNumber: true,
                name: true,
                gender: true,
                birthYear: true,
                affiliation: true,
                phone: true,
                paymentStatus: true
            }
        });

        const matched = candidates.filter(
            (r) => normalizePhoneDigits(r.phone) === phoneDigits
        );

        if (matched.length === 0) {
            return res.status(404).json({ error: '일치하는 등록 정보를 찾을 수 없습니다.' });
        }

        if (matched.length > 1) {
            return res.status(409).json({
                error: '동일한 이름과 전화번호로 등록된 건이 여러 건 있습니다. 관리자에게 문의해주세요.'
            });
        }

        const target = matched[0];
        const division = getRunnerDivision(target.gender, target.birthYear, seniorYear);
        const displayBibNumber = !isRegistrationClosed
            ? '[마감후배정]'
            : (target.bibNumber || '[마감후배정]');

        return res.json({
            runner: {
                id: target.id,
                name: target.name,
                gender: target.gender,
                birthYear: target.birthYear,
                division,
                affiliation: target.affiliation || '없음',
                paymentStatus: target.paymentStatus,
                bibNumber: displayBibNumber,
                displayBibNumber
            }
        });
    } catch (err) {
        console.error('선수 조회 실패:', err);
        return res.status(500).json({ error: '선수 조회 중 오류가 발생했습니다.' });
    }
});

function normalizeConsentFields(body = {}) {
    const data = {};
    if (body.birthDate !== undefined) {
        const trimmed = String(body.birthDate ?? '').trim();
        data.birthDate = trimmed || null;
    }
    if (body.emergencyContact !== undefined) {
        const trimmed = String(body.emergencyContact ?? '').trim();
        data.emergencyContact = trimmed || null;
    }
    if (body.privacyAgreed !== undefined) {
        data.privacyAgreed = Boolean(body.privacyAgreed);
    }
    if (body.pledgeAgreed !== undefined) {
        data.pledgeAgreed = Boolean(body.pledgeAgreed);
    }
    if (body.agreedAt !== undefined) {
        data.agreedAt = body.agreedAt ? new Date(body.agreedAt) : null;
    } else if (data.privacyAgreed === true && data.pledgeAgreed === true) {
        data.agreedAt = getKstDate();
    }
    return data;
}

// [API] 선수 직접 등록 (배번은 마감 후 부문별 일괄 배정하므로 등록 시점에는 미부여)
app.post('/api/runners/register', async (req, res) => {
    try {
        const activeSetting = await prisma.raceSetting.findFirst({
            where: { isActive: true },
            orderBy: { year: 'desc' }
        });
        const targetYear = activeSetting ? activeSetting.year : currentYear;
        const raceSetting = activeSetting || await prisma.raceSetting.findUnique({ where: { year: targetYear } });

        const closed = Boolean((raceSetting && raceSetting.isRegistrationClosed) || isRegistrationClosed);
        if (closed) {
            return res.status(403).json({ error: '선수 등록이 마감되었습니다. 관리자에게 문의해주세요.' });
        }
        if (raceSetting && raceSetting.startTime) {
            return res.status(403).json({ error: '대회가 이미 출발하여 신규 등록할 수 없습니다.' });
        }

        const name = String(req.body.name || '').trim();
        const gender = String(req.body.gender || '').trim();
        const birthYear = Number(req.body.birthYear);
        const affiliation = String(req.body.affiliation || '').trim();
        const phone = String(req.body.phone || '').trim();
        const activeSeniorYear = raceSetting ? raceSetting.seniorYear : seniorYear;

        if (!name) return res.status(400).json({ error: '이름을 입력해주세요.' });
        if (gender !== '남' && gender !== '여') return res.status(400).json({ error: '성별을 선택해주세요.' });
        if (!Number.isInteger(birthYear) || birthYear < 1900 || birthYear > targetYear) {
            return res.status(400).json({ error: '올바른 출생년도를 입력해주세요.' });
        }
        if (!phone) return res.status(400).json({ error: '연락처를 입력해주세요.' });

        const division = getRunnerDivision(gender, birthYear, activeSeniorYear);
        const pendingBibNumber = `PENDING_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        const consentData = normalizeConsentFields(req.body);

        const createdRunner = await prisma.trailRunner.create({
            data: {
                raceYear: targetYear,
                bibNumber: pendingBibNumber,
                name,
                gender,
                birthYear,
                affiliation: affiliation || '없음',
                phone,
                paymentStatus: 'N',
                ...consentData,
                createdAt: getKstDate()
            },
            select: {
                id: true,
                bibNumber: true,
                name: true,
                gender: true,
                birthYear: true,
                birthDate: true,
                affiliation: true,
                emergencyContact: true,
                privacyAgreed: true,
                pledgeAgreed: true,
                agreedAt: true,
                paymentStatus: true
            }
        });

        await broadcastPublicRunners();
        res.status(201).json({
            message: `${createdRunner.name}님(${division}) 등록이 완료되었습니다. 배번은 접수마감후 일괄발표합니다.`,
            runner: {
                ...createdRunner,
                division,
                displayBibNumber: '[마감후배정]'
            }
        });
    } catch (err) {
        console.error('선수 등록 실패:', err);
        if (err.code === 'P2002') {
            return res.status(409).json({ error: '중복된 등록 정보가 있습니다. 잠시 후 다시 시도해주세요.' });
        }
        res.status(500).json({ error: '선수 등록 중 오류가 발생했습니다.' });
    }
});

// [API] 접수 마감 후 부문(청년부 / 장년부 / 여성부)별 배번 일괄 부여
app.post('/api/runners/assign-bibs', async (req, res) => {
    try {
        const raceSetting = await prisma.raceSetting.findUnique({ where: { year: currentYear } });
        const closed = Boolean((raceSetting && raceSetting.isRegistrationClosed) || isRegistrationClosed);
        if (!closed) {
            return res.status(400).json({ error: '접수 마감 후에만 배번을 일괄 부여할 수 있습니다.' });
        }

        const startBib = Number(req.body?.startBib) > 0 ? Number(req.body.startBib) : 101;
        const activeSeniorYear = raceSetting?.seniorYear ?? seniorYear;

        const runners = await prisma.trailRunner.findMany({
            where: { raceYear: currentYear },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
        });

        const divisionOrder = { '청년부': 1, '장년부': 2, '여성부': 3 };
        const sorted = [...runners].sort((a, b) => {
            const divA = getRunnerDivision(a.gender, a.birthYear, activeSeniorYear);
            const divB = getRunnerDivision(b.gender, b.birthYear, activeSeniorYear);
            if (divisionOrder[divA] !== divisionOrder[divB]) {
                return divisionOrder[divA] - divisionOrder[divB];
            }
            return Number(a.id) - Number(b.id);
        });

        const nonce = Date.now();
        const assignments = sorted.map((runner, idx) => ({
            id: runner.id,
            tmpBib: `__TMP_${nonce}_${runner.id}`,
            bibNumber: String(startBib + idx)
        }));

        await prisma.$transaction(async (tx) => {
            // 1단계: 기존 배번(101, 102 등)과 충돌하지 않도록 전체를 임시 배번으로 변경
            for (const item of assignments) {
                await tx.trailRunner.update({
                    where: { id: item.id },
                    data: { bibNumber: item.tmpBib }
                });
            }
            // 2단계: 부문 정렬 순서대로 새 배번 일괄 부여
            for (const item of assignments) {
                await tx.trailRunner.update({
                    where: { id: item.id },
                    data: { bibNumber: item.bibNumber }
                });
            }
        });

        await broadcastPublicRunners();
        res.json({
            message: `총 ${assignments.length}명의 부문별 배번(${startBib}번부터)이 새로 부여되었습니다.`,
            assignedCount: assignments.length
        });
    } catch (err) {
        console.error('부문별 배번 부여 실패:', err);
        if (err.code === 'P2002') {
            return res.status(409).json({ error: '배번 중복 충돌이 발생했습니다.' });
        }
        res.status(500).json({ error: '부문별 배번 부여 중 오류가 발생했습니다.' });
    }
});

// [API] 모든 선수 목록 가져오기
app.get('/api/runners', async (req, res) => {
    const runners = await prisma.trailRunner.findMany({
        where: { raceYear: currentYear },
        orderBy: { id: 'asc' }
    });
    const enriched = runners.map((r) => ({
        ...r,
        division: getRunnerDivision(r.gender, r.birthYear, seniorYear)
    }));
    res.json(enriched);
});

// [API] 선수 정보 수정 (인라인)
app.put('/api/runners/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { paymentStatus, bibNumber, name, gender, birthYear, affiliation, phone } = req.body;
        const consentData = normalizeConsentFields(req.body);

        const data = {
            ...(bibNumber !== undefined && { bibNumber: String(bibNumber).trim() }),
            ...(name !== undefined && { name: String(name).trim() }),
            ...(gender !== undefined && { gender: String(gender).trim() }),
            ...(birthYear !== undefined && { birthYear: birthYear === '' ? null : Number(birthYear) }),
            ...(affiliation !== undefined && { affiliation: String(affiliation).trim() }),
            ...(phone !== undefined && { phone: String(phone).trim() }),
            ...(paymentStatus !== undefined && { paymentStatus }),
            ...consentData
        };

        const runner = await prisma.trailRunner.update({
            where: { id: Number(id) },
            data
        });
        res.json({ message: "수정되었습니다.", runner });
        await broadcastPublicRunners();
    } catch (err) {
        console.error(err);
        res.status(400).json({ error: "수정에 실패했습니다. 배번 중복 여부를 확인해주세요." });
    }
});

// [API] 선수 삭제
app.delete('/api/runners/:id', async (req, res) => {
    await prisma.trailRunner.delete({ where: { id: Number(req.params.id) } });
    await broadcastPublicRunners();
    res.json({ message: "삭제되었습니다." });
});

// [API] 통합 기록 초기화 (출발, 도착, 자동도착 삭제)
app.post('/api/runners/reset-records', async (req, res) => {
    await prisma.raceSetting.update({
        where: { year: currentYear },
        data: { startTime: null, finishTime: null }
    });

    await prisma.trailRunner.updateMany({
        where: { raceYear: currentYear },
        data: { startTime: null, finishTime: null, autoFinishTime: null, printCount: 0 }
    });

    io.emit('race_status', { startTime: null, finishTime: null, isStarted: false, isFinished: false });
    const newData = await getRaceData();
    io.emit('update_ui', newData);

    res.json({ message: "모든 기록이 초기화되었습니다." });
});

// [API] 기록증 인쇄 카운트 증가
app.post('/api/runners/:id/print', async (req, res) => {
    const { id } = req.params;
    const runner = await prisma.trailRunner.update({
        where: { id: Number(id) },
        data: { printCount: { increment: 1 } }
    });
    res.json({ message: "인쇄 카운트가 증가되었습니다.", printCount: runner.printCount });
});

// [API] 기록증 양식지 인쇄 설정 조회
app.get('/api/race-settings/print', async (req, res) => {
    try {
        const setting = await prisma.raceSetting.findUnique({ where: { year: currentYear } });
        if (setting && setting.printSettings) {
            printSettings = typeof setting.printSettings === 'string'
                ? JSON.parse(setting.printSettings)
                : setting.printSettings;
        }
        res.json(printSettings);
    } catch (err) {
        console.error("인쇄 설정 조회 에러:", err);
        res.json(printSettings);
    }
});

// [API] 기록증 양식지 인쇄 설정 수정
app.put('/api/race-settings/print', async (req, res) => {
    try {
        printSettings = { ...printSettings, ...req.body };
        await prisma.raceSetting.update({
            where: { year: currentYear },
            data: { printSettings }
        });
        io.emit('print_settings_changed', printSettings);
        res.json({ message: "인쇄 설정이 저장되었습니다.", printSettings });
    } catch (err) {
        console.error("인쇄 설정 저장 에러:", err);
        res.status(500).json({ error: "인쇄 설정 저장 실패" });
    }
});

// [API] 엑셀 데이터를 통한 선수 대량 등록 (Bulk Upsert)
app.post('/api/runners/bulk', async (req, res) => {
    const runners = req.body;

    try {
        const raceSetting = await prisma.raceSetting.findUnique({
            where: { year: currentYear }
        });
        const currentRaceStartTime = raceSetting ? raceSetting.startTime : null;

        const promises = runners.map(runner => {
            const parsedBirthYear = runner.birthYear ? Number(runner.birthYear) : null;
            const rawBib = runner.bibNumber != null && String(runner.bibNumber).trim() !== ''
                ? String(runner.bibNumber).trim()
                : '마감후배정';
            const consentData = normalizeConsentFields(runner);

            const updateData = {
                name: runner.name,
                gender: runner.gender,
                birthYear: Number.isNaN(parsedBirthYear) ? null : parsedBirthYear,
                affiliation: runner.affiliation,
                phone: String(runner.phone || ''),
                ...(runner.paymentStatus && { paymentStatus: runner.paymentStatus }),
                ...consentData
            };

            return prisma.trailRunner.upsert({
                where: {
                    raceYear_bibNumber: {
                        raceYear: currentYear,
                        bibNumber: rawBib
                    }
                },
                update: updateData,
                create: {
                    raceYear: currentYear,
                    bibNumber: rawBib,
                    ...updateData,
                    createdAt: getKstDate(),
                    startTime: currentRaceStartTime
                }
            });
        });

        await Promise.all(promises);
        await broadcastPublicRunners();
        res.json({ message: `${runners.length}명의 데이터가 처리되었습니다.` });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: "데이터 형식이 올바르지 않습니다." });
    }
});

// [추가] 토스뱅크 모임통장 입금 알림 파싱 함수
function parseTossDepositAlert(rawText) {
    const text = String(rawText || '').replace(/\s+/g, ' ').trim();
    if (!text.includes('입금')) return null;

    const amountMatch = text.match(/([\d,]+)\s*원\s*입금/);
    if (!amountMatch) return null;
    const amount = Number(amountMatch[1].replace(/,/g, ''));

    const senderBlockMatch = text.match(/입금\s+(.+?)\s*(?:→|->)/);
    if (!senderBlockMatch) return null;

    const rawSender = senderBlockMatch[1].trim();
    const outerName = rawSender.replace(/\s*\(.+?\)\s*$/, '').trim();
    const senderName = outerName || rawSender;
    const isTargetAccount = text.includes('내 부천트라이 모임통장');

    return {
        amount,
        rawSender,
        senderName,
        isTargetAccount,
        rawText: text
    };
}

// [추가] 토스 입금 알림 웹훅 -> 선수 입금여부(paymentStatus = 'Y') 자동 업데이트
app.post('/api/webhooks/toss-deposit', async (req, res) => {
    try {
        const expectedSecret = process.env.TOSS_WEBHOOK_SECRET;
        if (expectedSecret && req.headers['x-webhook-secret'] !== expectedSecret) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        const rawMessage = req.body.message ?? req.body.text ?? req.body.content ?? '';
        const parsed = parseTossDepositAlert(rawMessage);

        if (!parsed || !parsed.senderName) {
            return res.status(200).json({ updated: false, reason: '파싱 실패', rawMessage });
        }

        if (!parsed.isTargetAccount) {
            return res.status(200).json({ updated: false, reason: '대상 통장(내 부천트라이 모임통장) 입금 알림 아님', parsed });
        }

        if (parsed.amount !== 30000) {
            return res.status(200).json({ updated: false, reason: '금액 불일치(30,000원 아님)', parsed });
        }

        const matchedRunners = await prisma.trailRunner.findMany({
            where: {
                raceYear: currentYear,
                name: parsed.senderName
            }
        });

        if (matchedRunners.length === 0) {
            return res.status(200).json({ updated: false, reason: '일치하는 선수 없음', name: parsed.senderName });
        }

        if (matchedRunners.length > 1) {
            console.warn(`[입금 웹훅 보류] ${currentYear}년 동명이인(${parsed.senderName}) ${matchedRunners.length}명 발견`);
            return res.status(200).json({
                updated: false,
                reason: '동명이인 존재 - 수동 확인 필요',
                name: parsed.senderName,
                count: matchedRunners.length
            });
        }

        const target = matchedRunners[0];
        if (target.paymentStatus === 'Y') {
            return res.status(200).json({
                updated: false,
                reason: '이미 입금 확인됨',
                runnerId: target.id,
                name: target.name
            });
        }

        const updatedRunner = await prisma.trailRunner.update({
            where: { id: target.id },
            data: { paymentStatus: 'Y' }
        });

        await broadcastPublicRunners();

        return res.status(200).json({
            updated: true,
            runnerId: updatedRunner.id,
            name: updatedRunner.name,
            paymentStatus: updatedRunner.paymentStatus
        });
    } catch (err) {
        console.error('토스 입금 웹훅 처리 실패:', err);
        return res.status(500).json({ error: '서버 처리 중 오류 발생' });
    }
});

// [1회성 API] 기존 DB의 시간 데이터에 +9시간 일괄 적용 (createdAt 포함)
app.get('/api/migrate-to-kst', async (req, res) => {
    try {
        await prisma.$executeRaw`UPDATE "trail_runners" SET "startTime" = "startTime" + interval '9 hours' WHERE "startTime" IS NOT NULL`;
        await prisma.$executeRaw`UPDATE "trail_runners" SET "finishTime" = "finishTime" + interval '9 hours' WHERE "finishTime" IS NOT NULL`;
        await prisma.$executeRaw`UPDATE "trail_runners" SET "autoFinishTime" = "autoFinishTime" + interval '9 hours' WHERE "autoFinishTime" IS NOT NULL`;
        await prisma.$executeRaw`UPDATE "trail_runners" SET "createdAt" = "createdAt" + interval '9 hours'`;
        await prisma.$executeRaw`UPDATE "RaceSetting" SET "startTime" = "startTime" + interval '9 hours' WHERE "startTime" IS NOT NULL`;
        await prisma.$executeRaw`UPDATE "RaceSetting" SET "finishTime" = "finishTime" + interval '9 hours' WHERE "finishTime" IS NOT NULL`;

        res.json({ message: "DB 기존 데이터 KST(+9시간) 보정 및 createdAt 수정 완료!" });
    } catch (err) {
        console.error("KST 마이그레이션 실패:", err);
        res.status(500).json({ error: "마이그레이션 실패" });
    }
});

io.on('connection', async (socket) => {
    console.log('접속:', socket.id);

    const activeSetting = await prisma.raceSetting.findFirst({
        where: { isActive: true },
        orderBy: { year: 'desc' }
    });
    if (activeSetting) {
        applyRaceSettingValues(activeSetting);
    }
    socket.emit('receive_password', adminPw);

    socket.emit('current_settings', { raceYear: currentYear, isRegistrationClosed, rankLimit, seniorYear, goalRadius, finishLine: FINISH_LINE, printSettings });

    const raceSetting = await prisma.raceSetting.findUnique({ where: { year: currentYear } });

    if (raceSetting && raceSetting.startTime) {
        const isFinished = !!raceSetting.finishTime;
        socket.emit('race_status', {
            startTime: raceSetting.startTime,
            finishTime: raceSetting.finishTime,
            isStarted: true,
            isFinished
        });
    } else {
        socket.emit('race_status', {
            startTime: null,
            finishTime: null,
            isStarted: false,
            isFinished: false
        });
    }

    const initialData = await getRaceData();
    socket.emit('update_ui', initialData);

    socket.on('start_race', async () => {
        if (isCountingDown) return;

        const setting = await prisma.raceSetting.findUnique({
            where: { year: currentYear }
        });

        if (setting && setting.startTime) return;

        isCountingDown = true;
        let count = 5;
        io.emit('countdown', count);

        const interval = setInterval(async () => {
            count--;
            if (count > 0) {
                io.emit('countdown', count);
            } else {
                clearInterval(interval);
                isCountingDown = false;
                io.emit('countdown', 0);

                const now = getKstDate();

                await prisma.raceSetting.update({
                    where: { year: currentYear },
                    data: { startTime: now, finishTime: null }
                });

                await prisma.trailRunner.updateMany({
                    where: { raceYear: currentYear },
                    data: { startTime: now }
                });
                io.emit('race_status', { startTime: now, finishTime: null, isStarted: true, isFinished: false });
            }
        }, 1000);
    });

    socket.on('reset_race', async () => {
        try {
            await prisma.raceSetting.update({
                where: { year: currentYear },
                data: { startTime: null, finishTime: null }
            });

            await prisma.trailRunner.updateMany({
                where: { raceYear: currentYear },
                data: {
                    startTime: null,
                    finishTime: null,
                    autoFinishTime: null,
                    printCount: 0
                }
            });
            io.emit('race_reset_complete');
            console.log("전체 기록이 초기화되었습니다.");
        } catch (err) {
            console.error("리셋 실패:", err);
        }
    });

    socket.on('finish_race', async () => {
        try {
            const now = getKstDate();

            await prisma.raceSetting.update({
                where: { year: currentYear },
                data: { finishTime: now }
            });

            await prisma.trailRunner.updateMany({
                where: { raceYear: currentYear, startTime: { not: null }, finishTime: null },
                data: { finishTime: now }
            });

            const setting = await prisma.raceSetting.findUnique({ where: { year: currentYear } });
            io.emit('race_status', { startTime: setting.startTime, finishTime: setting.finishTime, isStarted: true, isFinished: true });

            const newData = await getRaceData();
            io.emit('update_ui', newData);
        } catch (err) {
            console.error("대회 종료 처리 실패:", err);
        }
    });

    socket.on('player_location', async (data) => {
        const { bibNumber, lat, lng } = data;
        const runner = await prisma.trailRunner.findFirst({ where: { raceYear: currentYear, bibNumber: String(bibNumber) } });

        if (runner && runner.startTime) {
            const distance = getDistance(lat, lng, FINISH_LINE.lat, FINISH_LINE.lng);
            const nowKst = getKstDate();
            const diffMinutes = (nowKst - new Date(runner.startTime)) / (1000 * 60);

            socket.emit('distance_update', { distance: Math.round(distance) });

            socket.broadcast.emit('update_runner_map', {
                bibNumber: runner.bibNumber,
                name: runner.name,
                lat: lat,
                lng: lng
            });

            if (diffMinutes >= 30 && distance <= goalRadius && !runner.autoFinishTime) {
                await prisma.trailRunner.update({
                    where: { id: runner.id },
                    data: { autoFinishTime: getKstDate() }
                });
                const newData = await getRaceData();
                io.emit('update_ui', newData);
                socket.emit('auto_goal_success', { name: runner.name });
            }
        }
    });

    socket.on('sos_signal', async (data) => {
        const { bibNumber, lat, lng } = data;
        const runner = await prisma.trailRunner.findFirst({ where: { raceYear: currentYear, bibNumber: String(bibNumber) } });

        if (runner) {
            console.log(`[SOS] ${runner.name}(${bibNumber}) 선수 긴급 호출!`);
            io.emit('sos_alert', { bibNumber, name: runner.name, phone: runner.phone, lat, lng });
        }
    });

    socket.on('update_radius', async (newRadius) => {
        goalRadius = Number(newRadius);
        await prisma.raceSetting.update({
            where: { year: currentYear },
            data: { goalRadius }
        });
        io.emit('radius_changed', goalRadius);
    });

    socket.on('update_finish_line', async (coords) => {
        FINISH_LINE = coords;
        await prisma.raceSetting.update({
            where: { year: currentYear },
            data: { finishLineLat: coords.lat, finishLineLng: coords.lng }
        });
        io.emit('finish_line_changed', FINISH_LINE);
    });

    // [이벤트] 선수 도착 처리 (수동 배번 입력 -> 자동기록증 출력 대상)
    socket.on('runner_arrived', async (bibNumber) => {
        try {
            const runner = await prisma.trailRunner.findFirst({
                where: { raceYear: currentYear, bibNumber: String(bibNumber) }
            });

            if (runner) {
                if (!runner.startTime) {
                    socket.emit('error_msg', '대회가 아직 시작되지 않았습니다!');
                    return;
                }

                if (!runner.finishTime) {
                    const updatedRunner = await prisma.trailRunner.update({
                        where: { id: runner.id },
                        data: { finishTime: getKstDate() }
                    });

                    io.emit('runner_finished', { ...updatedRunner, source: 'manual' });

                    const newData = await getRaceData();
                    io.emit('update_ui', newData);
                } else {
                    socket.emit('error_msg', '이미 골인한 선수입니다.');
                }
            } else {
                socket.emit('error_msg', '배번을 확인해주세요.');
            }
        } catch (err) {
            console.error(err);
        }
    });

    // [추가] 완주 기록 취소 (음성인식/관리자)
    socket.on('cancel_runner_finish', async (bibNumber) => {
        try {
            const runner = await prisma.trailRunner.findFirst({
                where: { raceYear: currentYear, bibNumber: String(bibNumber) }
            });

            if (runner) {
                if (runner.finishTime) {
                    await prisma.trailRunner.update({
                        where: { id: runner.id },
                        data: { finishTime: null }
                    });
                    io.emit('runner_finish_canceled', { bibNumber: String(bibNumber) });
                    const newData = await getRaceData();
                    io.emit('update_ui', newData);
                    socket.emit('error_msg', `${bibNumber}번 완주 기록이 취소되었습니다.`);
                } else {
                    socket.emit('error_msg', '완주 기록이 없는 선수입니다.');
                }
            } else {
                socket.emit('error_msg', '배번을 확인해주세요.');
            }
        } catch (err) {
            console.error(err);
        }
    });

    socket.on('update_race_settings', async (data) => {
        if (data.rankLimit) rankLimit = Number(data.rankLimit);
        if (data.seniorYear) seniorYear = Number(data.seniorYear);

        await prisma.raceSetting.update({
            where: { year: currentYear },
            data: { rankLimit, seniorYear }
        });

        io.emit('settings_changed', { raceYear: currentYear, rankLimit, seniorYear });
        await broadcastPublicRunners();

        const newData = await getRaceData();
        io.emit('update_ui', newData);
    });

    socket.on('set_registration_closed', async (closed) => {
        try {
            isRegistrationClosed = Boolean(closed);
            await prisma.raceSetting.update({
                where: { year: currentYear },
                data: { isRegistrationClosed }
            });
            io.emit('registration_status_changed', { isRegistrationClosed });
            await broadcastPublicRunners();
            console.log(`[등록 상태] ${currentYear}년도 선수 등록이 ${isRegistrationClosed ? '마감' : '재개'}되었습니다.`);
        } catch (err) {
            console.error("등록 상태 변경 실패:", err);
            socket.emit('error_msg', '등록 상태 변경에 실패했습니다.');
        }
    });

    socket.on('change_race_year', async (targetYear) => {
        try {
            const setting = await switchRaceYear(targetYear);
            io.emit('receive_password', adminPw);
            io.emit('current_settings', {
                raceYear: currentYear,
                isRegistrationClosed,
                rankLimit,
                seniorYear,
                goalRadius,
                finishLine: FINISH_LINE,
                printSettings
            });
            io.emit('settings_changed', { raceYear: currentYear, isRegistrationClosed, rankLimit, seniorYear });
            io.emit('registration_status_changed', { isRegistrationClosed });
            io.emit('print_settings_changed', printSettings);
            io.emit('race_status', {
                startTime: setting.startTime,
                finishTime: setting.finishTime,
                isStarted: !!setting.startTime,
                isFinished: !!setting.finishTime
            });
            const newData = await getRaceData();
            io.emit('update_ui', newData);
            await broadcastPublicRunners();
        } catch (err) {
            console.error("연도 전환 실패:", err);
            socket.emit('error_msg', err.message || '연도 전환에 실패했습니다.');
        }
    });

    socket.on('get_runner_info', async (bib) => {
        try {
            const runner = await prisma.trailRunner.findFirst({ where: { raceYear: currentYear, bibNumber: String(bib) } });
            if (runner) {
                let record = "-";
                if (runner.finishTime && runner.startTime) {
                    const diff = new Date(runner.finishTime) - new Date(runner.startTime);
                    record = new Date(diff).toISOString().substr(11, 8);
                }
                socket.emit('runner_info_res', { ...runner, finishRecord: record });
            } else {
                socket.emit('runner_info_res', null);
            }
        } catch (err) {
            console.error(err);
        }
    });

    socket.on('get_print_settings', () => {
        socket.emit('print_settings_res', printSettings);
    });

    socket.on('update_print_settings', async (newSettings) => {
        try {
            printSettings = { ...printSettings, ...newSettings };
            await prisma.raceSetting.update({
                where: { year: currentYear },
                data: { printSettings }
            });
            io.emit('print_settings_changed', printSettings);
            console.log(`[인쇄 설정 저장] ${currentYear}년도 인쇄 설정이 RaceSetting에 저장되었습니다.`);
        } catch (err) {
            console.error("인쇄 설정 저장 실패:", err);
        }
    });

    socket.on('reset_print_settings', async () => {
        try {
            printSettings = { ...DEFAULT_PRINT_SETTINGS, input_year: currentYear };
            await prisma.raceSetting.update({
                where: { year: currentYear },
                data: { printSettings }
            });
            io.emit('print_settings_changed', printSettings);
            console.log(`[인쇄 설정 초기화] RaceSetting 인쇄 설정이 기본값으로 초기화되었습니다.`);
        } catch (err) {
            console.error("인쇄 설정 초기화 실패:", err);
        }
    });
});

const PORT = process.env.PORT || 3000;
loadRaceSettings().then(() => {
    server.listen(PORT, () => console.log(`서버 실행 중: ${PORT}`));
});