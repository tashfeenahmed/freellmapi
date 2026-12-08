// Migration: Cloudflare Workers AI neuron ledger
// PostgreSQL port of the upstream migration. One row per UTC day, account and
// model; see upstream header / services/cloudflare-neurons.ts for the metering
// rationale. SQLite REAL ported as DOUBLE PRECISION, INTEGER as BIGINT.
//
// DOWN: reversible (drops cloudflare_neuron_usage)

import type { Db } from '../types.js';

export async function up(db: Db): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS cloudflare_neuron_usage (
      day TEXT NOT NULL,
      account_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      calls BIGINT NOT NULL DEFAULT 0,
      settled_calls BIGINT NOT NULL DEFAULT 0,
      input_tokens BIGINT NOT NULL DEFAULT 0,
      output_tokens BIGINT NOT NULL DEFAULT 0,
      neurons DOUBLE PRECISION NOT NULL DEFAULT 0,
      remote_neurons DOUBLE PRECISION,
      remote_checked_at_ms BIGINT,
      PRIMARY KEY (day, account_id, model_id)
    )`);
}

export async function down(db: Db): Promise<void> {
  await db.exec('DROP TABLE IF EXISTS cloudflare_neuron_usage');
}
