import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { credentialSyncNote, nodeSqliteOpener, syncOpencodeCredential, type OpenSqlite } from './opencode-credential.js';

// Shape of OpenCode 2.4's `credential` table (opencode.db).
const SCHEMA = `CREATE TABLE credential (
  id TEXT PRIMARY KEY, integration_id TEXT NOT NULL, label TEXT, value TEXT NOT NULL,
  connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER)`;

async function betterSqliteOpener(): Promise<OpenSqlite> {
  const { default: Database } = await import('better-sqlite3');
  return (file: string) => new Database(file) as unknown as ReturnType<OpenSqlite>;
}

describe('syncOpencodeCredential', () => {
  let dir: string;
  let dbPath: string;
  let open: OpenSqlite;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-cred-'));
    dbPath = path.join(dir, 'opencode.db');
    // node:sqlite needs Node 22.13+; on Node 20 run the same checks through
    // better-sqlite3 (a server dependency), which has the same API shape.
    open = (await nodeSqliteOpener()) ?? await betterSqliteOpener();
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function seed(rows: Array<[string, string, string]>, schema = SCHEMA): void {
    const db = open(dbPath);
    db.exec(schema);
    for (const [id, integration, value] of rows) {
      db.prepare('INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated) VALUES (?, ?, ?, ?, 1, 1, 1)')
        .run(id, integration, 'API key', value);
    }
    db.close();
  }
  function values(): Record<string, string> {
    const db = open(dbPath);
    const rows = db.prepare('SELECT id, value FROM credential').all() as Array<{ id: string; value: string }>;
    db.close();
    return Object.fromEntries(rows.map(row => [row.id, row.value]));
  }

  it('replaces a stale stored key and leaves other providers alone', () => {
    seed([
      ['c1', 'freellmapi', JSON.stringify({ type: 'key', key: 'fla_stale' })],
      ['c2', 'anthropic', JSON.stringify({ type: 'oauth', refresh: 'r' })],
    ]);
    const result = syncOpencodeCredential(dbPath, 'freellmapi-new', open);
    expect(result).toMatchObject({ status: 'updated', rows: 1 });
    const after = values();
    expect(JSON.parse(after.c1)).toEqual({ type: 'key', key: 'freellmapi-new' });
    expect(JSON.parse(after.c2)).toEqual({ type: 'oauth', refresh: 'r' });
    expect(credentialSyncNote(result)).toContain('Updated the FreeLLMAPI key');
  });

  it('updates only the named profile\'s provider row when given its id', () => {
    seed([
      ['c1', 'freellmapi', JSON.stringify({ type: 'key', key: 'default-key' })],
      ['c2', 'freellmapi-work', JSON.stringify({ type: 'key', key: 'old-work-key' })],
    ]);
    const result = syncOpencodeCredential(dbPath, 'new-work-key', open, 'freellmapi-work');
    expect(result).toMatchObject({ status: 'updated', rows: 1 });
    const after = values();
    expect(JSON.parse(after.c1)).toEqual({ type: 'key', key: 'default-key' });
    expect(JSON.parse(after.c2)).toEqual({ type: 'key', key: 'new-work-key' });
  });

  it('keeps extra fields OpenCode stored and reports unchanged on a re-run', () => {
    seed([['c1', 'freellmapi', JSON.stringify({ type: 'key', key: 'old', extra: 1 })]]);
    syncOpencodeCredential(dbPath, 'k', open);
    expect(JSON.parse(values().c1)).toEqual({ type: 'key', key: 'k', extra: 1 });
    expect(syncOpencodeCredential(dbPath, 'k', open).status).toBe('unchanged');
  });

  it('never inserts a row: no row means OpenCode reads the config and auth.json', () => {
    seed([]);
    expect(syncOpencodeCredential(dbPath, 'k', open).status).toBe('no-row');
    expect(values()).toEqual({});
  });

  it('does nothing for OpenCode versions without the database or table', () => {
    expect(syncOpencodeCredential(dbPath, 'k', open).status).toBe('no-database');
    expect(fs.existsSync(dbPath)).toBe(false);
    seed([], 'CREATE TABLE session (id TEXT)');
    expect(syncOpencodeCredential(dbPath, 'k', open).status).toBe('no-table');
  });

  it('reports a missing SQLite driver with a hint instead of throwing', () => {
    seed([['c1', 'freellmapi', '{"type":"key","key":"old"}']]);
    const result = syncOpencodeCredential(dbPath, 'k', null);
    expect(result.status).toBe('unavailable');
    expect(credentialSyncNote(result)).toContain('Node.js 22.13');
  });
});
