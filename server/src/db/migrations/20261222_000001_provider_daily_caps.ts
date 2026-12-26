import type { Db } from '../types.js';

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some(col => col.name === column);
}

/**
 * Configurable provider-wide daily caps (#2307): optional request/token caps
 * per api_keys row, enforced as the shared daily budget for that provider
 * account (all models on the key). 0 means "no per-key override" so existing
 * env/default platform caps keep applying unchanged.
 */
export function up(db: Db): void {
  if (!hasColumn(db, 'api_keys', 'daily_request_cap')) {
    db.prepare('ALTER TABLE api_keys ADD COLUMN daily_request_cap INTEGER NOT NULL DEFAULT 0').run();
  }
  if (!hasColumn(db, 'api_keys', 'daily_token_cap')) {
    db.prepare('ALTER TABLE api_keys ADD COLUMN daily_token_cap INTEGER NOT NULL DEFAULT 0').run();
  }
}

export function down(db: Db): void {
  for (const column of ['daily_request_cap', 'daily_token_cap']) {
    if (hasColumn(db, 'api_keys', column)) {
      try {
        db.prepare(`ALTER TABLE api_keys DROP COLUMN ${column}`).run();
      } catch {
        // best-effort
      }
    }
  }
}
