// Migration: point mid-ladder requests rows at their ladder's attempt trail (#2150)
// Created: 2026-12-01
//
// DOWN: reversible (DROP COLUMN)
//
// A failover ladder writes one `requests` row per failed attempt plus its
// terminal row, but the per-attempt trail in `request_attempts` is stored once,
// against the terminal row only. Opening a mid-ladder error row in the
// dashboard therefore showed no trail and no attempt count.
//
// requests.attempts_request_id fixes that without copying the trail:
//   NULL    - the row owns its trail (the terminal row of a ladder), or it was
//             written outside a ladder (fusion sub-calls, embeddings, media),
//             or it predates this column. No backfill: old mid-ladder rows
//             keep their empty trail and age out with retention.
//   <id>    - a mid-ladder row; <id> is the terminal row of the same ladder,
//             whose request_attempts rows are the trail to show.
// Readers resolve COALESCE(attempts_request_id, id).
//
// No foreign key. Retention (services/request-retention.ts) prunes oldest
// first and the terminal row is the newest row of its ladder, so it normally
// outlives the rows that point at it; its request_attempts rows go with it
// (ON DELETE CASCADE). If the terminal row is removed first anyway (a manual
// delete, a hand-edited or restored DB), the dangling pointer simply matches
// no request_attempts rows: an empty trail and count 0, never an error. An
// ON DELETE SET NULL key would give the same result but make every requests
// delete look up referencing rows, which needs an extra index that every
// insert pays for.
//
// No index: no query filters or joins on this column. Readers fetch a
// requests row first (by created_at for the list, by primary key for the
// detail) and only then follow its pointer into
// idx_request_attempts_request_id.
//
// Guarded like every other column add: catalog-sync re-runs migrations over a
// live schema, so ALTERs must be idempotent.

import type { Db } from '../types.js';

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some(col => col.name === column);
}

export function up(db: Db): void {
  if (!hasColumn(db, 'requests', 'attempts_request_id')) {
    db.prepare('ALTER TABLE requests ADD COLUMN attempts_request_id INTEGER').run();
  }
}

export function down(db: Db): void {
  if (hasColumn(db, 'requests', 'attempts_request_id')) {
    db.prepare('ALTER TABLE requests DROP COLUMN attempts_request_id').run();
  }
}
