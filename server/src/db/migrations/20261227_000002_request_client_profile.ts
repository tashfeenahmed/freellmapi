// Migration: record which client profile sent each request
// Created: 2026-12-27
//
// DOWN: reversible (DROP COLUMN; the per-row attribution is lost)
//
// A client-profile key (#411) resolves to a profile id at auth time, but the
// request log never kept it, so "which client made this call" could only be
// guessed from IP, user agent and timing. `client_profile_id` stores the id of
// the profile the request authenticated as. NULL means the unified key, a
// request rejected before auth, or any historical row. No foreign key: a
// deleted profile must not break or rewrite old log rows.

import type { Db } from '../types.js';

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some((candidate) => candidate.name === column);
}

export function up(db: Db): void {
  if (!hasColumn(db, 'requests', 'client_profile_id')) {
    db.prepare('ALTER TABLE requests ADD COLUMN client_profile_id INTEGER').run();
  }
}

export function down(db: Db): void {
  if (hasColumn(db, 'requests', 'client_profile_id')) {
    db.prepare('ALTER TABLE requests DROP COLUMN client_profile_id').run();
  }
}
