// Migration: remember which chain rows an upstream retirement switched off
// Created: 2026-12-03
//
// DOWN: reversible (DROP TRIGGER, DROP COLUMN)
//
// When a provider retires a model (#634), retireCatalogModelUpstream switches
// the model off in fallback_config and in every chain. Lifting the retirement
// used to switch it back on in all of them, including chains where the user
// had switched it off by hand (#2240). `disabled_by_retirement = 1` marks a
// row the retirement itself switched off, so a lifted retirement switches on
// only those rows.
//
// Existing rows start unmarked. For a model that is retired when this runs,
// nothing records whether its rows were switched off by the retirement or by
// the user, so we do not guess: those rows stay off when the retirement is
// lifted, and the user can switch them on in the dashboard. That never routes
// to a model against the user's choice. Retirements recorded after this
// migration are marked and come back on by themselves.
//
// The triggers clear the mark when anything switches a marked row back on (the
// dashboard, the API, a config import). From then on the switch is the user's:
// if they switch it off again, a lifted retirement leaves it off.
//
// Guarded like every other column add: catalog-sync re-runs migrations over a
// live schema, so the ALTERs must be idempotent.

import type { Db } from '../types.js';

const TABLES = ['fallback_config', 'profile_models'] as const;

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some(col => col.name === column);
}

export function up(db: Db): void {
  for (const table of TABLES) {
    if (!hasColumn(db, table, 'disabled_by_retirement')) {
      db.prepare(`ALTER TABLE ${table} ADD COLUMN disabled_by_retirement INTEGER NOT NULL DEFAULT 0`).run();
    }
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${table}_clear_retirement_mark
      AFTER UPDATE OF enabled ON ${table}
      WHEN NEW.enabled = 1 AND NEW.disabled_by_retirement = 1
      BEGIN
        UPDATE ${table} SET disabled_by_retirement = 0 WHERE id = NEW.id;
      END;
    `);
  }
}

export function down(db: Db): void {
  for (const table of TABLES) {
    db.exec(`DROP TRIGGER IF EXISTS ${table}_clear_retirement_mark;`);
    if (hasColumn(db, table, 'disabled_by_retirement')) {
      db.prepare(`ALTER TABLE ${table} DROP COLUMN disabled_by_retirement`).run();
    }
  }
}
