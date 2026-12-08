// Migration: per-model input_type for custom embedding endpoints
// PostgreSQL port of the upstream migration. NULL means "no opinion": the
// request goes out exactly as it did before.
//
// DOWN: reversible (DROP COLUMN)

import type { Db } from '../types.js';

async function hasColumn(db: Db, table: string, column: string): Promise<boolean> {
  const columns = await db.all('SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema AND table_name = ?', [table]) as { name: string }[];
  return columns.some(col => col.name === column);
}

export async function up(db: Db): Promise<void> {
  if (!await hasColumn(db, 'embedding_models', 'input_type')) {
    await db.run('ALTER TABLE embedding_models ADD COLUMN input_type TEXT');
  }
}

export async function down(db: Db): Promise<void> {
  if (await hasColumn(db, 'embedding_models', 'input_type')) {
    await db.run('ALTER TABLE embedding_models DROP COLUMN input_type');
  }
}
