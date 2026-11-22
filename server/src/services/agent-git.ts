import { execFile } from 'node:child_process';

// Agent sessions diff and log whole worktrees; leave plenty of room.
const MAX_BUFFER = 64 * 1024 * 1024;

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface GitOptions {
  /** Non-zero exit codes that resolve instead of rejecting. */
  allowCodes?: number[];
}

/**
 * Run `git <args>` in `cwd`. Always execFile, never a shell, so titles, paths
 * and branch names reach git as single arguments with no quoting or expansion.
 * Rejects with git's stderr when the exit code is non-zero and not allowed.
 */
export function git(cwd: string, args: string[], opts: GitOptions = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: MAX_BUFFER },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ stdout, stderr, code: 0 });
          return;
        }
        // A numeric code is git's exit status; anything else (ENOENT, a missing
        // cwd, maxBuffer overflow) means git never ran to completion.
        const code = typeof err.code === 'number' ? err.code : null;
        if (code !== null && opts.allowCodes?.includes(code)) {
          resolve({ stdout, stderr, code });
          return;
        }
        const detail = stderr.trim() || err.message;
        const status = code !== null ? ` (exit ${code})` : '';
        reject(Object.assign(new Error(`git ${args.join(' ')} failed${status}: ${detail}`), { stderr, code }));
      },
    );
  });
}

/** True when a `git` executable is on PATH and runs. */
export async function gitAvailable(): Promise<boolean> {
  try {
    await git(process.cwd(), ['--version']);
    return true;
  } catch {
    return false;
  }
}
