import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { runMigrations } from '../../../db/migrate/runner.js';
import { up, down } from '../../../db/migrations/20261201_000001_request_attempts_pointer.js';

// requests.attempts_request_id (#2150): a nullable pointer from a mid-ladder
// requests row to its ladder's terminal row. ADD COLUMN only, no backfill, no
// index; down drops it again and keeps every row.

function columns(db: Database.Database): { name: string; type: string; notnull: number; dflt_value: unknown }[] {
  return db.prepare('PRAGMA table_info(requests)').all() as any[];
}

function requestIndexes(db: Database.Database): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'requests' ORDER BY name").all() as { name: string }[])
    .map(r => r.name);
}

describe('20261201_000001_request_attempts_pointer', () => {
  it('adds a nullable INTEGER column with no default and no index, leaving existing rows NULL', async () => {
    const db = new Database(':memory:');
    try {
      await runMigrations(db, 'up');
      down(db);
      const indexesBefore = requestIndexes(db);
      db.prepare("INSERT INTO requests (platform, model_id, status) VALUES ('groq', 'm', 'error')").run();

      up(db);
      const col = columns(db).find(c => c.name === 'attempts_request_id');
      expect(col).toMatchObject({ type: 'INTEGER', notnull: 0, dflt_value: null });
      expect(requestIndexes(db)).toEqual(indexesBefore);
      // No backfill: the pre-existing row stays NULL.
      expect(db.prepare('SELECT attempts_request_id FROM requests').all()).toEqual([{ attempts_request_id: null }]);

      // Idempotent: catalog-sync re-runs migrations over a live schema.
      expect(() => up(db)).not.toThrow();
    } finally {
      db.close();
    }
  });

  it('down drops the column and keeps the rows; up after down restores it', async () => {
    const db = new Database(':memory:');
    try {
      await runMigrations(db, 'up');
      db.prepare("INSERT INTO requests (platform, model_id, status) VALUES ('groq', 'm', 'success')").run();
      db.prepare("INSERT INTO requests (platform, model_id, status, attempts_request_id) VALUES ('groq', 'm', 'error', 1)").run();

      down(db);
      expect(columns(db).some(c => c.name === 'attempts_request_id')).toBe(false);
      expect(db.prepare('SELECT COUNT(*) AS c FROM requests').get()).toEqual({ c: 2 });
      expect(() => down(db)).not.toThrow();

      up(db);
      expect(columns(db).some(c => c.name === 'attempts_request_id')).toBe(true);
    } finally {
      db.close();
    }
  });
});
