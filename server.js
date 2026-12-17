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
// 특정 도메인만 허용하려면 아래 주석을 해제하고 사용하세요. (보안상 추천)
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
let goalRadius = 20; 
let rankLimit = 5;   
let seniorYear = currentYear - 48; 
let FINISH_LINE = { lat: 37.503, lng: 126.795 }; 
let isCountingDown = false; // [추가] 카운트다운 진행 상태
let isRegistrationClosed = false; // [추가] 선수 직접 등록 마감 여부
let adminPw = "20260321";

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

function applyRaceSettingValues(settings) {
    currentYear = settings.year;
    isRegistrationClosed = Boolean(settings.isRegistrationClosed);
    goalRadius = settings.goalRadius;
    rankLimit = settings.rankLimit;
    seniorYear = settings.seniorYear;
    adminPw = settings.adminPw;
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
                        adminPw: "20260321",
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
                adminPw,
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
    const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
              Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
              Math.sin(dLon/2) * Math.sin(dLon/2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
    return R * c; // 거리(m) 반환
}

// [추가] 강제로 KST(한국 시간) Date 객체를 반환하는 함수
function getKstDate() {
    const now = new Date();
    // 현재 UTC 시간에 9시간(32,400,000 밀리초)을 더합니다.
    return new Date(now.getTime() + 9 * 60 * 60 * 1000);
}


// [함수] 모든 대회 데이터(입상자, 미골인자, 전체 골인자) 가져오기
async function getRaceData() {
    // 1. 부문별 입상자 (Top 5)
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

    // 2. 미골인자 목록 (출발은 했으나 도착 안 함)
    const notFinished = await prisma.trailRunner.findMany({
        where: { raceYear: currentYear, finishTime: null, startTime: { not: null } },
        orderBy: { bibNumber: 'asc' }
    });

    // 3. 전체 골인자 목록 (최신순)
    const allFinished = await prisma.trailRunner.findMany({
        where: { raceYear: currentYear, finishTime: { not: null } },
        orderBy: { finishTime: 'desc' }
    });

    return { maleSenior, maleJunior, female, notFinished, allFinished };
}

// [함수] 공개용 등록 선수 목록 조회 (전화번호 제외)
async function getPublicRegisteredRunners() {
    const runners = await prisma.trailRunner.findMany({
        where: { raceYear: currentYear },
        select: {
            id: true,
            bibNumber: true,
            name: true,
            gender: true,
            affiliation: true,
            paymentStatus: true
        }
    });
    return runners.sort((a, b) => {
        const numA = Number(a.bibNumber);
        const numB = Number(b.bibNumber);
        if (!Number.isNaN(numA) && !Number.isNaN(numB)) return numA - numB;
        return String(a.bibNumber).localeCompare(String(b.bibNumber));
    });
}

async function broadcastPublicRunners() {
    const registeredRunners = await getPublicRegisteredRunners();
    io.emit('registered_runners_updated', registeredRunners);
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

// [API] 공개용 등록 선수 목록 조회 (전화번호 제외)
app.get('/api/runners/public', async (req, res) => {
    const runners = await getPublicRegisteredRunners();
    res.json(runners);
});

// [API] 선수 직접 등록 (등록마감 전 & 대회 출발 전까지만 허용)
app.post('/api/runners/register', async (req, res) => {
    try {
        const raceSetting = await prisma.raceSetting.findUnique({ where: { year: currentYear } });
        if ((raceSetting && raceSetting.isRegistrationClosed) || isRegistrationClosed) {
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

        if (!name) return res.status(400).json({ error: '이름을 입력해주세요.' });
        if (gender !== '남' && gender !== '여') return res.status(400).json({ error: '성별을 선택해주세요.' });
        if (!Number.isInteger(birthYear) || birthYear < 1900 || birthYear > currentYear) {
            return res.status(400).json({ error: '올바른 출생년도를 입력해주세요.' });
        }
        if (!phone) return res.status(400).json({ error: '연락처를 입력해주세요.' });

        let createdRunner = null;
        for (let attempt = 0; attempt < 5; attempt++) {
            const existingRunners = await prisma.trailRunner.findMany({
                where: { raceYear: currentYear },
                select: { bibNumber: true }
            });
            let maxBib = 100;
            for (const r of existingRunners) {
                const n = Number(r.bibNumber);
                if (Number.isInteger(n) && n > maxBib) maxBib = n;
            }
            const nextBib = String(maxBib + 1);

            try {
                createdRunner = await prisma.trailRunner.create({
                    data: {
                        raceYear: currentYear,
                        bibNumber: nextBib,
                        name,
                        gender,
                        birthYear,
                        affiliation,
                        phone,
                        paymentStatus: 'N',
                        createdAt: getKstDate()
                    },
                    select: {
                        id: true,
                        bibNumber: true,
                        name: true,
                        gender: true,
                        affiliation: true,
                        paymentStatus: true
                    }
                });
                break;
            } catch (createErr) {
                if (createErr.code === 'P2002' && attempt < 4) continue;
                throw createErr;
            }
        }

        await broadcastPublicRunners();
        io.emit('runners_changed');
        res.status(201).json({
            message: `${createdRunner.name}님(배번 ${createdRunner.bibNumber}번) 등록이 완료되었습니다.`,
            runner: createdRunner
        });
    } catch (err) {
        console.error('선수 등록 실패:', err);
        res.status(500).json({ error: '선수 등록 중 오류가 발생했습니다.' });
    }
});

// [API] 모든 선수 목록 가져오기
app.get('/api/runners', async (req, res) => {
    const runners = await prisma.trailRunner.findMany({ 
        where: { raceYear: currentYear },
        orderBy: { bibNumber: 'asc' } 
    });
    res.json(runners);
});

// [API] 선수 정보 수정 (인라인)
app.put('/api/runners/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { paymentStatus, ...otherData } = req.body;
        
        const runner = await prisma.trailRunner.update({
            where: { id: Number(id) },
            data: { 
                ...otherData,
                paymentStatus: paymentStatus // Y, N, F 수정 지원
            }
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
    // [변경] RaceSetting 초기화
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
    const runners = req.body; // 엑셀에서 추출된 선수 배열
    
    try {

        // 1. [추가] 올해 대회 설정 정보를 조회하여 이미 출발했는지(startTime) 확인합니다.
        const raceSetting = await prisma.raceSetting.findUnique({
            where: { year: currentYear }
        });

        // 대회가 이미 출발했다면 해당 출발 시간을, 아직 출발 전이라면 null을 준비합니다.
        const currentRaceStartTime = raceSetting ? raceSetting.startTime : null;

        // 비즈니스 로직: 활성 대회 연도 + 배번 기준으로 있으면 업데이트, 없으면 생성
        const promises = runners.map(runner => {
            const parsedBirthYear = runner.birthYear ? Number(runner.birthYear) : null;
            return prisma.trailRunner.upsert({
                where: {
                    raceYear_bibNumber: {
                        raceYear: currentYear,
                        bibNumber: String(runner.bibNumber)
                    }
                },
                update: {
                    name: runner.name,
                    gender: runner.gender,
                    birthYear: Number.isNaN(parsedBirthYear) ? null : parsedBirthYear,
                    affiliation: runner.affiliation,
                    phone: String(runner.phone || ''),
                    ...(runner.paymentStatus && { paymentStatus: runner.paymentStatus })
                },
                create: {
                    raceYear: currentYear,
                    bibNumber: String(runner.bibNumber),
                    name: runner.name,
                    gender: runner.gender,
                    birthYear: Number.isNaN(parsedBirthYear) ? null : parsedBirthYear,
                    affiliation: runner.affiliation,
                    phone: String(runner.phone || ''),
                    ...(runner.paymentStatus && { paymentStatus: runner.paymentStatus }),
                    // 2. [추가] 신규 생성 시, 이미 출발한 대회라면 동일한 출발 시간을 부여합니다.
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

// [1회성 API] 기존 DB의 시간 데이터에 +9시간 일괄 적용 (createdAt 포함)
app.get('/api/migrate-to-kst', async (req, res) => {
    try {
        // trail_runners 테이블 (선수 기록 및 생성일) 보정
        await prisma.$executeRaw`UPDATE "trail_runners" SET "startTime" = "startTime" + interval '9 hours' WHERE "startTime" IS NOT NULL`;
        await prisma.$executeRaw`UPDATE "trail_runners" SET "finishTime" = "finishTime" + interval '9 hours' WHERE "finishTime" IS NOT NULL`;
        await prisma.$executeRaw`UPDATE "trail_runners" SET "autoFinishTime" = "autoFinishTime" + interval '9 hours' WHERE "autoFinishTime" IS NOT NULL`;
        
        // [추가] createdAt 보정 (모든 선수 데이터 대상)
        await prisma.$executeRaw`UPDATE "trail_runners" SET "createdAt" = "createdAt" + interval '9 hours'`;
        
        // RaceSetting 테이블 (대회 설정) 보정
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

    socket.emit('receive_password', adminPw);

    // 접속 시 현재 설정값 전송
    socket.emit('current_settings', { raceYear: currentYear, isRegistrationClosed, rankLimit, seniorYear, goalRadius, finishLine: FINISH_LINE, printSettings });

    // 1. 접속 시 현재 대회 상태 전송 (이미 출발했는지 확인)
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
    socket.emit('registered_runners_updated', await getPublicRegisteredRunners());

    // [이벤트] 대회 출발 버튼 클릭 시
    socket.on('start_race', async () => {

        if (isCountingDown) return; // 이미 카운트다운 중이면 무시

        // 중복 클릭 방지를 위해 서버에서도 한 번 더 체크 가능
        const setting = await prisma.raceSetting.findUnique({ 
            where: { year: currentYear } 
        });
        
        if (setting && setting.startTime) return; // 이미 시작됐다면 무시

        isCountingDown = true;
        let count = 5;
        io.emit('countdown', count); // 5초 시작 알림

        const interval = setInterval(async () => {
            count--;
            if (count > 0) {
                io.emit('countdown', count);
            } else {
                clearInterval(interval);
                isCountingDown = false;
                io.emit('countdown', 0); // 카운트다운 종료 (UI 숨김)

                //const now = new Date();
                const now = getKstDate(); // [변경] new Date() -> getKstDate()

                // [변경] RaceSetting에 시작 시간 기록
                await prisma.raceSetting.update({
                    where: { year: currentYear },
                    data: { startTime: now, finishTime: null }
                });

                // 모든 선수의 출발 시간을 현재 시간으로 설정
                await prisma.trailRunner.updateMany({
                    where: { raceYear: currentYear },
                    data: { startTime: now }
                });
                io.emit('race_status', { startTime: now, finishTime: null, isStarted: true, isFinished: false }); // 모든 클라이언트에 타이머 시작 알림
            }
        }, 1000);
    });
    // [이벤트] 전체 기록 리셋 (초기화)
    socket.on('reset_race', async () => {
        try {
            // [변경] RaceSetting 초기화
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
            // 모든 클라이언트에 리셋 상태 방송
            io.emit('race_reset_complete');
            console.log("전체 기록이 초기화되었습니다.");
        } catch (err) {
            console.error("리셋 실패:", err);
        }
    });
    
    // [이벤트] 대회 종료 (미완주자 일괄 완주 처리)
    socket.on('finish_race', async () => {
        try {
            //const now = new Date();
            const now = getKstDate(); // [변경]
            
            // [변경] RaceSetting에 종료 시간 기록
            await prisma.raceSetting.update({
                where: { year: currentYear },
                data: { finishTime: now }
            });

            // 출발은 했으나 아직 finishTime이 없는 선수들을 현재 시간으로 일괄 업데이트
            await prisma.trailRunner.updateMany({
                where: { raceYear: currentYear, startTime: { not: null }, finishTime: null },
                data: { finishTime: now }
            });
            
            // [추가] 클라이언트에 종료 상태 전송 (타이머 멈춤용)
            const setting = await prisma.raceSetting.findUnique({ where: { year: currentYear } });
            io.emit('race_status', { startTime: setting.startTime, finishTime: setting.finishTime, isStarted: true, isFinished: true });

            const newData = await getRaceData();
            io.emit('update_ui', newData);
        } catch (err) {
            console.error("대회 종료 처리 실패:", err);
        }
    });

    // [이벤트] 선수 도착 처리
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
                    // 기록 저장
                    const updatedRunner = await prisma.trailRunner.update({
                        where: { id: runner.id },
                        data: { finishTime: getKstDate() } // [변경] new Date() 대신 적용
                    });

                    // [추가] 완주 알림 전송 (UI 팝업/토스트용) - update_ui와 분리하여 이벤트 발송
                    io.emit('runner_finished', updatedRunner);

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

    // [추가] 완주 기록 취소 (음성인식)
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

    /**
     * 선수가 출발후 30분이 지나서 골인반경 20m 내에 들어오면 자동골인처리
     */
    socket.on('player_location', async (data) => {
        const { bibNumber, lat, lng } = data;
        const runner = await prisma.trailRunner.findFirst({ where: { raceYear: currentYear, bibNumber: String(bibNumber) } });

        if (runner && runner.startTime) {
            const distance = getDistance(lat, lng, FINISH_LINE.lat, FINISH_LINE.lng);
            // [변경] 현재 시간도 KST로 가져와서 비교해야 정확한 분 차이가 나옵니다.
            const nowKst = getKstDate();
            const diffMinutes = (nowKst - new Date(runner.startTime)) / (1000 * 60);

            socket.emit('distance_update', { distance: Math.round(distance) });
            
            // [추가] 관리자에게 실시간 위치 브로드캐스트 (이름, 배번, 좌표)
            // 일반 사용자에게는 보내지 않고 admin room이나 식별된 소켓에만 보내는 것이 좋으나, 
            // 여기서는 편의상 broadcast 사용 (실제 운영 시 보안 고려 필요)
            socket.broadcast.emit('update_runner_map', { 
                bibNumber: runner.bibNumber, 
                name: runner.name, 
                lat: lat, 
                lng: lng 
            });

            // [추가] 자동골인 임박 알림 (100m 이내, 30분 경과, 미완주자)
            // if (diffMinutes >= 30 && distance <= 100 && !runner.finishTime) {
            //     io.emit('runner_approaching', { 
            //         bibNumber: runner.bibNumber, 
            //         name: runner.name, 
            //         distance: Math.round(distance) 
            //     });
            // }

            // 30분 경과 및 설정된 반경 이내 진입 시 (이미 기록이 있더라도 GPX 데이터는 남김)
            if (diffMinutes >= 30 && distance <= goalRadius && !runner.autoFinishTime) {
                await prisma.trailRunner.update({
                    where: { id: runner.id },
                    data: { autoFinishTime: getKstDate() } // [변경]
                });
                const newData = await getRaceData();
                io.emit('update_ui', newData);
                socket.emit('auto_goal_success', { name: runner.name });
            }
        }
    });

    // [추가] 선수 SOS 신호 처리
    socket.on('sos_signal', async (data) => {
        const { bibNumber, lat, lng } = data;
        const runner = await prisma.trailRunner.findFirst({ where: { raceYear: currentYear, bibNumber: String(bibNumber) } });
        
        if (runner) {
            console.log(`[SOS] ${runner.name}(${bibNumber}) 선수 긴급 호출!`);
            // 모든 클라이언트(관리자, 전광판)에 알림 전송
            io.emit('sos_alert', { bibNumber, name: runner.name, phone: runner.phone, lat, lng });
        }
    });

    // [추가] 관리자 거리 설정 변경 이벤트
    socket.on('update_radius', async (newRadius) => {
        goalRadius = Number(newRadius);
        await prisma.raceSetting.update({
            where: { year: currentYear },
            data: { goalRadius }
        });
        io.emit('radius_changed', goalRadius); // 모든 관리자에게 알림
    });

    // [추가] 골인 지점 변경 이벤트
    socket.on('update_finish_line', async (coords) => {
        FINISH_LINE = coords;
        await prisma.raceSetting.update({
            where: { year: currentYear },
            data: { finishLineLat: coords.lat, finishLineLng: coords.lng }
        });
        io.emit('finish_line_changed', FINISH_LINE); // 모든 관리자에게 알림
    });

    // [추가] 대회 설정(순위, 장년기준) 변경 이벤트
    socket.on('update_race_settings', async (data) => {
        if (data.rankLimit) rankLimit = Number(data.rankLimit);
        if (data.seniorYear) seniorYear = Number(data.seniorYear);
        
        await prisma.raceSetting.update({
            where: { year: currentYear },
            data: { rankLimit, seniorYear }
        });

        // 변경된 설정 브로드캐스트 (다른 관리자 화면 동기화)
        io.emit('settings_changed', { raceYear: currentYear, rankLimit, seniorYear });
        
        // 변경된 기준에 맞춰 데이터 갱신 후 전송
        const newData = await getRaceData();
        io.emit('update_ui', newData);
    });

    // [추가] 선수 등록 마감/재개 토글 이벤트
    socket.on('set_registration_closed', async (closed) => {
        try {
            isRegistrationClosed = Boolean(closed);
            await prisma.raceSetting.update({
                where: { year: currentYear },
                data: { isRegistrationClosed }
            });
            io.emit('registration_status_changed', { isRegistrationClosed });
            console.log(`[등록 상태] ${currentYear}년도 선수 등록이 ${isRegistrationClosed ? '마감' : '재개'}되었습니다.`);
        } catch (err) {
            console.error("등록 상태 변경 실패:", err);
            socket.emit('error_msg', '등록 상태 변경에 실패했습니다.');
        }
    });

    // [추가] 활성 대회 연도 변경 이벤트
    socket.on('change_race_year', async (targetYear) => {
        try {
            const setting = await switchRaceYear(targetYear);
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


    // [추가] 개별 기록증 출력을 위한 선수 정보 조회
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

    // [추가] 인쇄 설정 조회 이벤트
    socket.on('get_print_settings', () => {
        socket.emit('print_settings_res', printSettings);
    });

    // [추가] 인쇄 설정 저장 이벤트 (RaceSetting에 반영)
    socket.on('update_print_settings', async (newSettings) => {
        try {
            printSettings = { ...printSettings, ...newSettings };
            await prisma.raceSetting.update({
                where: { year: currentYear },
                data: { printSettings }
            });
            // 다른 탭이나 창에도 변경사항 실시간 반영
            io.emit('print_settings_changed', printSettings);
            console.log(`[인쇄 설정 저장] ${currentYear}년도 인쇄 설정이 RaceSetting에 저장되었습니다.`);
        } catch (err) {
            console.error("인쇄 설정 저장 실패:", err);
        }
    });

    // [추가] 인쇄 설정 기본값 초기화 이벤트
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