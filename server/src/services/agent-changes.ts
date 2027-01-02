// The Changes panel's view of a session worktree: what the agent changed since
// HEAD, per-file diffs, keeping (staging) or undoing files, committing what was
// kept, and the commits the session branch has made since it was created.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { git } from './agent-git.js';
import { resolveInWorkspace } from '../agent/workspace.js';

export interface FileChange {
  /** POSIX-style path relative to the worktree. */
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number | null;
  deletions: number | null;
  binary: boolean;
  /** Staged: the index differs from HEAD. */
  kept: boolean;
  /** Kept, and the file changed again in the worktree since. */
  changedSinceKept: boolean;
}

export interface BranchCommit {
  sha: string;
  subject: string;
  /** Author time, unix seconds. */
  time: number;
}

export interface ChangeSet {
  uncommitted: FileChange[];
  commits: BranchCommit[];
}

export interface CommitFile {
  path: string;
  /** Null for a binary file. */
  additions: number | null;
  deletions: number | null;
}

export interface CommitDetails {
  files: CommitFile[];
  diff: string;
}

export class NothingKeptError extends Error {
  constructor() {
    super('No kept changes to commit.');
    this.name = 'NothingKeptError';
  }
}

export class CommitNotFoundError extends Error {
  constructor() {
    super('No commit with that id on this session branch.');
    this.name = 'CommitNotFoundError';
  }
}

// Paths are parsed from NUL-separated output, so git must not quote them, and
// pathspecs are literal so a file named `*.ts` means only that file.
const GIT_OPTS = ['-c', 'core.quotepath=false', '--literal-pathspecs'];
const BINARY_SNIFF_BYTES = 8000;
const BINARY_DIFF = /^Binary files .* differ$/m;

function run(wt: string, args: string[], opts?: { allowCodes?: number[] }) {
  return git(wt, [...GIT_OPTS, ...args], opts);
}

function toPosix(rel: string): string {
  return rel.split(path.sep).join('/');
}

/**
 * The path git should see for `target`: relative to the worktree, POSIX-style,
 * after `resolveInWorkspace` has refused anything outside it. A final symlink is
 * kept as the link itself rather than its target, since that is the file git tracks.
 */
function gitPath(wt: string, target: string): string {
  const realWt = fs.realpathSync.native(wt);
  let abs = resolveInWorkspace(wt, target);
  const lexical = path.resolve(wt, target);
  if (fs.lstatSync(lexical, { throwIfNoEntry: false })?.isSymbolicLink()) {
    abs = path.join(resolveInWorkspace(wt, path.dirname(lexical)), path.basename(lexical));
  }
  return toPosix(path.relative(realWt, abs));
}

interface StatusEntry {
  path: string;
  index: string;
  worktree: string;
}

/** `git status --porcelain=v1 -z`: `XY path\0`, plus `orig\0` after a rename or copy. */
function parseStatus(out: string): StatusEntry[] {
  const fields = out.split('\0');
  const entries: StatusEntry[] = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field.length < 4) continue;
    const index = field[0];
    const worktree = field[1];
    entries.push({ path: field.slice(3), index, worktree });
    if (index === 'R' || index === 'C' || worktree === 'R' || worktree === 'C') i++;
  }
  return entries;
}

interface NumStat {
  additions: number | null;
  deletions: number | null;
  binary: boolean;
}

/** `git diff --numstat -z`: `add\tdel\tpath\0`, or `add\tdel\t\0orig\0new\0` for a rename. */
function parseNumstat(out: string): Map<string, NumStat> {
  const fields = out.split('\0');
  const stats = new Map<string, NumStat>();
  for (let i = 0; i < fields.length; i++) {
    const parts = fields[i].split('\t');
    if (parts.length < 3) continue;
    const [add, del] = parts;
    let file = parts.slice(2).join('\t');
    if (file === '') {
      file = fields[i + 2] ?? '';
      i += 2;
    }
    const binary = add === '-' && del === '-';
    stats.set(file, {
      additions: binary ? null : Number(add),
      deletions: binary ? null : Number(del),
      binary,
    });
  }
  return stats;
}

function statusOf(e: StatusEntry): FileChange['status'] {
  if (e.index === '?') return 'added';
  if (e.index === 'R' || e.worktree === 'R') return 'renamed';
  if (e.index === 'A') return 'added';
  if (e.index === 'D' || e.worktree === 'D') return 'deleted';
  return 'modified';
}

/** Line counts for an untracked file, which git's numstat against HEAD doesn't cover. */
async function untrackedStat(realWt: string, rel: string): Promise<NumStat> {
  const abs = path.join(realWt, rel);
  const info = await fs.promises.lstat(abs);
  // Git stores a symlink as a one-line blob holding its target.
  if (info.isSymbolicLink()) return { additions: 1, deletions: 0, binary: false };
  if (!info.isFile() || info.size === 0) return { additions: 0, deletions: 0, binary: false };

  const content = await fs.promises.readFile(abs);
  if (content.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
    return { additions: null, deletions: null, binary: true };
  }
  let lines = 0;
  for (const byte of content) if (byte === 0x0a) lines++;
  if (content[content.length - 1] !== 0x0a) lines++;
  return { additions: lines, deletions: 0, binary: false };
}

async function branchCommits(wt: string, baseCommit: string): Promise<BranchCommit[]> {
  const out = (await run(wt, ['log', '--format=%H%x1f%s%x1f%at', `${baseCommit}..HEAD`])).stdout;
  return out
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => {
      const [sha, subject, time] = line.split('\x1f');
      return { sha, subject, time: Number(time) };
    });
}

export async function listChanges(wt: string, baseCommit: string): Promise<ChangeSet> {
  const realWt = fs.realpathSync.native(wt);
  const [status, numstat, commits] = await Promise.all([
    run(wt, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
    run(wt, ['diff', '--numstat', '-z', '-M', 'HEAD']),
    branchCommits(wt, baseCommit),
  ]);
  const stats = parseNumstat(numstat.stdout);

  const uncommitted: FileChange[] = [];
  for (const entry of parseStatus(status.stdout)) {
    const untracked = entry.index === '?';
    const stat = untracked
      ? await untrackedStat(realWt, entry.path)
      : stats.get(entry.path) ?? { additions: 0, deletions: 0, binary: false };
    const kept = entry.index !== ' ' && entry.index !== '?';
    uncommitted.push({
      path: entry.path,
      status: statusOf(entry),
      ...stat,
      kept,
      changedSinceKept: kept && entry.worktree !== ' ',
    });
  }
  return { uncommitted, commits };
}

async function inIndex(wt: string, rel: string): Promise<boolean> {
  return (await run(wt, ['ls-files', '--', rel])).stdout.length > 0;
}

async function inHead(wt: string, rel: string): Promise<boolean> {
  return (await run(wt, ['ls-tree', '--name-only', 'HEAD', '--', rel])).stdout.length > 0;
}

export async function fileDiff(wt: string, target: string): Promise<{ diff: string; binary: boolean }> {
  const rel = gitPath(wt, target);
  // In HEAD or the index (a kept deletion is only in HEAD): git knows the file.
  const tracked = (await inHead(wt, rel)) || (await inIndex(wt, rel));
  let result;
  if (tracked) {
    result = await run(wt, ['diff', '--no-color', '--no-ext-diff', 'HEAD', '--', rel]);
  } else {
    // Untracked: diff against nothing. Exit 1 normally means "files differ", but
    // it is also how --no-index reports a file it could not read.
    result = await run(wt, ['diff', '--no-color', '--no-ext-diff', '--no-index', '--', '/dev/null', rel], { allowCodes: [1] });
    if (result.code === 1 && result.stdout === '' && result.stderr.trim() !== '') {
      throw new Error(`git diff --no-index ${rel} failed: ${result.stderr.trim()}`);
    }
  }
  if (BINARY_DIFF.test(result.stdout)) return { diff: '', binary: true };
  return { diff: result.stdout, binary: false };
}

export async function keepFile(wt: string, target: string): Promise<void> {
  await run(wt, ['add', '-A', '--', gitPath(wt, target)]);
}

/**
 * Keep a change for good, in a folder session: it joins the snapshot the
 * session measures from, so it leaves the list and Undo all leaves it alone.
 */
export async function acceptFile(wt: string, target: string): Promise<void> {
  const rel = gitPath(wt, target);
  await run(wt, ['add', '-A', '--', rel]);
  const staged = await run(wt, ['diff', '--cached', '--quiet'], { allowCodes: [1] });
  if (staged.code === 0) return;
  await run(wt, ['commit', '-q', '--no-verify', '-m', `Kept ${rel}`]);
}

export async function undoFile(wt: string, target: string): Promise<void> {
  const rel = gitPath(wt, target);
  if (await inHead(wt, rel)) {
    await run(wt, ['restore', '--source=HEAD', '--staged', '--worktree', '--', rel]);
    return;
  }
  if (await inIndex(wt, rel)) {
    await run(wt, ['rm', '--cached', '-f', '--ignore-unmatch', '--', rel]);
  }
  await fs.promises.rm(path.join(fs.realpathSync.native(wt), rel), { force: true });
}

/** Back to HEAD. No `-x`, so ignored folders such as `node_modules` survive. */
export async function undoAll(wt: string): Promise<void> {
  await run(wt, ['reset', '--hard', 'HEAD']);
  await run(wt, ['clean', '-fd']);
}

export async function commitKept(wt: string, message: string): Promise<{ sha: string }> {
  const staged = await run(wt, ['diff', '--cached', '--quiet'], { allowCodes: [1] });
  if (staged.code === 0) throw new NothingKeptError();
  await run(wt, ['commit', '-q', '-m', message]);
  return { sha: (await run(wt, ['rev-parse', 'HEAD'])).stdout.trim() };
}

async function isAncestor(wt: string, ancestor: string, commit: string): Promise<boolean> {
  return (await run(wt, ['merge-base', '--is-ancestor', ancestor, commit], { allowCodes: [1] })).code === 0;
}

/**
 * The files and diff of `sha`, one of the commits the session branch made
 * after `baseCommit` (the base itself and anything not on the branch is refused).
 * `sha` must already be a validated hex id.
 */
export async function commitDetails(wt: string, baseCommit: string, sha: string): Promise<CommitDetails> {
  const resolved = await run(wt, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], { allowCodes: [1, 128] });
  const full = resolved.stdout.trim();
  if (resolved.code !== 0 || !full) throw new CommitNotFoundError();
  const onBranch = (await isAncestor(wt, full, 'HEAD'))
    && (await isAncestor(wt, baseCommit, full))
    && !(await isAncestor(wt, full, baseCommit));
  if (!onBranch) throw new CommitNotFoundError();

  const [numstat, diff] = await Promise.all([
    run(wt, ['show', '--format=', '--numstat', '-z', '-M', full]),
    run(wt, ['show', '--format=', '--no-color', '--no-ext-diff', '-M', full]),
  ]);
  const files = [...parseNumstat(numstat.stdout)].map(([file, stat]) => ({
    path: file,
    additions: stat.additions,
    deletions: stat.deletions,
  }));
  return { files, diff: diff.stdout };
}
