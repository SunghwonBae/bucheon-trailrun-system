const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const srcDir = path.join(__dirname, '..', 'public', 'image', 'collage');
const outDir = path.join(__dirname, '..', 'public', 'image', 'collage-webp');

async function run() {
  fs.mkdirSync(outDir, { recursive: true });
  const files = fs.readdirSync(srcDir)
    .filter((f) => /\.(jpe?g)$/i.test(f))
    .sort((a, b) => a.localeCompare(b, 'en'));

  let totalIn = 0;
  let totalOut = 0;

  for (let i = 0; i < files.length; i++) {
    const srcPath = path.join(srcDir, files[i]);
    const outName = `collage-${String(i + 1).padStart(2, '0')}.webp`;
    const outPath = path.join(outDir, outName);

    const inStat = fs.statSync(srcPath);
    await sharp(srcPath)
      .rotate() // EXIF 회전 반영
      .resize({ width: 960, height: 960, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 78, effort: 4 })
      .toFile(outPath);

    const outStat = fs.statSync(outPath);
    totalIn += inStat.size;
    totalOut += outStat.size;
    console.log(`${files[i]} -> ${outName} (${(outStat.size / 1024).toFixed(0)} KB)`);
  }

  console.log(`총계: ${(totalIn / 1048576).toFixed(2)} MB -> ${(totalOut / 1048576).toFixed(2)} MB`);
}

run().catch(console.error);