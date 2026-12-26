// Migration: add explicit per-provider priority column to api_keys (#2632)
// Created: 2026-12-26
//
// DOWN: reversible (DROP COLUMN)
//
// Lower number = higher priority (0 is the default / highest). Existing keys
// all default to 0, so routing order is unchanged until an operator reorders
// keys within a provider. Guarded so re-running over a live DB is idempotent.

import type { Db } from '../types.js';

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some(col => col.name === column);
}

export function up(db: Db): void {
  if (!hasColumn(db, 'api_keys', 'priority')) {
    db.prepare('ALTER TABLE api_keys ADD COLUMN priority INTEGER NOT NULL DEFAULT 0').run();
  }
}

export function down(db: Db): void {
  if (hasColumn(db, 'api_keys', 'priority')) {
    db.prepare('ALTER TABLE api_keys DROP COLUMN priority').run();
  }
}
