// Migration: additive schema changes for key health diagnostics (#2599)
// Created: 2026-12-25
//
// DOWN: reversible (DROP TABLE / DROP INDEX / DROP COLUMN)
//
// Adds nullable diagnostic columns, a supporting index, and an append-only
// cooldown history table without altering or backfilling any existing rows:
//   - request_attempts.key_id        — exact api_keys.id alongside key_label
//   - request_attempts.started_at_ms — absolute attempt start timestamp (ms)
//   - requests.upstream_status       — numeric HTTP status from upstream errors
//   - idx_server_logs_request        — lookup index on server_logs(request_id)
//   - key_cooldown_events            — append-only cooldown history alongside
//                                      the existing upsert-only rate_limit_cooldowns
//
// Guarded so re-running over an already-migrated live database is idempotent.

import type { Db } from '../types.js';

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some(col => col.name === column);
}

export function up(db: Db): void {
  if (!hasColumn(db, 'request_attempts', 'key_id')) {
    db.prepare('ALTER TABLE request_attempts ADD COLUMN key_id INTEGER').run();
  }
  if (!hasColumn(db, 'request_attempts', 'started_at_ms')) {
    db.prepare('ALTER TABLE request_attempts ADD COLUMN started_at_ms INTEGER').run();
  }
  if (!hasColumn(db, 'requests', 'upstream_status')) {
    db.prepare('ALTER TABLE requests ADD COLUMN upstream_status INTEGER').run();
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_server_logs_request
      ON server_logs(request_id);

    CREATE TABLE IF NOT EXISTS key_cooldown_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL,
      model_id TEXT NOT NULL,
      key_id INTEGER NOT NULL,
      source TEXT NOT NULL,
      started_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_kce_key_time
      ON key_cooldown_events(key_id, started_at_ms);
  `);
}

export function down(db: Db): void {
  db.exec(`
    DROP INDEX IF EXISTS idx_kce_key_time;
    DROP TABLE IF EXISTS key_cooldown_events;
    DROP INDEX IF EXISTS idx_server_logs_request;
  `);
  if (hasColumn(db, 'requests', 'upstream_status')) {
    db.prepare('ALTER TABLE requests DROP COLUMN upstream_status').run();
  }
  if (hasColumn(db, 'request_attempts', 'started_at_ms')) {
    db.prepare('ALTER TABLE request_attempts DROP COLUMN started_at_ms').run();
  }
  if (hasColumn(db, 'request_attempts', 'key_id')) {
    db.prepare('ALTER TABLE request_attempts DROP COLUMN key_id').run();
  }
}
