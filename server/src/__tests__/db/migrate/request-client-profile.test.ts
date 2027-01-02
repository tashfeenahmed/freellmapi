import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { up, down } from '../../../db/migrations/20261227_000002_request_client_profile.js';

// The migration only adds one nullable column to requests; a minimal stand-in
// table is enough to verify the roundtrip and that existing rows survive.
function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL,
      model_id TEXT NOT NULL,
      status TEXT NOT NULL
    );
    INSERT INTO requests (platform, model_id, status) VALUES ('groq', 'm', 'success');
  `);
  return db;
}

function hasColumn(db: Database.Database): boolean {
  const cols = db.prepare('PRAGMA table_info(requests)').all() as { name: string }[];
  return cols.some((c) => c.name === 'client_profile_id');
}

const dbs: Database.Database[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

describe('request_client_profile migration', () => {
  it('adds a nullable client_profile_id column; existing rows read NULL', () => {
    const db = makeDb();
    dbs.push(db);
    expect(hasColumn(db)).toBe(false);
    up(db);
    expect(hasColumn(db)).toBe(true);
    const row = db.prepare('SELECT client_profile_id FROM requests WHERE id = 1').get() as { client_profile_id: number | null };
    expect(row.client_profile_id).toBeNull();
  });

  it('is idempotent: a second up() is a no-op', () => {
    const db = makeDb();
    dbs.push(db);
    up(db);
    up(db);
    expect(hasColumn(db)).toBe(true);
  });

  it('down() drops the column and keeps the rows; up() can add it back', () => {
    const db = makeDb();
    dbs.push(db);
    up(db);
    db.prepare('UPDATE requests SET client_profile_id = 3 WHERE id = 1').run();
    down(db);
    expect(hasColumn(db)).toBe(false);
    expect((db.prepare('SELECT COUNT(*) AS n FROM requests').get() as { n: number }).n).toBe(1);
    down(db); // second down() is a no-op
    up(db);
    expect(hasColumn(db)).toBe(true);
  });
});
