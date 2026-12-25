import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../../db/migrate/runner.js';
import { up, down } from '../../../db/migrations/20261224_000001_remove_logfare_provider.js';

// Logfare shut down its site and API on 17 Dec 2026.

const dbs: Database.Database[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

async function migratedDb(): Promise<Database.Database> {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  dbs.push(db);
  await runMigrations(db, 'up');
  return db;
}

function logfareCounts(db: Database.Database) {
  const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  const modelIds = "(SELECT id FROM models WHERE platform = 'logfare')";
  return {
    keys: count("SELECT COUNT(*) AS n FROM api_keys WHERE platform = 'logfare'"),
    models: count("SELECT COUNT(*) AS n FROM models WHERE platform = 'logfare'"),
    overrides: count("SELECT COUNT(*) AS n FROM model_overrides WHERE platform = 'logfare'"),
    chain: count(`SELECT COUNT(*) AS n FROM fallback_config WHERE model_db_id IN ${modelIds}`),
    egress: count(`SELECT COUNT(*) AS n FROM model_egress WHERE model_db_id IN ${modelIds}`),
  };
}

describe('remove_logfare_provider migration', () => {
  it('removes Logfare keys, models, overrides, chain and route rows, keeps other providers, and DOWN restores them', async () => {
    const db = await migratedDb();
    // Undo the run above so the test starts from the pre-migration state a
    // user with a Logfare key has.
    down(db);
    const keyId = Number(db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('logfare', 'logfare', 'enc', 'iv', 'tag', 'healthy', 1)
    `).run().lastInsertRowid);
    const modelId = Number(db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, source)
      VALUES ('logfare', 'gemma-4-26b', 'Gemma 4 26B', 20, 7, 1, 'catalog')
    `).run().lastInsertRowid);
    db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 999, 1)').run(modelId);
    db.prepare("INSERT INTO model_egress (model_db_id, mode) VALUES (?, 'direct')").run(modelId);
    db.prepare("INSERT INTO model_overrides (platform, model_id) VALUES ('logfare', 'gemma-4-26b')").run();
    db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('groq', 'groq', 'enc', 'iv', 'tag', 'healthy', 1)
    `).run();
    const otherModels = (db.prepare("SELECT COUNT(*) AS n FROM models WHERE platform != 'logfare'").get() as { n: number }).n;
    expect(logfareCounts(db)).toEqual({ keys: 1, models: 1, overrides: 1, chain: 1, egress: 1 });

    up(db);
    expect(logfareCounts(db)).toEqual({ keys: 0, models: 0, overrides: 0, chain: 0, egress: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE platform = 'groq'").get()).toEqual({ n: 1 });
    expect((db.prepare("SELECT COUNT(*) AS n FROM models WHERE platform != 'logfare'").get() as { n: number }).n).toBe(otherModels);
    expect(db.pragma('foreign_key_check')).toEqual([]);

    down(db);
    expect(logfareCounts(db)).toEqual({ keys: 1, models: 1, overrides: 1, chain: 1, egress: 1 });
    expect(db.prepare('SELECT id, status, enabled FROM api_keys WHERE platform = ?').get('logfare'))
      .toEqual({ id: keyId, status: 'healthy', enabled: 1 });
    expect(db.prepare("SELECT value FROM settings WHERE key = 'migration_logfare_removed_rows'").get()).toBeUndefined();
  });
});
