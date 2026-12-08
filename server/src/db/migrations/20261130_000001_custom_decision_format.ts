// Migration: per-model wire format for custom decision endpoints (#2148)
// PostgreSQL port of the upstream migration. NULL / 'decide' posts to
// {base_url}/decide; 'systemone' posts to {base_url}/systemone. No backfill:
// rows from before this column keep their existing behaviour.
//
// DOWN: reversible (DROP COLUMN)

import type { Db } from '../types.js';

async function hasColumn(db: Db, table: string, column: string): Promise<boolean> {
  const columns = await db.all('SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema AND table_name = ?', [table]) as { name: string }[];
  return columns.some(col => col.name === column);
}

export async function up(db: Db): Promise<void> {
  if (!await hasColumn(db, 'media_models', 'decision_format')) {
    await db.run('ALTER TABLE media_models ADD COLUMN decision_format TEXT');
  }
}

export async function down(db: Db): Promise<void> {
  if (await hasColumn(db, 'media_models', 'decision_format')) {
    await db.run('ALTER TABLE media_models DROP COLUMN decision_format');
  }
}
