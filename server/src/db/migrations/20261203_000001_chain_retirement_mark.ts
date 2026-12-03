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
// Rows that exist when this runs carry no record of who switched them off.
// For a model that is retired right now, its switched-off rows are marked, so
// a lifted retirement switches them back on. That is what every release before
// this one did, and it matters: a false retirement (a 5xx that said "not
// found", #2242) must not leave a live model off in every chain for good.
// The cost is one last time that a row the user had switched off by hand, for
// a model that is retired today, can come back on. Retirements recorded after
// this migration mark only the rows they switch off themselves.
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

function hasTable(db: Db, table: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

export function up(db: Db): void {
  for (const table of TABLES) {
    if (!hasColumn(db, table, 'disabled_by_retirement')) {
      db.prepare(`ALTER TABLE ${table} ADD COLUMN disabled_by_retirement INTEGER NOT NULL DEFAULT 0`).run();
      // Only on the run that adds the column, so a re-run never re-marks a row
      // the user has since switched off.
      if (hasTable(db, 'catalog_model_tombstones')) {
        db.prepare(`
          UPDATE ${table} SET disabled_by_retirement = 1
           WHERE enabled = 0
             AND model_db_id IN (
               SELECT m.id FROM models m
                 JOIN catalog_model_tombstones t
                   ON t.kind = 'chat' AND t.platform = m.platform AND t.model_id = m.model_id
                WHERE t.source = 'upstream_eol' AND m.source != 'user'
             )
        `).run();
      }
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
