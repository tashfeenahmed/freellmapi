import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { connectDb, defaultDbFactory } from '../../db/index.js';
import { nodeSqliteFactory } from '../../db/node-sqlite.js';
import { DEFAULT_MIGRATIONS } from '../../db/migrate/defaults.js';
import { applyMigrationsSync, runMigrationsSync } from '../../db/migrate/runner.js';
import type { Db } from '../../db/types.js';
import { decrypt, encrypt } from '../../lib/crypto.js';
import { createBackup, restoreBackup } from '../../services/backups.js';

// Not in Node 20, which CI also tests.
const hasNodeSqlite = (() => {
  try {
    createRequire(import.meta.url)('node:sqlite');
    return true;
  } catch {
    return false;
  }
})();

const ALL = DEFAULT_MIGRATIONS.map((m) => m.filename);

/** What earlier releases had applied. The later ones each lack a migration
 *  that was merged after its successor had been released. */
const RELEASES: { name: string; migrations: string[]; schema: string }[] = [
  release('v0.8.7', '20260823_000004_profile_auto_include.ts', 28),
  release('v0.9.5', '20260903_000002_response_cache.ts', 33, '20260901_000003_request_caller.ts'),
  release('v0.10.0', '20260915_000001_quota_snapshot_freshness.ts', 37, '20260913_000001_request_model_attribution.ts'),
  release('v0.16.4', '20261019_000001_remove_auray_provider.ts', 45, '20261007_000001_model_probe_status.ts'),
  release('v0.16.20', '20261104_000001_cloudflare_neuron_usage.ts', 48, '20261028_000001_custom_media_endpoint_identity.ts'),
  release('v0.16.26', '20261111_000002_profile_routing_strategy.ts', 51, '20261105_000001_key_verification_basis.ts'),
  release('v0.16.84', '20261216_000001_tombstone_catalog_ack.ts', 64),
  release('v0.16.87', '20261224_000001_remove_logfare_provider.ts', 66, '20261223_000001_routing_tiers.ts'),
];

function release(name: string, latest: string, count: number, without?: string) {
  return {
    name,
    migrations: ALL.filter((m) => m <= latest && m !== without),
    schema: `${count} migrations, latest ${latest}`,
  };
}

function addKey(db: Db, label: string, secret: string): number {
  const { encrypted, iv, authTag } = encrypt(secret);
  return Number(db.prepare(
    "INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag) VALUES ('groq', ?, ?, ?, ?)",
  ).run(label, encrypted, iv, authTag).lastInsertRowid);
}

function readKey(db: Db, id: number): string | null {
  const row = db.prepare('SELECT encrypted_key AS e, iv, auth_tag AS t FROM api_keys WHERE id = ?').get(id) as
    { e: string; iv: string; t: string } | undefined;
  return row ? decrypt(row.e, row.iv, row.t) : null;
}

function count(db: Db, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n;
}

function fileOf(db: Db, id: number): string {
  return (db.prepare('SELECT filepath FROM backups WHERE id = ?').get(id) as { filepath: string }).filepath;
}

/** Every release before this change wrote the header without this line. */
function dropMigrationsLine(file: string): void {
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^-- migrations: .*\n/m, ''));
}

describe.each([
  ['better-sqlite3', defaultDbFactory()] as const,
  ...(hasNodeSqlite ? [['node:sqlite', nodeSqliteFactory] as const] : []),
])('restore a backup made before an update (%s)', (_driver, factory) => {
  let dir: string;
  let db: Db;

  beforeEach(() => {
    vi.stubEnv('ENCRYPTION_KEY', '1'.repeat(64));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeapi-restore-'));
    db = connectDb(path.join(dir, 'freeapi.db'), { factory });
  });

  afterEach(() => {
    db.close?.();
    fs.rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each(RELEASES)('brings back everything from a $name backup', ({ migrations, schema }) => {
    applyMigrationsSync(db, new Set(migrations));
    const keyId = addKey(db, 'mine', 'sk-before-update');
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('my_setting', 'kept')").run();
    db.prepare("INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, latency_ms) VALUES ('groq', 'm', ?, 'success', 10, 5, 1)").run(keyId);
    const models = count(db, 'models');
    const backup = createBackup(db, { source: 'pre-update' });
    dropMigrationsLine(fileOf(db, backup.id));
    expect(fs.readFileSync(fileOf(db, backup.id), 'utf8')).toContain(`-- schema: ${schema}\n`);

    // The update, and what a direct update of this data gives.
    runMigrationsSync(db, 'up');
    const usage = db.prepare('SELECT requests, tokens FROM key_monthly_usage WHERE key_id = ?').get(keyId);
    const modelsAfterUpdate = count(db, 'models');
    expect(models).toBeGreaterThan(0);

    db.prepare('DELETE FROM api_keys').run();
    db.exec('DELETE FROM profile_models; DELETE FROM fallback_config; DELETE FROM models');
    db.prepare("DELETE FROM settings WHERE key = 'my_setting'").run();
    const newKey = addKey(db, 'later', 'sk-after-update');
    db.prepare("INSERT INTO users (email, password_hash) VALUES ('owner@example.com', 'hash')").run();

    const { snapshot } = restoreBackup(db, backup.id);

    expect(readKey(db, keyId)).toBe('sk-before-update');
    expect(count(db, 'api_keys')).toBe(1);
    expect(count(db, 'models')).toBe(modelsAfterUpdate);
    expect(count(db, 'requests')).toBe(1);
    expect(db.prepare("SELECT value FROM settings WHERE key = 'my_setting'").get()).toEqual({ value: 'kept' });
    expect(db.prepare('SELECT requests, tokens FROM key_monthly_usage WHERE key_id = ?').get(keyId)).toEqual(usage);
    expect(db.prepare('SELECT email FROM users').all()).toEqual([{ email: 'owner@example.com' }]);
    expect(count(db, 'migrations')).toBe(ALL.length);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(fs.readdirSync(path.join(dir, 'backups')).filter((f) => !f.endsWith('.sql'))).toEqual([]);

    // The usage triggers still work, and the undo snapshot restores as well.
    db.prepare("INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, latency_ms) VALUES ('groq', 'm', ?, 'success', 1, 1, 1)").run(keyId);
    expect(db.prepare('SELECT requests FROM key_monthly_usage WHERE key_id = ?').get(keyId)).toEqual({ requests: 2 });
    restoreBackup(db, snapshot.id);
    expect(readKey(db, newKey)).toBe('sk-after-update');
  });

  it('replaces only the tables of a partial backup', () => {
    applyMigrationsSync(db, new Set(RELEASES.at(-1)!.migrations));
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('my_setting', 'old')").run();
    const backup = createBackup(db, { tables: ['settings'] });
    runMigrationsSync(db, 'up');
    db.prepare("UPDATE settings SET value = 'new' WHERE key = 'my_setting'").run();
    const unified = db.prepare("SELECT value FROM settings WHERE key = 'unified_api_key'").get();
    const keyId = addKey(db, 'later', 'sk-after-update');

    restoreBackup(db, backup.id);
    expect(db.prepare("SELECT value FROM settings WHERE key = 'my_setting'").get()).toEqual({ value: 'old' });
    expect(db.prepare("SELECT value FROM settings WHERE key = 'unified_api_key'").get()).toEqual(unified);
    expect(readKey(db, keyId)).toBe('sk-after-update');
  });

  it('keeps the encryption key the server is running with', () => {
    // Without ENCRYPTION_KEY the first migration would make a new key for the
    // temporary database and the server would go on with that one.
    applyMigrationsSync(db, new Set(RELEASES.at(-1)!.migrations));
    const keyId = addKey(db, 'mine', 'sk-before-update');
    const backup = createBackup(db);
    runMigrationsSync(db, 'up');
    vi.stubEnv('ENCRYPTION_KEY', '');

    restoreBackup(db, backup.id);
    expect(readKey(db, keyId)).toBe('sk-before-update');
    expect(fs.existsSync(path.join(dir, 'backups', '.encryption-key'))).toBe(false);
  });

  it('changes nothing when the older rows do not load', () => {
    applyMigrationsSync(db, new Set(RELEASES.at(-1)!.migrations));
    const backup = createBackup(db);
    fs.appendFileSync(fileOf(db, backup.id), 'INSERT INTO "models" ("no_such_column") VALUES (1);\n');
    runMigrationsSync(db, 'up');
    const keyId = addKey(db, 'later', 'sk-after-update');

    expect(() => restoreBackup(db, backup.id)).toThrow(/the database is unchanged/);
    expect(readKey(db, keyId)).toBe('sk-after-update');
    expect(fs.readdirSync(path.join(dir, 'backups')).filter((f) => !f.endsWith('.sql'))).toEqual([]);
  });

  it('refuses a backup from a newer release, and a database a newer release has opened', () => {
    runMigrationsSync(db, 'up');
    const backup = createBackup(db);
    const file = fileOf(db, backup.id);
    const text = fs.readFileSync(file, 'utf8');
    const newer = `${ALL.length + 1} migrations, latest 20990101_000001_future.ts`;
    fs.writeFileSync(file, text
      .replace(/^-- schema: .*$/m, `-- schema: ${newer}`)
      .replace(/^(-- migrations: .*)$/m, '$1, 20990101_000001_future.ts'));
    expect(() => restoreBackup(db, backup.id)).toThrow(/different schema version.*newest version/);

    fs.writeFileSync(file, text);
    db.prepare("INSERT INTO migrations (filename) VALUES ('20990101_000001_future.ts')").run();
    expect(() => restoreBackup(db, backup.id)).toThrow(/different schema version.*newest version/);
  });
});
