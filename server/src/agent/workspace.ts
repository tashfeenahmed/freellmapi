// Confines agent file access to the session worktree. Every path a tool touches
// goes through `resolveInWorkspace`, which follows symlinks and junctions on the
// existing part of the path before deciding whether it is inside the root.

import * as fs from 'node:fs';
import * as path from 'node:path';

export class WorkspaceEscapeError extends Error {
  constructor(readonly target: string) {
    super(`Path "${target}" is outside the workspace.`);
    this.name = 'WorkspaceEscapeError';
  }
}

function isInside(root: string, candidate: string): boolean {
  const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rel = path.relative(fold(root), fold(candidate));
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Resolves `target` (relative to `root`, or absolute) to an absolute real path
 * inside `root`, or throws `WorkspaceEscapeError`. The target need not exist:
 * its deepest existing ancestor is resolved through `realpath` and the missing
 * tail is appended. A dangling link counts as an escape.
 */
export function resolveInWorkspace(root: string, target: string): string {
  if (!root || !root.trim()) {
    throw new WorkspaceEscapeError(target);
  }
  const lexicalRoot = path.resolve(root);
  const realRoot = fs.realpathSync.native(lexicalRoot);
  const absolute = path.resolve(lexicalRoot, target);

  // Refuse lexically foreign paths before touching the filesystem with them
  // (a UNC path would otherwise be probed over the network).
  if (!isInside(lexicalRoot, absolute) && !isInside(realRoot, absolute)) {
    throw new WorkspaceEscapeError(target);
  }

  let existing = absolute;
  const tail: string[] = [];
  for (;;) {
    try {
      fs.lstatSync(existing);
      break;
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    const parent = path.dirname(existing);
    if (parent === existing) throw new WorkspaceEscapeError(target);
    tail.unshift(path.basename(existing));
    existing = parent;
  }

  let realExisting: string;
  try {
    realExisting = fs.realpathSync.native(existing);
  } catch (err) {
    if (isMissing(err)) throw new WorkspaceEscapeError(target);
    throw err;
  }

  const resolved = path.join(realExisting, ...tail);
  if (!isInside(realRoot, resolved)) {
    throw new WorkspaceEscapeError(target);
  }
  return resolved;
}
