// Migration: point mid-ladder requests rows at their ladder's attempt trail (#2150)
// PostgreSQL port of the upstream migration. NULL means the row owns its
// trail (or predates this column); no backfill. No FK, no index (see upstream
// header for the retention reasoning).
//
// DOWN: reversible (DROP COLUMN)

import type { Db } from '../types.js';

async function hasColumn(db: Db, table: string, column: string): Promise<boolean> {
  const columns = await db.all('SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema AND table_name = ?', [table]) as { name: string }[];
  return columns.some(col => col.name === column);
}

export async function up(db: Db): Promise<void> {
  if (!await hasColumn(db, 'requests', 'attempts_request_id')) {
    await db.run('ALTER TABLE requests ADD COLUMN attempts_request_id BIGINT');
  }
}

export async function down(db: Db): Promise<void> {
  if (await hasColumn(db, 'requests', 'attempts_request_id')) {
    await db.run('ALTER TABLE requests DROP COLUMN attempts_request_id');
  }
}
