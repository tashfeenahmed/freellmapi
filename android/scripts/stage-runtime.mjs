import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const androidRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(androidRoot, '..');
const require = createRequire(path.join(repoRoot, 'package.json'));
const { build } = require('esbuild');

const assetsRoot = path.join(androidRoot, 'app', 'src', 'main', 'assets', 'freellmapi');
const clientAssetsDir = path.join(assetsRoot, 'client');
const clientDistDir = path.join(repoRoot, 'client', 'dist');
const bootSource = path.join(androidRoot, 'runtime-src', 'boot.cjs');
const serverEntry = path.join(androidRoot, 'runtime-src', 'android-server.ts');

function ensureClientBuild() {
  const indexHtml = path.join(clientDistDir, 'index.html');
  if (fs.existsSync(indexHtml) && !process.argv.includes('--rebuild-client')) return;

  console.log('[android-stage] Building client/dist...');
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(npmCli)) {
    execFileSync(process.execPath, [npmCli, 'run', 'build', '-w', 'client'], { cwd: repoRoot, stdio: 'inherit' });
  } else {
    const tscBin = path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
    const viteBin = path.join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js');
    const clientDir = path.join(repoRoot, 'client');
    execFileSync(process.execPath, [tscBin, '-b'], { cwd: clientDir, stdio: 'inherit' });
    execFileSync(process.execPath, [viteBin, 'build'], { cwd: clientDir, stdio: 'inherit' });
  }
  if (!fs.existsSync(indexHtml)) {
    throw new Error(`Expected ${indexHtml} after building client`);
  }
}

function readAndroidVersionName() {
  const gradle = fs.readFileSync(path.join(androidRoot, 'app', 'build.gradle'), 'utf8');
  const match = gradle.match(/versionName\s+"([^"]+)"/);
  return match ? match[1] : '2.0.2';
}

function stageClientAssets(versionName) {
  fs.rmSync(clientAssetsDir, { recursive: true, force: true });
  fs.cpSync(clientDistDir, clientAssetsDir, { recursive: true });

  const shellBridgeScript = [
    'window.__FREEAPI_DESKTOP__ = true;',
    "window.__FREEAPI_PLATFORM__ = 'android';",
    `window.__FREEAPI_VERSION__ = ${JSON.stringify(versionName)};`,
    "window.__FREEAPI_SESSION__ = async () => {",
    "  const res = await fetch('/api/auth/desktop-session', { method: 'POST' });",
    "  if (!res.ok) throw new Error('HTTP ' + res.status);",
    "  const data = await res.json();",
    "  return data.token;",
    "};",
    '',
  ].join('\n');
  fs.writeFileSync(path.join(clientAssetsDir, '__android-shell.js'), shellBridgeScript, 'utf8');

  const indexPath = path.join(clientAssetsDir, 'index.html');
  let html = fs.readFileSync(indexPath, 'utf8');
  html = html.replace(/<script[^>]*registerSW\.js[^>]*><\/script>\s*/g, '');
  const moduleTag = '<script type="module"';
  if (!html.includes('/__android-shell.js')) {
    if (!html.includes(moduleTag)) {
      throw new Error('Unexpected client/dist/index.html format: missing module script tag');
    }
    html = html.replace(
      moduleTag,
      `<script src="/__android-shell.js"></script>\n    ${moduleTag}`,
    );
  }
  fs.writeFileSync(indexPath, html, 'utf8');
}

function patchUnicodePropertyRegexesForNoIntlNode(bundlePath) {
  let code = fs.readFileSync(bundlePath, 'utf8');

  // Match escaped forms written in JS source by esbuild (e.g. /^[$_\\p{ID_Start}]$/u).
  code = code
    .replaceAll('/^[$_\\p{ID_Start}]$/u', '/^[$_a-zA-Z]$/')
    .replaceAll('/^[$\\u200c\\u200d\\p{ID_Continue}]$/u', '/^[$\\u200c\\u200da-zA-Z0-9_]$/')
    .replaceAll('/^[$_\\p{ID_Start}][$\\u200c\\u200d\\p{ID_Continue}]*$/u', '/^[$_a-zA-Z][$\\u200c\\u200da-zA-Z0-9_]*$/')
    .replaceAll('/[\\p{L}\\p{N}_]{2,}/gu', '/[a-zA-Z0-9_\\u00C0-\\u024F\\u0370-\\u03FF\\u0400-\\u04FF\\u0600-\\u06FF\\u4E00-\\u9FFF]{2,}/gu');

  // Verify no regex literals containing \p{...} or \P{...} remain (string templates like zod _emoji are runtime-only).
  const remaining = code.split('\n').filter((line) => /\/[^/\n]*\\[pP]\{[^}]+\}[^/\n]*\/[gimsuy]*/.test(line));
  if (remaining.length > 0) {
    throw new Error(`Unsupported Unicode property regex literal remains for --with-intl=none:\n${remaining.slice(0, 5).join('\n')}`);
  }
  fs.writeFileSync(bundlePath, code, 'utf8');
}

async function bundleServer() {
  fs.mkdirSync(assetsRoot, { recursive: true });
  const outfile = path.join(assetsRoot, 'server.mjs');
  await build({
    entryPoints: [serverEntry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node18',
    outfile,
    external: ['better-sqlite3', 'sharp'],
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
    logLevel: 'info',
  });
  patchUnicodePropertyRegexesForNoIntlNode(outfile);
}

function writeMetadataAndStamp() {
  fs.copyFileSync(bootSource, path.join(assetsRoot, 'boot.cjs'));
  fs.writeFileSync(
    path.join(assetsRoot, 'package.json'),
    JSON.stringify({ name: 'freellmapi-android-runtime', private: true }, null, 2) + '\n',
    'utf8',
  );

  const hash = crypto.createHash('sha256');
  for (const rel of ['boot.cjs', 'server.mjs', path.join('client', 'index.html'), path.join('client', '__android-shell.js')]) {
    hash.update(rel);
    hash.update(fs.readFileSync(path.join(assetsRoot, rel)));
  }
  fs.writeFileSync(path.join(assetsRoot, 'runtime-stamp.txt'), hash.digest('hex') + '\n', 'utf8');
}

ensureClientBuild();
const versionName = readAndroidVersionName();
stageClientAssets(versionName);
await bundleServer();
writeMetadataAndStamp();
console.log(`[android-stage] Runtime assets staged at ${assetsRoot}`);
