// Migration: per-profile routing strategy
// PostgreSQL port of the upstream migration. NULL means "inherit the global
// strategy", so every existing install keeps its current behaviour.
//
// DOWN: reversible (DROP COLUMN)

import type { Db } from '../types.js';

async function hasColumn(db: Db, table: string, column: string): Promise<boolean> {
  const columns = await db.all('SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema AND table_name = ?', [table]) as { name: string }[];
  return columns.some(col => col.name === column);
}

export async function up(db: Db): Promise<void> {
  if (!await hasColumn(db, 'profiles', 'routing_strategy')) {
    await db.run('ALTER TABLE profiles ADD COLUMN routing_strategy TEXT');
  }
}

export async function down(db: Db): Promise<void> {
  if (await hasColumn(db, 'profiles', 'routing_strategy')) {
    await db.run('ALTER TABLE profiles DROP COLUMN routing_strategy');
  }
}
