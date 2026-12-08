// Migration: remember which chain rows an upstream retirement switched off
// PostgreSQL port of the upstream migration. disabled_by_retirement marks rows
// the retirement itself switched off; triggers clear the mark when anything
// switches a marked row back on. The one-time backfill runs ONLY on the run
// that adds the column, so a re-run never re-marks a row the user has since
// switched off by hand. SQLite triggers ported to PG trigger functions
// (fork pattern, cf. 20260914).

import type { Db } from '../types.js';

const TABLES = ['fallback_config', 'profile_models'] as const;

async function hasColumn(db: Db, table: string, column: string): Promise<boolean> {
  const columns = await db.all('SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema AND table_name = ?', [table]) as { name: string }[];
  return columns.some(col => col.name === column);
}

async function hasTable(db: Db, table: string): Promise<boolean> {
  const row = await db.get<{ n: number }>(
    'SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = current_schema AND table_name = ?',
    [table],
  );
  return (row?.n ?? 0) > 0;
}

export async function up(db: Db): Promise<void> {
  for (const table of TABLES) {
    if (!await hasColumn(db, table, 'disabled_by_retirement')) {
      await db.run(`ALTER TABLE ${table} ADD COLUMN disabled_by_retirement BIGINT NOT NULL DEFAULT 0`);
      if (await hasTable(db, 'catalog_model_tombstones')) {
        await db.run(`
          UPDATE ${table} SET disabled_by_retirement = 1
           WHERE enabled = 0
             AND model_db_id IN (
               SELECT m.id FROM models m
                 JOIN catalog_model_tombstones t
                   ON t.kind = 'chat' AND t.platform = m.platform AND t.model_id = m.model_id
                WHERE t.source = 'upstream_eol' AND m.source != 'user'
             )`);
      }
    }
    await db.exec(`
      CREATE OR REPLACE FUNCTION ${table}_clear_retirement_mark_fn()
      RETURNS TRIGGER
      LANGUAGE plpgsql
      AS $fn$
      BEGIN
        IF NEW.enabled = 1 AND NEW.disabled_by_retirement = 1 THEN
          UPDATE ${table} SET disabled_by_retirement = 0 WHERE id = NEW.id;
        END IF;
        RETURN NEW;
      END;
      $fn$;

      DROP TRIGGER IF EXISTS ${table}_clear_retirement_mark ON ${table};
      CREATE TRIGGER ${table}_clear_retirement_mark
      AFTER UPDATE OF enabled ON ${table}
      FOR EACH ROW
      EXECUTE FUNCTION ${table}_clear_retirement_mark_fn()`);
  }
}

export async function down(db: Db): Promise<void> {
  for (const table of TABLES) {
    await db.exec(`
      DROP TRIGGER IF EXISTS ${table}_clear_retirement_mark ON ${table};
      DROP FUNCTION IF EXISTS ${table}_clear_retirement_mark_fn()`);
    if (await hasColumn(db, table, 'disabled_by_retirement')) {
      await db.run(`ALTER TABLE ${table} DROP COLUMN disabled_by_retirement`);
    }
  }
}
