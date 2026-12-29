import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  clientNotes,
  desktopAppPath,
  detectChatGptClient,
} from './detect.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('desktopAppPath', () => {
  it('points at /Applications/ChatGPT.app on macOS only', () => {
    expect(desktopAppPath('darwin')).toBe('/Applications/ChatGPT.app');
    expect(desktopAppPath('linux')).toBeUndefined();
    expect(desktopAppPath('win32')).toBeUndefined();
  });
});

describe('detectChatGptClient', () => {
  it('detects the CLI when a codex binary is on PATH', () => {
    vi.stubEnv('PATH', '/opt/tools/bin');
    vi.spyOn(fs, 'accessSync').mockImplementation(() => {});
    vi.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => true } as fs.Stats);
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    const found = detectChatGptClient('linux');
    // `executableOnPath` joins with the host separator, so the expectation has
    // to join the same way; a POSIX literal fails on Windows runners.
    expect(found).toEqual({ kind: 'cli', cliPath: path.join('/opt/tools/bin', 'codex') });
  });

  it('ignores PATH directories that merely shadow the binary name', () => {
    vi.stubEnv('PATH', '/opt/shadow');
    vi.spyOn(fs, 'accessSync').mockImplementation(() => {});
    vi.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => false } as fs.Stats);
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    expect(detectChatGptClient('linux')).toBeUndefined();
  });

  it('detects the desktop app alone on macOS', () => {
    vi.stubEnv('PATH', '');
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const found = detectChatGptClient('darwin');
    expect(found).toEqual({ kind: 'desktop', desktopPath: '/Applications/ChatGPT.app' });
  });

  it('reports both when the CLI and the desktop app coexist', () => {
    vi.stubEnv('PATH', '/usr/bin');
    vi.spyOn(fs, 'accessSync').mockImplementation(() => {});
    vi.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => true } as fs.Stats);
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const found = detectChatGptClient('darwin');
    expect(found?.kind).toBe('both');
  });

  it('returns undefined when nothing is installed', () => {
    vi.stubEnv('PATH', '');
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    expect(detectChatGptClient('darwin')).toBeUndefined();
  });
});

describe('clientNotes', () => {
  it('offers the install command when no client exists', () => {
    const notes = clientNotes(undefined);
    expect(notes.join('\n')).toContain('npm install -g @openai/codex');
  });

  it('points a desktop-only install at the Codex CLI', () => {
    const notes = clientNotes({ kind: 'desktop', desktopPath: '/Applications/ChatGPT.app' });
    expect(notes.join('\n')).toContain('It reads the same settings as the Codex CLI');
  });

  it('names the CLI path when it is detected', () => {
    const notes = clientNotes({ kind: 'cli', cliPath: '/usr/local/bin/codex' });
    expect(notes.join('\n')).toContain('/usr/local/bin/codex');
  });
});
