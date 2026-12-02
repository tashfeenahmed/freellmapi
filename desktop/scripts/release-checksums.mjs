// Computes SHA-256 checksums for all release installers/archives and merges an
// idempotent "SHA-256 checksums" section into the GitHub Release notes.
//
// Usage:
//   node desktop/scripts/release-checksums.mjs \
//     --dir <artifacts-dir> \
//     --sums-out <SHA256SUMS.txt> \
//     --notes-in <current-notes.md> \
//     --notes-out <updated-notes.md>
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const START_MARKER = '<!-- sha256-checksums:start -->';
const END_MARKER = '<!-- sha256-checksums:end -->';

const CHECKSUM_EXTENSIONS = [
  '.exe',
  '.zip',
  '.dmg',
  '.appimage',
  '.tar.xz',
  '.deb',
  '.rpm',
];

/** Whether a release asset should appear in SHA256SUMS.txt and the release notes. */
export function isReleaseChecksumAsset(fileName) {
  const lower = basename(fileName).toLowerCase();
  if (lower === 'sha256sums.txt') return false;
  if (lower.endsWith('.blockmap') || lower.endsWith('.yml') || lower.endsWith('.yaml')) return false;
  return CHECKSUM_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** Lowercase 64-char hex SHA-256 of a file. */
export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walkFiles(full, out);
    } else if (stat.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Computes sorted `{ fileName, sha256 }` entries for every downloadable asset
 * under `dirs`. Throws if two paths share a filename with different hashes.
 */
export function computeChecksums(dirs) {
  const list = Array.isArray(dirs) ? dirs : [dirs];
  const byName = new Map();

  for (const dir of list) {
    for (const filePath of walkFiles(dir)) {
      const fileName = basename(filePath);
      if (!isReleaseChecksumAsset(fileName)) continue;
      const sha256 = sha256File(filePath);
      const existing = byName.get(fileName);
      if (existing && existing !== sha256) {
        throw new Error(`release-checksums: conflicting SHA-256 for duplicate asset "${fileName}"`);
      }
      byName.set(fileName, sha256);
    }
  }

  return Array.from(byName.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([fileName, sha256]) => ({ fileName, sha256 }));
}

/** Standard `sha256sum -c` format (`<sha256>  <filename>\n`). */
export function formatSha256Sums(entries) {
  if (entries.length === 0) return '';
  return `${entries.map(({ sha256, fileName }) => `${sha256}  ${fileName}`).join('\n')}\n`;
}

/** Markdown section embedded into the GitHub Release notes. */
export function formatReleaseNotesSection(entries) {
  if (entries.length === 0) {
    throw new Error('release-checksums: no downloadable release assets found');
  }
  const sums = formatSha256Sums(entries).trimEnd();
  return [
    START_MARKER,
    '## SHA-256 checksums',
    '',
    '```text',
    sums,
    '```',
    '',
    'Verify a Windows download in PowerShell with `Get-FileHash .\\<file> -Algorithm SHA256`, or on macOS/Linux with `shasum -a 256 <file>`. See the [Windows warning and hash verification guide](https://github.com/tashfeenahmed/freellmapi/blob/main/docs/en/install/04-windows-warnings.md).',
    END_MARKER,
  ].join('\n');
}

/**
 * Inserts or replaces the marked checksums section in `existingNotes` without
 * disturbing any author-written release notes.
 */
export function mergeReleaseNotes(existingNotes, section) {
  const current = (existingNotes ?? '').replace(/\r\n/g, '\n');
  const startIdx = current.indexOf(START_MARKER);
  const endIdx = current.indexOf(END_MARKER);

  if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
    const before = current.slice(0, startIdx).trimEnd();
    const after = current.slice(endIdx + END_MARKER.length).trimStart();
    const parts = [before, section, after].filter((part) => part.length > 0);
    return `${parts.join('\n\n')}\n`;
  }

  const trimmed = current.trimEnd();
  if (!trimmed) return `${section}\n`;
  return `${trimmed}\n\n${section}\n`;
}

function parseArgs(argv) {
  const opts = { dirs: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dir') opts.dirs.push(argv[++i]);
    else if (arg === '--sums-out') opts.sumsOut = argv[++i];
    else if (arg === '--notes-in') opts.notesIn = argv[++i];
    else if (arg === '--notes-out') opts.notesOut = argv[++i];
    else throw new Error(`release-checksums: unknown argument "${arg}"`);
  }
  if (opts.dirs.length === 0) {
    throw new Error('usage: release-checksums.mjs --dir <path> [--sums-out <file>] [--notes-in <file> --notes-out <file>]');
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const opts = parseArgs(process.argv.slice(2));
  const entries = computeChecksums(opts.dirs);
  if (entries.length === 0) {
    console.error('release-checksums: no downloadable release assets found');
    process.exit(1);
  }
  if (opts.sumsOut) {
    writeFileSync(opts.sumsOut, formatSha256Sums(entries));
    console.log(`release-checksums: wrote ${entries.length} hash(es) to ${opts.sumsOut}`);
  }
  if (opts.notesOut) {
    const existing = opts.notesIn ? readFileSync(opts.notesIn, 'utf8') : '';
    const merged = mergeReleaseNotes(existing, formatReleaseNotesSection(entries));
    writeFileSync(opts.notesOut, merged);
    console.log(`release-checksums: wrote updated release notes to ${opts.notesOut}`);
  }
}
