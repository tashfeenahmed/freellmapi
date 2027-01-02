import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';

export const TEMP_REPO_README = '# temp repo\n';

export interface TempRepo {
  /** The repository's working directory (`<parent>/<name>`). */
  dir: string;
  /** Removes the repository directory (and the temp parent when this helper made it). */
  cleanup: () => Promise<void>;
}

/**
 * A throwaway git repository with one commit holding `README.md`.
 *
 * The repo lives at `<parent>/<name>`; without `parent` a fresh directory under
 * `os.tmpdir()` is used. Identity, signing and line endings are set locally so
 * the user's global git config cannot change what gets committed or checked out.
 * Git runs through execFileSync directly rather than the production wrapper, so
 * a bug there cannot make its own tests pass.
 */
export function makeTempRepo(name: string, parent?: string): TempRepo {
  const ownParent = parent === undefined;
  const base = parent ?? fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-repo-'));
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });

  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Temp Repo');
  git('config', 'user.email', 'temp-repo@example.test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, 'README.md'), TEMP_REPO_README);
  git('add', 'README.md');
  git('commit', '-q', '-m', 'initial commit');

  return {
    dir,
    cleanup: () => fs.promises.rm(ownParent ? base : dir, { recursive: true, force: true, maxRetries: 3 }),
  };
}
