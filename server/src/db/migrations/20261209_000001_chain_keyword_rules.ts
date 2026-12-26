// Migration: keyword rules for named fallback chains (#1868)
// Created: 2026-12-09
//
// DOWN: reversible (DROP COLUMN)
//
// `include_keywords` and `exclude_keywords` hold comma-separated words. A
// catalog model whose id contains an include word, and no exclude word, joins
// the chain when the catalog sync adds it. NULL on both (every existing chain)
// keeps the old behaviour.
//
// Guarded like every other column add: catalog-sync re-runs migrations over a
// live schema, so the ALTERs must be idempotent.

import type { Db } from '../types.js';

const COLUMNS = ['include_keywords', 'exclude_keywords'] as const;

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some(col => col.name === column);
}

export function up(db: Db): void {
  for (const column of COLUMNS) {
    if (!hasColumn(db, 'profiles', column)) {
      db.prepare(`ALTER TABLE profiles ADD COLUMN ${column} TEXT`).run();
    }
  }
}

export function down(db: Db): void {
  for (const column of COLUMNS) {
    if (hasColumn(db, 'profiles', column)) {
      db.prepare(`ALTER TABLE profiles DROP COLUMN ${column}`).run();
    }
  }
}
