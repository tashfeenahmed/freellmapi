// Sessions in a plain folder: one that is not inside a git repository. The
// agent works in the folder itself, and a snapshot repository kept under the
// server's data folder (see agent-git.ts) records where it started, so the
// changes panel can show, keep and undo each change. Nothing is written into
// the folder to do this.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { folderSnapshotRoot, git, snapshotArgs, snapshotDirFor } from './agent-git.js';

/** A folder with more files than this needs a .gitignore before the agent can track it. */
export const MAX_FOLDER_FILES = 20_000;
/** Total size of the files a snapshot copies. */
export const MAX_FOLDER_BYTES = 500 * 1024 * 1024;

/** Left out of every snapshot, on top of the folder's own .gitignore files. */
const SNAPSHOT_EXCLUDES = [
  'node_modules/',
  '.venv/',
  'venv/',
  '__pycache__/',
  '*.pyc',
  '.next/',
  '.cache/',
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
];

export class FolderRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FolderRefusedError';
  }
}

function sameOrInside(target: string, dir: string): boolean {
  const rel = path.relative(dir, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function samePath(a: string, b: string): boolean {
  return path.relative(a, b) === '';
}

/** System folders the agent never works in directly. */
function systemFolders(): string[] {
  if (process.platform === 'win32') {
    return [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData]
      .filter((p): p is string => Boolean(p));
  }
  return ['/bin', '/boot', '/dev', '/etc', '/lib', '/proc', '/sbin', '/sys', '/usr', '/var', '/System', '/Library', '/Applications'];
}

/**
 * Why the agent may not work directly in `folder`, or null when it may.
 * Refused: a drive or filesystem root, the home folder itself, system
 * folders, and the server's own snapshot store.
 */
export function folderRefusal(folder: string): string | null {
  const resolved = path.resolve(folder);
  if (path.parse(resolved).root === resolved || samePath(resolved, path.parse(resolved).root)) {
    return 'Choose a folder, not a whole drive.';
  }
  if (samePath(resolved, os.homedir())) {
    return 'Choose a folder inside your home folder, not the home folder itself.';
  }
  if (systemFolders().some((dir) => sameOrInside(resolved, dir))) {
    return 'The agent does not work in system folders.';
  }
  if (sameOrInside(resolved, folderSnapshotRoot())) {
    return 'That folder belongs to FreeLLMAPI.';
  }
  return null;
}

/** True when `folder` is tracked by a snapshot (a folder session works in it). */
export function hasFolderSnapshot(folder: string): boolean {
  return fs.existsSync(snapshotDirFor(folder));
}

async function checkSize(folder: string, gitDir: string): Promise<void> {
  const listed = await git(folder, [...snapshotArgs(folder, gitDir), 'ls-files', '--others', '--exclude-standard', '-z'], {
    noSnapshot: true,
  });
  const files = listed.stdout.split('\0').filter(Boolean);
  if (files.length > MAX_FOLDER_FILES) {
    throw new FolderRefusedError(
      `That folder has more than ${MAX_FOLDER_FILES.toLocaleString('en')} files. Add a .gitignore for generated files or choose a smaller folder.`,
    );
  }
  let bytes = 0;
  for (const rel of files) {
    try {
      bytes += fs.statSync(path.join(folder, rel)).size;
    } catch {
      // Gone or unreadable since it was listed: git add will skip it too.
    }
    if (bytes > MAX_FOLDER_BYTES) {
      throw new FolderRefusedError(
        'That folder holds more than 500 MB of files. Add a .gitignore for large files or choose a smaller folder.',
      );
    }
  }
}

/**
 * Start tracking `folder` and return the snapshot commit changes are measured
 * from. A folder already tracked for another session keeps its snapshot, so
 * sessions in the same folder see the same changes.
 */
export async function prepareFolder(folder: string): Promise<{ folder: string; baseCommit: string }> {
  const resolved = fs.realpathSync.native(path.resolve(folder));
  if (!fs.statSync(resolved).isDirectory()) throw new FolderRefusedError('That path is not a folder.');
  const refusal = folderRefusal(resolved);
  if (refusal) throw new FolderRefusedError(refusal);

  const gitDir = snapshotDirFor(resolved);
  if (fs.existsSync(gitDir)) {
    const head = await git(resolved, ['rev-parse', 'HEAD']);
    return { folder: resolved, baseCommit: head.stdout.trim() };
  }

  await fs.promises.mkdir(path.dirname(gitDir), { recursive: true });
  const direct = snapshotArgs(resolved, gitDir);
  try {
    await git(resolved, [...direct, 'init', '-q'], { noSnapshot: true });
    await fs.promises.mkdir(path.join(gitDir, 'info'), { recursive: true });
    await fs.promises.writeFile(path.join(gitDir, 'info', 'exclude'), `${SNAPSHOT_EXCLUDES.join('\n')}\n`);
    await checkSize(resolved, gitDir);
    await git(resolved, [...direct, 'add', '-A'], { noSnapshot: true });
    await git(resolved, [...direct, 'commit', '-q', '--allow-empty', '--no-verify', '-m', 'Starting point'], { noSnapshot: true });
    const head = await git(resolved, [...direct, 'rev-parse', 'HEAD'], { noSnapshot: true });
    return { folder: resolved, baseCommit: head.stdout.trim() };
  } catch (err) {
    await fs.promises.rm(gitDir, { recursive: true, force: true });
    throw err;
  }
}

/** Stop tracking `folder`. Only the snapshot is removed; the folder is left exactly as it is. */
export async function removeFolderSnapshot(folder: string): Promise<void> {
  await fs.promises.rm(snapshotDirFor(folder), { recursive: true, force: true });
}
