import { existsSync } from 'node:fs';
import path from 'node:path';

// OpenCode 2.4 keeps credentials in its own SQLite database (opencode.db, table
// `credential`). On its first run it copies auth.json into that table once;
// after that, the stored row wins over both auth.json and
// provider.<id>.options.apiKey in the config. So when a user first connected
// with a wrong or old key (often the fla_ licence key), re-running Connect
// rewrote the files but OpenCode kept sending the stored key: every request
// got 401 "Invalid API key" while Connect reported success (field report,
// Dec 2026; reproduced with the OpenCode 2.4.3 CLI).
//
// The fix updates our provider's existing row in place. It never inserts a
// row: with no row, OpenCode reads the config and auth.json, which the
// generator already writes. Older OpenCode versions have no such table, and
// then nothing is done.

/** The subset of a synchronous SQLite handle we use. Both node:sqlite's
 *  DatabaseSync and better-sqlite3's Database fit it. */
export interface SqliteLike {
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): unknown;
  };
  exec(sql: string): unknown;
  close(): unknown;
}

export type OpenSqlite = (file: string) => SqliteLike;

export type CredentialSync =
  | { status: 'updated'; rows: number; dbPath: string }
  | { status: 'unchanged' | 'no-database' | 'no-table' | 'no-row'; dbPath: string }
  | { status: 'unavailable' | 'failed'; dbPath: string; error?: string };


export function opencodeDbPath(homeDir: string): string {
  const dataHome = process.env.XDG_DATA_HOME?.trim() || path.join(homeDir, '.local', 'share');
  return path.join(dataHome, 'opencode', 'opencode.db');
}

/** Point OpenCode's stored credential for `providerId` (freellmapi, or a
 *  named profile's freellmapi-<name>) at `key`. `open` is null when the host
 *  has no SQLite driver. */
export function syncOpencodeCredential(
  dbPath: string,
  key: string,
  open: OpenSqlite | null,
  providerId = 'freellmapi',
): CredentialSync {
  if (!existsSync(dbPath)) return { status: 'no-database', dbPath };
  if (!open) return { status: 'unavailable', dbPath };
  let db: SqliteLike | undefined;
  try {
    db = open(dbPath);
    // OpenCode may be running and holding the WAL; wait briefly instead of failing.
    db.exec('PRAGMA busy_timeout = 3000');
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'credential'").all();
    if (table.length === 0) return { status: 'no-table', dbPath };
    const rows = db.prepare('SELECT id, value FROM credential WHERE integration_id = ?').all(providerId) as Array<{ id: string; value: string }>;
    if (rows.length === 0) return { status: 'no-row', dbPath };
    const update = db.prepare('UPDATE credential SET value = ?, time_updated = ? WHERE id = ?');
    let changed = 0;
    for (const row of rows) {
      let value: Record<string, unknown>;
      try {
        const parsed = JSON.parse(row.value);
        value = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch {
        value = {};
      }
      if (value.key === key) continue;
      // Keep whatever shape OpenCode stored; only the key changes.
      const next = { type: 'key', ...value, key };
      update.run(JSON.stringify(next), Date.now(), row.id);
      changed += 1;
    }
    return changed ? { status: 'updated', rows: changed, dbPath } : { status: 'unchanged', dbPath };
  } catch (err) {
    return { status: 'failed', dbPath, error: (err as Error).message };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/** A node:sqlite opener when this Node has it (22.13+, or Electron on Node 22),
 *  else null. */
export async function nodeSqliteOpener(): Promise<OpenSqlite | null> {
  try {
    const sqlite = await import('node:sqlite');
    return (file: string) => new sqlite.DatabaseSync(file) as unknown as SqliteLike;
  } catch {
    return null;
  }
}

/** The line to show the user for a sync result, or null when there is
 *  nothing worth saying. */
export function credentialSyncNote(result: CredentialSync): string | null {
  switch (result.status) {
    case 'updated':
      return `Updated the FreeLLMAPI key stored in OpenCode's database (${result.dbPath}).`;
    case 'unavailable':
      return 'OpenCode 2.4+ keeps a stored copy of the key that this Node.js cannot update. If OpenCode says '
        + '"Invalid API key", run this command again with Node.js 22.13 or newer.';
    case 'failed':
      return 'Could not update the key stored in OpenCode\'s database. If OpenCode says "Invalid API key", '
        + 'close OpenCode and run the setup again.';
    default:
      return null;
  }
}
