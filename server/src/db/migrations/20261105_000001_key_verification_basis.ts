// Migration: verification_basis observability column on api_keys (#1516)
// PostgreSQL port of the upstream migration. See upstream header for rationale:
// records whether a healthy verdict rests on the /models probe only or on real
// inference. Display-only; NULL means never verified.
//
// DOWN: reversible (DROP COLUMN)

import type { Db } from '../types.js';

async function hasColumn(db: Db, table: string, column: string): Promise<boolean> {
  const columns = await db.all('SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema AND table_name = ?', [table]) as { name: string }[];
  return columns.some(col => col.name === column);
}

export async function up(db: Db): Promise<void> {
  if (!await hasColumn(db, 'api_keys', 'verification_basis')) {
    await db.run('ALTER TABLE api_keys ADD COLUMN verification_basis TEXT');
  }
}

export async function down(db: Db): Promise<void> {
  if (await hasColumn(db, 'api_keys', 'verification_basis')) {
    await db.run('ALTER TABLE api_keys DROP COLUMN verification_basis');
  }
}
