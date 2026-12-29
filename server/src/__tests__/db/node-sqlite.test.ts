import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

// node:sqlite ships in Node 22.13+. CI also tests Node 20, where the built-in
// module (and therefore the Android fallback) does not exist — skip the tests
// that open a database there; the factory-selection test still runs everywhere.
const hasNodeSqlite = (() => {
  try {
    createRequire(import.meta.url)('node:sqlite');
    return true;
  } catch {
    return false;
  }
})();
const itWithSqlite = it.skipIf(!hasNodeSqlite);
import { connectDb, defaultDbFactory } from '../../db/index.js';
import { nodeSqliteFactory } from '../../db/node-sqlite.js';
import { runMigrationsSync } from '../../db/migrate/runner.js';
import type { Db } from '../../db/types.js';

describe('node:sqlite driver', () => {
  let db: Db | undefined;
  const tempDirs: string[] = [];

  afterEach(() => {
    db?.close?.();
    db = undefined;
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is selected for Android, and not elsewhere when better-sqlite3 loads', () => {
    expect(defaultDbFactory('android')).toBe(nodeSqliteFactory);
    expect(defaultDbFactory('darwin')).not.toBe(nodeSqliteFactory);
    expect(defaultDbFactory('linux')).not.toBe(nodeSqliteFactory);
  });

  describe('fallback when better-sqlite3 cannot be loaded (#2440)', () => {
    const notInstalled = () => {
      throw new Error('better-sqlite3 is not installed. It is an optional dependency.');
    };
    // The package loads, but its native addon fails at the first connection.
    class WrongAbiDatabase {
      constructor() {
        throw new Error('The module better_sqlite3.node was compiled against a different Node.js version using NODE_MODULE_VERSION 137.');
      }
    }

    it('uses node:sqlite and logs one line with the original error', () => {
      const warn = vi.fn();
      const factory = defaultDbFactory('linux', {
        loadBetterSqlite: notInstalled,
        nodeSqliteAvailable: () => true,
        warn,
      });

      expect(factory).toBe(nodeSqliteFactory);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toBe(
        '[db] Using the built-in node:sqlite driver. better-sqlite3 is not installed. It is an optional dependency.',
      );
    });

    it('falls back when the native addon fails to load', () => {
      const warn = vi.fn();
      const factory = defaultDbFactory('darwin', {
        loadBetterSqlite: () => WrongAbiDatabase,
        nodeSqliteAvailable: () => true,
        warn,
      });

      expect(factory).toBe(nodeSqliteFactory);
      expect(warn.mock.calls[0][0]).toContain(
        'better-sqlite3 could not be loaded: The module better_sqlite3.node was compiled against a different Node.js version',
      );
    });

    it('throws the original error when this Node has no node:sqlite', () => {
      let thrown: Error | undefined;
      try {
        defaultDbFactory('linux', { loadBetterSqlite: () => WrongAbiDatabase, nodeSqliteAvailable: () => false, warn: vi.fn() });
      } catch (error) {
        thrown = error as Error;
      }

      expect(thrown?.message).toMatch(/^better-sqlite3 could not be loaded: The module better_sqlite3\.node was compiled/);
      expect(thrown?.message).toContain('Node.js 22.13 or newer has a built-in SQLite driver');
      expect((thrown?.cause as Error).message).toMatch(/^The module better_sqlite3\.node/);
    });

    it('keeps better-sqlite3 when it works, and a file error does not change the driver', () => {
      const opened: string[] = [];
      class FileErrorDatabase {
        constructor(file: string) {
          opened.push(file);
          if (file !== ':memory:') throw new Error('SQLITE_CANTOPEN: unable to open database file');
        }
        close() {}
      }
      const warn = vi.fn();
      const factory = defaultDbFactory('linux', {
        loadBetterSqlite: () => FileErrorDatabase,
        nodeSqliteAvailable: () => true,
        warn,
      });

      expect(factory).not.toBe(nodeSqliteFactory);
      expect(() => factory('/data/freeapi.db')).toThrow('SQLITE_CANTOPEN');
      expect(opened).toEqual([':memory:', '/data/freeapi.db']);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  itWithSqlite('runs the complete application migration set', () => {
    db = connectDb(':memory:', { factory: nodeSqliteFactory, ensureDir: false });
    runMigrationsSync(db, 'up');

    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
    expect(tables.map((row) => row.name)).toContain('api_keys');
    expect((db.prepare('SELECT COUNT(*) AS count FROM models').get() as { count: number }).count).toBeGreaterThan(0);
  });

  itWithSqlite('opens a file-backed database with WAL and file metadata', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-node-sqlite-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'freeapi.db');

    db = connectDb(dbPath, { factory: nodeSqliteFactory });
    db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare('INSERT INTO sample (value) VALUES (?)').run('persisted');

    expect(db.name).toBe(dbPath);
    expect(db.memory).toBe(false);
    expect(fs.existsSync(dbPath)).toBe(true);
    expect(db.pragma('journal_mode')).toEqual([{ journal_mode: 'wal' }]);
  });

  itWithSqlite('supports nested transaction commit and rollback semantics', () => {
    db = connectDb(':memory:', { factory: nodeSqliteFactory, ensureDir: false });
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');

    const outer = db.transaction(() => {
      db!.prepare('INSERT INTO items (value) VALUES (?)').run('outer');
      db!.transaction(() => {
        db!.prepare('INSERT INTO items (value) VALUES (?)').run('inner');
      })();

      try {
        db!.transaction(() => {
          db!.prepare('INSERT INTO items (value) VALUES (?)').run('rolled-back');
          throw new Error('rollback inner savepoint');
        })();
      } catch {
        // The outer transaction remains usable and commits.
      }
    });

    outer();

    const rows = db.prepare('SELECT value FROM items ORDER BY id').all() as { value: string }[];
    expect(rows.map((row) => row.value)).toEqual(['outer', 'inner']);
  });
});
