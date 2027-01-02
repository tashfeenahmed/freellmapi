// One git worktree per agent session. Each lives outside the target repo's
// folder, at <dirname(repoTop)>/.freellmapi-worktrees/<basename(repoTop)>/<slug>
// on branch agent/<slug>, so the agent never edits the user's checkout and a
// file watcher on the repo (or on freellmapi itself) never sees its changes.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { git } from './agent-git.js';

export { gitAvailable } from './agent-git.js';

const WORKTREES_DIR = '.freellmapi-worktrees';
const BRANCH_PREFIX = 'agent/';
const MAX_SLUG_LENGTH = 40;

export interface AgentWorktree {
  worktreePath: string;
  branch: string;
  baseCommit: string;
  slug: string;
}

/** The repository's top-level directory, or null when `target` is not inside a git repo. */
export async function repoTopLevel(target: string): Promise<string | null> {
  try {
    if (!fs.statSync(target).isDirectory()) return null;
  } catch {
    return null;
  }
  // 128 is git's "fatal: not a git repository".
  const result = await git(target, ['rev-parse', '--show-toplevel'], { allowCodes: [128], noSnapshot: true });
  const top = result.stdout.trim();
  return result.code === 0 && top ? path.resolve(top) : null;
}

export function worktreeDirFor(repoTop: string, slug: string): string {
  return path.join(path.dirname(repoTop), WORKTREES_DIR, path.basename(repoTop), slug);
}

function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/, '');
  return slug || 'session';
}

async function branchExists(repoTop: string, branch: string): Promise<boolean> {
  const result = await git(repoTop, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowCodes: [1] });
  return result.code === 0;
}

async function isTaken(repoTop: string, slug: string): Promise<boolean> {
  return fs.existsSync(worktreeDirFor(repoTop, slug)) || branchExists(repoTop, BRANCH_PREFIX + slug);
}

async function uniqueSlug(repoTop: string, title: string): Promise<string> {
  const base = slugify(title);
  if (!(await isTaken(repoTop, base))) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!(await isTaken(repoTop, candidate))) return candidate;
  }
}

/**
 * Create a worktree on a new branch `agent/<slug>` at the repo's current HEAD.
 * Uncommitted changes in the repo stay where they are; the worktree starts
 * from the committed tree.
 */
export async function createWorktree(opts: { repoPath: string; title: string }): Promise<AgentWorktree> {
  const repoTop = await repoTopLevel(opts.repoPath);
  if (!repoTop) throw new Error(`Not a git repository: ${opts.repoPath}`);

  const baseCommit = (await git(repoTop, ['rev-parse', 'HEAD'])).stdout.trim();
  const slug = await uniqueSlug(repoTop, opts.title);
  const branch = BRANCH_PREFIX + slug;
  const worktreePath = worktreeDirFor(repoTop, slug);

  await fs.promises.mkdir(path.dirname(worktreePath), { recursive: true });
  await git(repoTop, ['worktree', 'add', '-b', branch, worktreePath, baseCommit]);
  return { worktreePath, branch, baseCommit, slug };
}

/**
 * Remove a session's worktree. The branch is deleted only when asked and only
 * when it holds no commits beyond `baseCommit`, so agent work is never lost.
 */
export async function removeWorktree(opts: {
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
  deleteBranch: boolean;
}): Promise<{ branchDeleted: boolean }> {
  // The whole repository is gone: there is no git state left to clean up.
  if (!fs.existsSync(opts.repoPath)) return { branchDeleted: false };
  if (fs.existsSync(opts.worktreePath)) {
    await git(opts.repoPath, ['worktree', 'remove', '--force', opts.worktreePath]);
  } else {
    // Someone already deleted the folder; drop git's stale record of it.
    await git(opts.repoPath, ['worktree', 'prune']);
  }

  if (!opts.deleteBranch || !(await branchExists(opts.repoPath, opts.branch))) {
    return { branchDeleted: false };
  }
  const ahead = (await git(opts.repoPath, ['rev-list', '--count', `${opts.baseCommit}..${opts.branch}`])).stdout.trim();
  if (ahead !== '0') return { branchDeleted: false };

  await git(opts.repoPath, ['branch', '-D', opts.branch]);
  return { branchDeleted: true };
}
