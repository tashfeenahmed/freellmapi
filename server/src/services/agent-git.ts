import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  /** Ignore a folder snapshot at `cwd` and let git discover a real repository. */
  noSnapshot?: boolean;
  /** Extra environment, e.g. GIT_INDEX_FILE for a scratch index. */
  env?: Record<string, string>;
}

// ── Folder snapshots ─────────────────────────────────────────────────────────
// A session in a plain folder (not a git repository) tracks its changes in a
// snapshot repository kept under the server's data folder, never inside the
// user's folder. Every git call made in such a folder is pointed at it.

const SERVER_DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data');

/** Where folder snapshots live: FREELLMAPI_FOLDER_SNAPSHOTS, else next to the database. */
export function folderSnapshotRoot(): string {
  const configured = process.env.FREELLMAPI_FOLDER_SNAPSHOTS?.trim();
  if (configured) return path.resolve(configured);
  const db = process.env.FREEAPI_DB_PATH?.trim();
  const dataDir = db && db !== ':memory:' ? path.dirname(path.resolve(db)) : SERVER_DATA_DIR;
  return path.join(dataDir, 'agent-folders');
}

function folderKey(folder: string): string {
  const resolved = path.resolve(folder).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** The snapshot repository for `folder` (which may not exist yet). */
export function snapshotDirFor(folder: string): string {
  const id = createHash('sha256').update(folderKey(folder)).digest('hex').slice(0, 24);
  return path.join(folderSnapshotRoot(), `${id}.git`);
}

/** Git arguments that run a command against `folder`'s snapshot repository. */
export function snapshotArgs(folder: string, gitDir = snapshotDirFor(folder)): string[] {
  return [
    `--git-dir=${gitDir}`,
    `--work-tree=${path.resolve(folder)}`,
    '-c', 'user.name=FreeLLMAPI agent',
    '-c', 'user.email=agent@localhost',
    '-c', 'core.autocrlf=false',
    '-c', 'commit.gpgsign=false',
  ];
}

/**
 * Run `git <args>` in `cwd`. Always execFile, never a shell, so titles, paths
 * and branch names reach git as single arguments with no quoting or expansion.
 * Rejects with git's stderr when the exit code is non-zero and not allowed.
 */
export function git(cwd: string, args: string[], opts: GitOptions = {}): Promise<GitResult> {
  const snapshot = opts.noSnapshot ? null : snapshotDirFor(cwd);
  const fullArgs = snapshot && existsSync(snapshot) ? [...snapshotArgs(cwd, snapshot), ...args] : args;
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      fullArgs,
      { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: MAX_BUFFER, ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}) },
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
