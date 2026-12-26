import type { Db } from '../types.js';

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some((candidate) => candidate.name === column);
}

export function up(db: Db): void {
  if (!hasColumn(db, 'api_keys', 'priority')) {
    db.prepare('ALTER TABLE api_keys ADD COLUMN priority INTEGER NOT NULL DEFAULT 0').run();
  }
}

export function down(db: Db): void {
  if (hasColumn(db, 'api_keys', 'priority')) {
    db.prepare('ALTER TABLE api_keys DROP COLUMN priority').run();
  }
}
