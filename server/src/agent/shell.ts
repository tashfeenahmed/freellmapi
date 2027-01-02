// Which shells the agent can run commands in, and how to start a command in
// each. On Windows the default is Git Bash when it is installed (models write
// POSIX commands best), else PowerShell; elsewhere bash, else sh.

import { existsSync } from 'node:fs';
import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import * as path from 'node:path';

export type ShellName = 'bash' | 'powershell' | 'cmd' | 'sh';

export interface ShellInfo {
  name: ShellName;
  path: string;
}

let cached: ShellInfo[] | undefined;

function which(cmd: string): string[] {
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', [cmd], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function detectWindows(): ShellInfo[] {
  const shells: ShellInfo[] = [];
  const roots = [process.env.ProgramW6432, process.env.ProgramFiles, process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')].filter(Boolean) as string[];
  const gitBash = roots.map((r) => path.join(r, 'Git', 'bin', 'bash.exe')).find((p) => existsSync(p))
    // WSL's System32\bash.exe starts a Linux distro, not a shell over this folder.
    ?? which('bash').find((p) => !/\\system32\\/i.test(p));
  if (gitBash) shells.push({ name: 'bash', path: gitBash });
  const pwsh = which('pwsh')[0];
  shells.push({ name: 'powershell', path: pwsh ?? 'powershell.exe' });
  shells.push({ name: 'cmd', path: process.env.ComSpec ?? 'cmd.exe' });
  return shells;
}

function detectPosix(): ShellInfo[] {
  const shells: ShellInfo[] = [];
  const bash = ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash'].find((p) => existsSync(p)) ?? which('bash')[0];
  if (bash) shells.push({ name: 'bash', path: bash });
  shells.push({ name: 'sh', path: '/bin/sh' });
  const pwsh = which('pwsh')[0];
  if (pwsh) shells.push({ name: 'powershell', path: pwsh });
  return shells;
}

/** Shells found on this machine, the default first. Detected once. */
export function availableShells(): ShellInfo[] {
  cached ??= process.platform === 'win32' ? detectWindows() : detectPosix();
  return cached;
}

/** For tests. */
export function resetShellCache(): void {
  cached = undefined;
}

export function resolveShell(requested?: unknown): ShellInfo | { error: string } {
  const shells = availableShells();
  if (requested === undefined || requested === null || requested === '') return shells[0];
  const found = shells.find((s) => s.name === requested);
  if (found) return found;
  return { error: `Shell "${String(requested)}" is not available here. Available: ${shells.map((s) => s.name).join(', ')}.` };
}

/** Starts `command` in `shell`. The caller owns the child. */
export function spawnInShell(shell: ShellInfo, command: string, options: SpawnOptions): ChildProcess {
  switch (shell.name) {
    case 'bash':
    case 'sh':
      return spawn(shell.path, ['-c', command], options);
    case 'powershell':
      return spawn(shell.path, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], options);
    case 'cmd':
      return spawn(shell.path, ['/d', '/s', '/c', `"${command}"`], { ...options, windowsVerbatimArguments: true });
  }
}
