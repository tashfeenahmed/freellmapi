import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

import { makeTempRepo, TEMP_REPO_README, type TempRepo } from '../helpers/temp-repo.js';
import { createWorktree } from '../../services/agent-worktree.js';
import {
  listChanges,
  fileDiff,
  keepFile,
  undoFile,
  undoAll,
  commitKept,
  NothingKeptError,
  type FileChange,
} from '../../services/agent-changes.js';
import { WorkspaceEscapeError } from '../../agent/workspace.js';

// Every case spawns a dozen real git processes, which is slow on a cold Windows box.
const GIT_TIMEOUT = 30_000;
const B_TXT = 'bee\n';

let root: string;
let repo: TempRepo;
let wt: string;
let baseCommit: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function write(rel: string, content: string | Buffer): void {
  const abs = path.join(wt, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function read(rel: string): string {
  return fs.readFileSync(path.join(wt, rel), 'utf8');
}

function byPath(changes: FileChange[], p: string): FileChange {
  const found = changes.find((c) => c.path === p);
  if (!found) throw new Error(`no change for ${p} in ${JSON.stringify(changes)}`);
  return found;
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-changes-'));
  repo = makeTempRepo('repo', root);
  fs.writeFileSync(path.join(repo.dir, 'b.txt'), B_TXT);
  fs.writeFileSync(path.join(repo.dir, '.gitignore'), 'node_modules\n');
  git(repo.dir, 'add', 'b.txt', '.gitignore');
  git(repo.dir, 'commit', '-q', '-m', 'add b.txt and .gitignore');

  const created = await createWorktree({ repoPath: repo.dir, title: 'changes' });
  wt = created.worktreePath;
  baseCommit = created.baseCommit;
}, GIT_TIMEOUT);

afterEach(async () => {
  try {
    git(repo.dir, 'worktree', 'remove', '--force', wt);
  } catch {
    // Already gone; the directory removal below covers the rest.
  }
  await repo.cleanup();
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 });
}, GIT_TIMEOUT);

describe('listChanges', () => {
  it('reports a modified, an added and a deleted file with line counts', async () => {
    write('README.md', '# changed\n');
    write('src/new.ts', 'one\ntwo\nthree\n');
    fs.unlinkSync(path.join(wt, 'b.txt'));

    const { uncommitted, commits } = await listChanges(wt, baseCommit);

    expect(uncommitted).toHaveLength(3);
    expect(byPath(uncommitted, 'README.md')).toMatchObject({ status: 'modified', additions: 1, deletions: 1, binary: false, kept: false });
    expect(byPath(uncommitted, 'src/new.ts')).toMatchObject({ status: 'added', additions: 3, deletions: 0, binary: false, kept: false });
    expect(byPath(uncommitted, 'b.txt')).toMatchObject({ status: 'deleted', additions: 0, deletions: 1, binary: false, kept: false });
    expect(commits).toEqual([]);
  }, GIT_TIMEOUT);

  it('handles paths with spaces and non-ASCII characters, and staged renames', async () => {
    write('dir with space/ünïcödé.txt', 'a\nb\n');
    git(wt, 'mv', 'b.txt', 'renamed b.txt');

    const { uncommitted } = await listChanges(wt, baseCommit);

    expect(uncommitted).toHaveLength(2);
    expect(byPath(uncommitted, 'dir with space/ünïcödé.txt')).toMatchObject({ status: 'added', additions: 2, deletions: 0 });
    expect(byPath(uncommitted, 'renamed b.txt')).toMatchObject({ status: 'renamed', additions: 0, deletions: 0, kept: true });
  }, GIT_TIMEOUT);

  it('reports a random-bytes file as binary with no line counts', async () => {
    const bytes = randomBytes(1024);
    // Git (and the service) call a file binary when its first 8000 bytes hold a
    // NUL; force one so the ~2% of random buffers without a zero byte can't flake.
    bytes[0] = 0;
    write('blob.bin', bytes);

    const untracked = byPath((await listChanges(wt, baseCommit)).uncommitted, 'blob.bin');
    expect(untracked).toMatchObject({ status: 'added', binary: true, additions: null, deletions: null });
    expect(await fileDiff(wt, 'blob.bin')).toEqual({ diff: '', binary: true });

    // Once kept, the counts come from git's numstat instead of the file.
    await keepFile(wt, 'blob.bin');
    const staged = byPath((await listChanges(wt, baseCommit)).uncommitted, 'blob.bin');
    expect(staged).toMatchObject({ status: 'added', binary: true, additions: null, deletions: null, kept: true });
    expect(await fileDiff(wt, 'blob.bin')).toEqual({ diff: '', binary: true });
  }, GIT_TIMEOUT);
});

describe('fileDiff', () => {
  it('diffs a tracked file against HEAD', async () => {
    write('README.md', '# changed\n');
    const { diff, binary } = await fileDiff(wt, 'README.md');
    expect(binary).toBe(false);
    expect(diff).toContain('-# temp repo');
    expect(diff).toContain('+# changed');
  }, GIT_TIMEOUT);

  it('diffs a kept deletion against HEAD', async () => {
    fs.unlinkSync(path.join(wt, 'b.txt'));
    await keepFile(wt, 'b.txt');
    const { diff, binary } = await fileDiff(wt, 'b.txt');
    expect(binary).toBe(false);
    expect(diff).toContain('-bee');
  }, GIT_TIMEOUT);

  it('diffs an untracked file as all additions', async () => {
    write('src/new.ts', 'one\ntwo\n');
    const { diff, binary } = await fileDiff(wt, 'src/new.ts');
    expect(binary).toBe(false);
    expect(diff).toContain('+one');
    expect(diff).toContain('+two');
  }, GIT_TIMEOUT);
});

describe('keepFile', () => {
  it('marks a file kept, then changedSinceKept after another edit', async () => {
    write('README.md', 'v1\n');
    await keepFile(wt, 'README.md');
    expect(byPath((await listChanges(wt, baseCommit)).uncommitted, 'README.md'))
      .toMatchObject({ kept: true, changedSinceKept: false });

    write('README.md', 'v2\n');
    expect(byPath((await listChanges(wt, baseCommit)).uncommitted, 'README.md'))
      .toMatchObject({ kept: true, changedSinceKept: true });
  }, GIT_TIMEOUT);

  it('keeps a symlink itself, not the file it points at', async (ctx) => {
    try {
      fs.symlinkSync('b.txt', path.join(wt, 'link.txt'), 'file');
    } catch {
      ctx.skip(); // Windows without symlink rights (no Developer Mode / admin).
    }
    write('b.txt', 'edited target\n');

    await keepFile(wt, 'link.txt');

    const { uncommitted } = await listChanges(wt, baseCommit);
    expect(byPath(uncommitted, 'link.txt')).toMatchObject({ status: 'added', kept: true });
    expect(byPath(uncommitted, 'b.txt')).toMatchObject({ status: 'modified', kept: false });
  }, GIT_TIMEOUT);

  it('rejects a path outside the worktree', async () => {
    await expect(keepFile(wt, '../x')).rejects.toBeInstanceOf(WorkspaceEscapeError);
  }, GIT_TIMEOUT);
});

describe('commitKept', () => {
  it('commits the kept version and leaves later edits uncommitted', async () => {
    write('README.md', 'v1\n');
    await keepFile(wt, 'README.md');
    write('README.md', 'v2\n');

    const { sha } = await commitKept(wt, 'msg');

    expect(sha).toBe(git(wt, 'rev-parse', 'HEAD'));
    expect(git(wt, 'show', 'HEAD:README.md')).toBe('v1');
    expect(read('README.md')).toBe('v2\n');
    const { uncommitted, commits } = await listChanges(wt, baseCommit);
    expect(byPath(uncommitted, 'README.md')).toMatchObject({ status: 'modified', kept: false });
    expect(commits).toHaveLength(1);
    expect(commits[0]).toMatchObject({ sha, subject: 'msg' });
    expect(typeof commits[0].time).toBe('number');
    expect(Math.abs(commits[0].time - Date.now() / 1000)).toBeLessThan(600);
  }, GIT_TIMEOUT);

  it('throws NothingKeptError when nothing is kept', async () => {
    write('README.md', 'unkept\n');
    await expect(commitKept(wt, 'msg')).rejects.toBeInstanceOf(NothingKeptError);
    expect(git(wt, 'rev-parse', 'HEAD')).toBe(baseCommit);
  }, GIT_TIMEOUT);
});

describe('undoFile', () => {
  it('restores a modified file to its HEAD content, kept or not', async () => {
    write('README.md', 'changed\n');
    await keepFile(wt, 'README.md');
    write('README.md', 'changed again\n');

    await undoFile(wt, 'README.md');

    expect(read('README.md')).toBe(TEMP_REPO_README);
    expect((await listChanges(wt, baseCommit)).uncommitted).toEqual([]);
  }, GIT_TIMEOUT);

  it('removes an untracked new file', async () => {
    write('src/new.ts', 'new\n');
    await undoFile(wt, 'src/new.ts');
    expect(fs.existsSync(path.join(wt, 'src/new.ts'))).toBe(false);
    expect((await listChanges(wt, baseCommit)).uncommitted).toEqual([]);
  }, GIT_TIMEOUT);

  it('removes a kept new file from the index and the disk', async () => {
    write('kept-new.txt', 'new\n');
    await keepFile(wt, 'kept-new.txt');
    await undoFile(wt, 'kept-new.txt');
    expect(fs.existsSync(path.join(wt, 'kept-new.txt'))).toBe(false);
    expect((await listChanges(wt, baseCommit)).uncommitted).toEqual([]);
  }, GIT_TIMEOUT);

  it('brings back a deleted file', async () => {
    fs.unlinkSync(path.join(wt, 'b.txt'));
    await undoFile(wt, 'b.txt');
    expect(read('b.txt')).toBe(B_TXT);
  }, GIT_TIMEOUT);
});

describe('undoAll', () => {
  it('drops every change and untracked file but keeps ignored folders', async () => {
    write('README.md', 'changed\n');
    write('junk.txt', 'junk\n');
    write('node_modules/x', 'dependency\n');
    fs.unlinkSync(path.join(wt, 'b.txt'));

    await undoAll(wt);

    expect(read('README.md')).toBe(TEMP_REPO_README);
    expect(read('b.txt')).toBe(B_TXT);
    expect(fs.existsSync(path.join(wt, 'junk.txt'))).toBe(false);
    expect(read('node_modules/x')).toBe('dependency\n');
    expect((await listChanges(wt, baseCommit)).uncommitted).toEqual([]);
  }, GIT_TIMEOUT);
});
