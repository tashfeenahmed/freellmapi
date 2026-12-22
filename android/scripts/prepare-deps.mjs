import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const androidRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(androidRoot, '..');
const cacheDir = path.join(androidRoot, '.deps-cache');

const NODEJS_MOBILE = {
  url: 'https://github.com/nodejs-mobile/nodejs-mobile/releases/download/v18.20.4/nodejs-mobile-v18.20.4-android.zip',
  zipPath: path.join(cacheDir, 'nodejs-mobile-v18.20.4-android.zip'),
  extractDir: path.join(cacheDir, 'nodejs-mobile'),
  sha256: 'bd7321eaa1a7602fbe0bb87302df2d79d87835cf4363fbdd17c350dbb485c2af',
  sentinel: path.join(cacheDir, 'nodejs-mobile', 'include', 'node', 'node.h'),
};

const SQLITE_AMALGAMATION = {
  url: 'https://www.sqlite.org/2024/sqlite-amalgamation-3470200.zip',
  zipPath: path.join(cacheDir, 'sqlite-amalgamation-3470200.zip'),
  extractDir: path.join(cacheDir, 'sqlite3'),
  sha256: 'aa73d8748095808471deaa8e6f34aa700e37f2f787f4425744f53fdd15a89c40',
};

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').toLowerCase();
}

async function downloadAndVerify(url, destPath, expectedSha256) {
  if (fs.existsSync(destPath)) {
    const actual = sha256File(destPath);
    if (actual === expectedSha256) return;
    fs.rmSync(destPath, { force: true });
  }
  console.log(`[android-deps] Downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const tmpPath = `${destPath}.tmp`;
  fs.writeFileSync(tmpPath, buf);
  const actual = sha256File(tmpPath);
  if (actual !== expectedSha256) {
    fs.rmSync(tmpPath, { force: true });
    throw new Error(`SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actual}`);
  }
  fs.renameSync(tmpPath, destPath);
}

function extractZip(zipPath, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${targetDir.replace(/'/g, "''")}' -Force`,
      ],
      { stdio: 'inherit' },
    );
    return;
  }
  execFileSync('unzip', ['-q', '-o', zipPath, '-d', targetDir], { stdio: 'inherit' });
}

async function ensureNodejsMobile() {
  if (fs.existsSync(NODEJS_MOBILE.sentinel)) return;
  await downloadAndVerify(NODEJS_MOBILE.url, NODEJS_MOBILE.zipPath, NODEJS_MOBILE.sha256);
  fs.rmSync(NODEJS_MOBILE.extractDir, { recursive: true, force: true });
  extractZip(NODEJS_MOBILE.zipPath, NODEJS_MOBILE.extractDir);
  if (!fs.existsSync(NODEJS_MOBILE.sentinel)) {
    throw new Error(`Expected ${NODEJS_MOBILE.sentinel} after extracting nodejs-mobile`);
  }
}

async function ensureSqliteAmalgamation() {
  const targetC = path.join(SQLITE_AMALGAMATION.extractDir, 'sqlite3.c');
  const targetH = path.join(SQLITE_AMALGAMATION.extractDir, 'sqlite3.h');
  if (fs.existsSync(targetC) && fs.existsSync(targetH)) return;

  fs.mkdirSync(SQLITE_AMALGAMATION.extractDir, { recursive: true });
  const localDir = path.join(repoRoot, 'node_modules', 'better-sqlite3', 'deps', 'sqlite3');
  const localC = path.join(localDir, 'sqlite3.c');
  const localH = path.join(localDir, 'sqlite3.h');
  if (fs.existsSync(localC) && fs.existsSync(localH)) {
    fs.copyFileSync(localC, targetC);
    fs.copyFileSync(localH, targetH);
    console.log('[android-deps] Staged sqlite3.c/h from local better-sqlite3 deps');
    return;
  }

  await downloadAndVerify(
    SQLITE_AMALGAMATION.url,
    SQLITE_AMALGAMATION.zipPath,
    SQLITE_AMALGAMATION.sha256,
  );
  const tmpExtract = path.join(cacheDir, 'sqlite3-tmp');
  fs.rmSync(tmpExtract, { recursive: true, force: true });
  extractZip(SQLITE_AMALGAMATION.zipPath, tmpExtract);
  const nested = fs.readdirSync(tmpExtract).find((name) => name.startsWith('sqlite-amalgamation-'));
  if (!nested) throw new Error('Could not locate extracted sqlite-amalgamation directory');
  fs.copyFileSync(path.join(tmpExtract, nested, 'sqlite3.c'), targetC);
  fs.copyFileSync(path.join(tmpExtract, nested, 'sqlite3.h'), targetH);
  fs.rmSync(tmpExtract, { recursive: true, force: true });
}

fs.mkdirSync(cacheDir, { recursive: true });
await ensureNodejsMobile();
await ensureSqliteAmalgamation();
console.log('[android-deps] Native Android dependencies ready');
