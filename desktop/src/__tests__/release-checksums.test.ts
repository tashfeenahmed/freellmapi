import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// @ts-expect-error -- plain .mjs build script, no types
import { computeChecksums, formatReleaseNotesSection, formatSha256Sums, isReleaseChecksumAsset, mergeReleaseNotes } from '../../scripts/release-checksums.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const scriptPath = resolve(here, '../../scripts/release-checksums.mjs');

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

describe('release-checksums.mjs', () => {
  it('selects downloadable installers/archives and skips updater metadata', () => {
    for (const include of [
      'FreeLLMAPI-Setup-0.16.57.exe',
      'FreeLLMAPI-0.16.57-win.zip',
      'FreeLLMAPI-0.16.57-macos-arm64.dmg',
      'FreeLLMAPI-0.16.57-macos-x64.zip',
      'FreeLLMAPI-0.16.57.AppImage',
      'FreeLLMAPI-0.16.57.tar.xz',
      'freellmapi_0.16.57_amd64.deb',
      'freellmapi-0.16.57.x86_64.rpm',
    ]) {
      expect(isReleaseChecksumAsset(include), include).toBe(true);
    }

    for (const exclude of [
      'latest.yml',
      'latest-mac.yml',
      'latest-linux.yml',
      'FreeLLMAPI-Setup-0.16.57.exe.blockmap',
      'SHA256SUMS.txt',
    ]) {
      expect(isReleaseChecksumAsset(exclude), exclude).toBe(false);
    }
  });

  it('computes sorted SHA-256 sums across platform subdirectories and rejects hash conflicts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'release-checksums-test-'));
    try {
      mkdirSync(join(dir, 'windows-installer'), { recursive: true });
      mkdirSync(join(dir, 'macos-installer-arm64'), { recursive: true });
      writeFileSync(join(dir, 'windows-installer/FreeLLMAPI-Setup-1.0.0.exe'), 'win-setup');
      writeFileSync(join(dir, 'windows-installer/latest.yml'), 'version: 1.0.0\n');
      writeFileSync(join(dir, 'macos-installer-arm64/FreeLLMAPI-1.0.0-macos-arm64.dmg'), 'mac-dmg');

      const entries = computeChecksums(dir);
      expect(entries).toEqual([
        { fileName: 'FreeLLMAPI-1.0.0-macos-arm64.dmg', sha256: sha256('mac-dmg') },
        { fileName: 'FreeLLMAPI-Setup-1.0.0.exe', sha256: sha256('win-setup') },
      ]);
      expect(formatSha256Sums(entries)).toBe(
        `${sha256('mac-dmg')}  FreeLLMAPI-1.0.0-macos-arm64.dmg\n` +
        `${sha256('win-setup')}  FreeLLMAPI-Setup-1.0.0.exe\n`,
      );

      // Duplicate filename with different content must throw instead of picking one silently.
      mkdirSync(join(dir, 'conflict'), { recursive: true });
      writeFileSync(join(dir, 'conflict/FreeLLMAPI-Setup-1.0.0.exe'), 'tampered');
      expect(() => computeChecksums(dir)).toThrow(/conflicting SHA-256/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges checksums into release notes idempotently', () => {
    const entries = [{ fileName: 'FreeLLMAPI-Setup-1.0.0.exe', sha256: sha256('v1') }];
    const section1 = formatReleaseNotesSection(entries);
    const first = mergeReleaseNotes('## Highlights\n\n- Fixed a bug.', section1);
    expect(first).toContain('## Highlights\n\n- Fixed a bug.');
    expect(first).toContain('## SHA-256 checksums');
    expect(first).toContain(`${sha256('v1')}  FreeLLMAPI-Setup-1.0.0.exe`);
    expect(first).toContain('Get-FileHash');
    expect(first).not.toContain('—');

    const updated = [{ fileName: 'FreeLLMAPI-Setup-1.0.0.exe', sha256: sha256('v2') }];
    const second = mergeReleaseNotes(first, formatReleaseNotesSection(updated));
    expect(second).toContain('## Highlights\n\n- Fixed a bug.');
    expect(second).toContain(`${sha256('v2')}  FreeLLMAPI-Setup-1.0.0.exe`);
    expect(second).not.toContain(sha256('v1'));
    expect(second.match(/## SHA-256 checksums/g)).toHaveLength(1);
  });

  it('writes SHA256SUMS.txt and merged release notes from the CLI', () => {
    const dir = mkdtempSync(join(tmpdir(), 'release-checksums-cli-'));
    try {
      const artifacts = join(dir, 'artifacts');
      mkdirSync(artifacts, { recursive: true });
      writeFileSync(join(artifacts, 'FreeLLMAPI-Setup-2.0.0.exe'), 'exe-bytes');
      const notesIn = join(dir, 'notes-in.md');
      const notesOut = join(dir, 'notes-out.md');
      const sumsOut = join(dir, 'SHA256SUMS.txt');
      writeFileSync(notesIn, 'Release 2.0.0\n');

      const res = spawnSync(
        process.execPath,
        [scriptPath, '--dir', artifacts, '--sums-out', sumsOut, '--notes-in', notesIn, '--notes-out', notesOut],
        { encoding: 'utf8' },
      );
      expect(res.status, res.stderr).toBe(0);
      expect(readFileSync(sumsOut, 'utf8')).toBe(`${sha256('exe-bytes')}  FreeLLMAPI-Setup-2.0.0.exe\n`);
      const merged = readFileSync(notesOut, 'utf8');
      expect(merged).toContain('Release 2.0.0');
      expect(merged).toContain(`${sha256('exe-bytes')}  FreeLLMAPI-Setup-2.0.0.exe`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
