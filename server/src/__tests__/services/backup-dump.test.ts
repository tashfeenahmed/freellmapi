import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDb } from '../../db/index.js';
import type { Db } from '../../db/types.js';
import { readDumpStatements } from '../../services/backup-dump.js';
import { createBackup, restoreBackup } from '../../services/backups.js';

const MB = 1024 * 1024;

describe('backup dump files', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeapi-dump-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function statements(text: string): { sql: string; bare: string }[] {
    const file = path.join(dir, 'dump.sql');
    fs.writeFileSync(file, text);
    return [...readDumpStatements(file)].map((s) => ({ sql: s.sql.trim(), bare: s.bare.trim() }));
  }

  it('splits on the semicolons that end a statement and on no others', () => {
    expect(statements(`-- the owner's note; really
DELETE FROM "a;b";
INSERT INTO "t" ("x") VALUES ('it''s; -- not /* a comment'), (X'3b');
/* a 'quote; */ DELETE FROM u -- last; one
`)).toEqual([
      { sql: `-- the owner's note; really\nDELETE FROM "a;b";`, bare: 'DELETE FROM "a;b";' },
      { sql: `INSERT INTO "t" ("x") VALUES ('it''s; -- not /* a comment'), (X'3b');`, bare: `INSERT INTO "t" ("x") VALUES (''''), (X'');` },
      { sql: `/* a 'quote; */ DELETE FROM u -- last; one`, bare: 'DELETE FROM u' },
    ]);
  });

  it('gives the same statements wherever the file is cut into reads', () => {
    // The reader takes 1 MB at a time. Move each two-character token, and a
    // multi-byte character, over that boundary.
    for (const tail of ["-- it's\nDELETE FROM a;", "/* it's */DELETE FROM a;", "/* ' **/DELETE FROM a;", "'é''é' ;"]) {
      for (let back = 0; back <= tail.length; back += 1) {
        const head = 'SELECT 1;';
        const filler = ' '.repeat(MB - head.length - back);
        const result = statements(`${head}${filler}${tail}`);
        expect(result.map((s) => s.sql), `${tail} at -${back}`).toEqual([head, tail]);
      }
    }
  });

  it('refuses a file that ends inside a value', () => {
    expect(() => statements(`INSERT INTO "t" VALUES ('cut off`)).toThrow(/incomplete/);
  });

  describe('of a database', () => {
    let db: Db;

    beforeEach(() => {
      vi.stubEnv('ENCRYPTION_KEY', '1'.repeat(64));
      vi.spyOn(console, 'log').mockImplementation(() => {});
      db = initDb(path.join(dir, 'freeapi.db'));
    });

    afterEach(() => db.close?.());

    it('never holds more than one piece of a large table as text', () => {
      // One string for the whole dump is what failed: "Invalid string length"
      // above 512 MB of text, and no backup, restore or app update after that.
      db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, data BLOB, note TEXT)');
      const insert = db.prepare('INSERT INTO big (data, note) VALUES (?, ?)');
      for (let i = 0; i < 12; i += 1) insert.run(Buffer.alloc(MB, i), `image ${i}`);

      const writes = vi.spyOn(fs, 'writeFileSync');
      const backup = createBackup(db);
      const sizes = writes.mock.calls.map(([, data]) => String(data).length);
      writes.mockRestore();
      expect(backup.filesize).toBeGreaterThan(24 * MB);
      expect(Math.max(...sizes)).toBeLessThan(4 * MB);

      const file = path.join(dir, 'backups', backup.filename);
      let longest = 0;
      for (const statement of readDumpStatements(file)) longest = Math.max(longest, statement.sql.length);
      expect(longest).toBeLessThan(4 * MB);

      db.exec('DELETE FROM big');
      restoreBackup(db, backup.id);
      const rows = db.prepare('SELECT id, data, note FROM big ORDER BY id').all() as { data: Uint8Array; note: string }[];
      expect(rows).toHaveLength(12);
      expect(rows.every((r, i) => r.note === `image ${i}` && Buffer.from(r.data).equals(Buffer.alloc(MB, i)))).toBe(true);
    });

    it('brings back text with a NUL character, quotes and line ends', () => {
      const text = "a\0b 'c' \"d\"; -- e\r\n/* é 🙂";
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('odd', ?)").run(text);
      const backup = createBackup(db);
      db.prepare("DELETE FROM settings WHERE key = 'odd'").run();
      restoreBackup(db, backup.id);
      expect(db.prepare("SELECT value FROM settings WHERE key = 'odd'").get()).toEqual({ value: text });
    });

    it('leaves no file and no list entry when a backup fails', () => {
      const writes = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      });
      expect(() => createBackup(db)).toThrow(/ENOSPC/);
      writes.mockRestore();
      expect(fs.readdirSync(path.join(dir, 'backups'))).toEqual([]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM backups').get()).toEqual({ n: 0 });
    });
  });
});
