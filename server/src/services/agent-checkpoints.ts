// Per-prompt file checkpoints, so rewinding a conversation can also put files back.
//
// A checkpoint is a commit of the working tree as it was just before a prompt,
// made with a scratch index so the user's own staging area is never touched,
// and kept alive by a ref under refs/freellmapi-checkpoints/<session>/.
// Ignored files (node_modules, build output) are not recorded or restored.
// Plain-folder sessions go through their snapshot repository, which git() picks up.

import { copyFileSync, existsSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { git } from './agent-git.js';

const REF_ROOT = 'refs/freellmapi-checkpoints';
const IDENTITY = ['-c', 'user.name=freellmapi agent', '-c', 'user.email=agent@freellmapi.local'];

/** Tree of the working tree as it is now (tracked and untracked, ignored files left out). */
async function treeOfWorkingDir(worktree: string): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), 'freellmapi-ckpt-'));
  const index = path.join(dir, 'index');
  try {
    // Start from the real index so unchanged files are not hashed again.
    const real = (await git(worktree, ['rev-parse', '--git-path', 'index'])).stdout.trim();
    const realPath = path.isAbsolute(real) ? real : path.join(worktree, real);
    if (existsSync(realPath)) copyFileSync(realPath, index);
    const env = { GIT_INDEX_FILE: index };
    await git(worktree, ['add', '-A', '--', '.'], { env });
    return (await git(worktree, ['write-tree'], { env })).stdout.trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Records the files as they are now. Answers the checkpoint commit, or null when the folder can't be recorded. */
export async function createCheckpoint(worktree: string, sessionId: string): Promise<string | null> {
  try {
    const tree = await treeOfWorkingDir(worktree);
    const commit = (await git(worktree, [...IDENTITY, 'commit-tree', tree, '-m', 'freellmapi checkpoint'])).stdout.trim();
    await git(worktree, ['update-ref', `${REF_ROOT}/${sessionId}/${commit}`, commit]);
    return commit;
  } catch (err) {
    console.warn('[agent] checkpoint failed:', err instanceof Error ? err.message : err);
    return null;
  }
}

export interface RestoreResult {
  /** Files written back to their checkpoint content. */
  restored: string[];
  /** Files created after the checkpoint, now removed. */
  removed: string[];
}

/** Puts every file back the way the checkpoint recorded it. Ignored files are left alone. */
export async function restoreCheckpoint(worktree: string, checkpoint: string): Promise<RestoreResult> {
  const now = await treeOfWorkingDir(worktree);
  const diff = (await git(worktree, ['diff', '--name-status', '--no-renames', '-z', checkpoint, now])).stdout;
  const parts = diff.split('\0').filter(Boolean);
  const restored: string[] = [];
  const removed: string[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i];
    const file = parts[i + 1];
    if (status === 'A') removed.push(file);
    else restored.push(file);
  }
  for (const file of removed) {
    const full = path.resolve(worktree, file);
    // git paths never leave the work tree, but check before deleting anything.
    if (!full.startsWith(path.resolve(worktree) + path.sep)) continue;
    try { unlinkSync(full); } catch { /* already gone */ }
  }
  // --worktree only: the user's staged changes stay as they were.
  for (let i = 0; i < restored.length; i += 200) {
    await git(worktree, ['restore', `--source=${checkpoint}`, '--worktree', '--', ...restored.slice(i, i + 200)]);
  }
  return { restored, removed };
}

/** Forgets a session's checkpoints so git can collect them. */
export async function deleteCheckpoints(worktree: string, sessionId: string): Promise<void> {
  try {
    const refs = (await git(worktree, ['for-each-ref', '--format=%(refname)', `${REF_ROOT}/${sessionId}/`])).stdout
      .split('\n').map((s) => s.trim()).filter(Boolean);
    for (const ref of refs) await git(worktree, ['update-ref', '-d', ref]);
  } catch {
    // The folder may be gone already.
  }
}
