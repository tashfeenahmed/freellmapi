// Migration: per-model rate-limit windows on embedding_models
// PostgreSQL port of the upstream migration. All four columns are NULL by
// default ("no opinion"), exactly like the models table.
//
// DOWN: reversible (DROP COLUMN)

import type { Db } from '../types.js';

async function hasColumn(db: Db, table: string, column: string): Promise<boolean> {
  const columns = await db.all('SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema AND table_name = ?', [table]) as { name: string }[];
  return columns.some(col => col.name === column);
}

const LIMIT_COLUMNS = ['rpm_limit', 'rpd_limit', 'tpm_limit', 'tpd_limit'] as const;

export async function up(db: Db): Promise<void> {
  for (const column of LIMIT_COLUMNS) {
    if (!await hasColumn(db, 'embedding_models', column)) {
      await db.run(`ALTER TABLE embedding_models ADD COLUMN ${column} BIGINT`);
    }
  }
}

export async function down(db: Db): Promise<void> {
  for (const column of [...LIMIT_COLUMNS].reverse()) {
    if (await hasColumn(db, 'embedding_models', column)) {
      await db.run(`ALTER TABLE embedding_models DROP COLUMN ${column}`);
    }
  }
}
