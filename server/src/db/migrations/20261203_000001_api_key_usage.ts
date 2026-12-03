// Migration: attribute every logged request to the inference API key that made it
// Created: 2026-12-03
//
// DOWN: reversible (DROP TABLE + DROP COLUMN)
//
// Until now a `requests` row recorded the caller's IP and User-Agent but not
// WHICH gateway API key authenticated it, so usage could only be measured for
// the install as a whole. Two additions:
//
//   requests.client_api_key_id
//     NULL - no inference key was involved (rejected before auth, background
//            work, rows that predate this column).
//     0    - the unified API key.
//     <n>  - client_profiles.id of the per-client key.
//     No foreign key: deleting a client key must not erase or rewrite the
//     history of what it consumed.
//
//   api_key_usage_hourly
//     Durable per-hour, per-key roll-up written in the same transaction as the
//     raw row (lib/request-log.ts). Raw rows are pruned by count and age
//     (services/request-retention.ts), so per-key totals read from this table,
//     never from `requests`. Same hour format and age bound as request_hourly.
//
// Guarded like every other change: catalog-sync re-runs migrations over a live
// schema, so every statement must be idempotent.

import type { Db } from '../types.js';

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some(col => col.name === column);
}

export function up(db: Db): void {
  if (!hasColumn(db, 'requests', 'client_api_key_id')) {
    db.prepare('ALTER TABLE requests ADD COLUMN client_api_key_id INTEGER').run();
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS api_key_usage_hourly (
      hour TEXT NOT NULL,
      client_api_key_id INTEGER NOT NULL,
      total_requests INTEGER NOT NULL DEFAULT 0,
      success_count INTEGER NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (hour, client_api_key_id)
    );
    CREATE INDEX IF NOT EXISTS idx_api_key_usage_hourly_key
      ON api_key_usage_hourly (client_api_key_id, hour);
  `);
}

export function down(db: Db): void {
  db.exec('DROP TABLE IF EXISTS api_key_usage_hourly;');
  if (hasColumn(db, 'requests', 'client_api_key_id')) {
    db.prepare('ALTER TABLE requests DROP COLUMN client_api_key_id').run();
  }
}
