// Migration: model_probe_status — proactive per-model probe results (#1438 PR 1).
// PostgreSQL port of the upstream migration (deleted from the fork during the
// PG rewrite; restored here as a forward-only additive migration).
//
// DOWN: reversible (DROP TABLE)

import type { Db } from '../types.js';

export async function up(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS model_probe_status (
      platform TEXT NOT NULL,
      model_id TEXT NOT NULL,
      endpoint_scope TEXT,
      key_id BIGINT NOT NULL,
      status TEXT NOT NULL DEFAULT 'unknown',
      last_probed_at TEXT,
      last_error TEXT,
      latency_ms BIGINT,
      PRIMARY KEY (platform, model_id, endpoint_scope, key_id)
    )`);
  await db.exec(`CREATE INDEX IF NOT EXISTS idx_model_probe_status_probed_at
    ON model_probe_status(last_probed_at)`);
}

export async function down(db: Db): Promise<void> {
  await db.exec('DROP TABLE IF EXISTS model_probe_status');
}
