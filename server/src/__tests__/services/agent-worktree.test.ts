import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';

import { makeTempRepo, TEMP_REPO_README, type TempRepo } from '../helpers/temp-repo.js';
import { createWorktree, removeWorktree, repoTopLevel } from '../../services/agent-worktree.js';

// Layout: <root>/with space/repo is the target repo, so its worktrees land in
// <root>/with space/.freellmapi-worktrees/repo/<slug>.
let root: string;
let parent: string;
let repo: TempRepo;
const created: string[] = [];
// Every case spawns a dozen real git processes, which is slow on a cold Windows box.
const GIT_TIMEOUT = 30_000;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function branchExists(branch: string): boolean {
  try {
    git(repo.dir, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`);
    return true;
  } catch {
    return false;
  }
}

// Resolves 8.3 short names (C:\Users\ABCDEF~1) so path comparisons hold on Windows.
function real(p: string): string {
  return fs.realpathSync.native(path.resolve(p));
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-wt-'));
  parent = path.join(root, 'with space');
  repo = makeTempRepo('repo', parent);
}, GIT_TIMEOUT);

afterEach(async () => {
  for (const wt of created.splice(0)) {
    if (!fs.existsSync(wt)) continue;
    try {
      git(repo.dir, 'worktree', 'remove', '--force', wt);
    } catch {
      // Already gone; the directory removal below covers the rest.
    }
  }
  await repo.cleanup();
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 });
}, GIT_TIMEOUT);

describe('createWorktree', () => {
  it('puts the worktree beside the repo on branch agent/<slug>', async () => {
    const wt = await createWorktree({ repoPath: repo.dir, title: 'Fix the Login bug!' });
    created.push(wt.worktreePath);

    expect(wt.slug).toBe('fix-the-login-bug');
    expect(wt.branch).toBe('agent/fix-the-login-bug');
    expect(real(wt.worktreePath)).toBe(real(path.join(parent, '.freellmapi-worktrees', 'repo', 'fix-the-login-bug')));
    expect(git(wt.worktreePath, 'branch', '--show-current')).toBe('agent/fix-the-login-bug');
  }, GIT_TIMEOUT);

  it('branches from HEAD and leaves uncommitted repo edits behind', async () => {
    fs.writeFileSync(path.join(repo.dir, 'README.md'), 'uncommitted edit\n');
    const head = git(repo.dir, 'rev-parse', 'HEAD');

    const wt = await createWorktree({ repoPath: repo.dir, title: 'dirty repo' });
    created.push(wt.worktreePath);

    expect(wt.baseCommit).toBe(head);
    expect(fs.readFileSync(path.join(wt.worktreePath, 'README.md'), 'utf8')).toBe(TEMP_REPO_README);
    // The user's checkout is untouched.
    expect(fs.readFileSync(path.join(repo.dir, 'README.md'), 'utf8')).toBe('uncommitted edit\n');
  }, GIT_TIMEOUT);

  it('gives a second session with the same title the slug <slug>-2', async () => {
    const first = await createWorktree({ repoPath: repo.dir, title: 'Same title' });
    created.push(first.worktreePath);
    const second = await createWorktree({ repoPath: repo.dir, title: 'Same title' });
    created.push(second.worktreePath);

    expect(first.slug).toBe('same-title');
    expect(second.slug).toBe('same-title-2');
    expect(second.branch).toBe('agent/same-title-2');
    expect(git(second.worktreePath, 'branch', '--show-current')).toBe('agent/same-title-2');
  }, GIT_TIMEOUT);
});

describe('repoTopLevel', () => {
  it('returns null for a directory that is not a git repository', async () => {
    const plain = path.join(parent, 'not-a-repo');
    fs.mkdirSync(plain);
    expect(await repoTopLevel(plain)).toBeNull();
  }, GIT_TIMEOUT);
});

describe('removeWorktree', () => {
  it('removes the worktree and deletes a branch with no commits of its own', async () => {
    const wt = await createWorktree({ repoPath: repo.dir, title: 'no commits' });
    created.push(wt.worktreePath);

    const result = await removeWorktree({ repoPath: repo.dir, ...wt, deleteBranch: true });

    expect(result).toEqual({ branchDeleted: true });
    expect(fs.existsSync(wt.worktreePath)).toBe(false);
    expect(branchExists(wt.branch)).toBe(false);
  }, GIT_TIMEOUT);

  it('keeps a branch that has a commit even when asked to delete it', async () => {
    const wt = await createWorktree({ repoPath: repo.dir, title: 'has a commit' });
    created.push(wt.worktreePath);
    fs.writeFileSync(path.join(wt.worktreePath, 'change.txt'), 'agent work\n');
    git(wt.worktreePath, 'add', 'change.txt');
    git(wt.worktreePath, 'commit', '-q', '-m', 'agent change');

    const result = await removeWorktree({ repoPath: repo.dir, ...wt, deleteBranch: true });

    expect(result).toEqual({ branchDeleted: false });
    expect(fs.existsSync(wt.worktreePath)).toBe(false);
    expect(branchExists(wt.branch)).toBe(true);
  }, GIT_TIMEOUT);
});
