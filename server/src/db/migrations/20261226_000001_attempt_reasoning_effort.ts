import type { Db } from '../types.js';

const REASONING_COLUMNS = [
  'requested_reasoning_effort',
  'forwarded_reasoning_effort',
  'reasoning_adjustment',
  'reasoning_send_scope',
] as const;

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some(col => col.name === column);
}

/**
 * Expose requested and forwarded reasoning effort on request_attempts (#2657).
 * All columns are nullable so historical rows and uninstrumented native
 * adapters remain unobserved (NULL) rather than conflated with omitted.
 */
export function up(db: Db): void {
  for (const column of REASONING_COLUMNS) {
    if (!hasColumn(db, 'request_attempts', column)) {
      db.prepare(`ALTER TABLE request_attempts ADD COLUMN ${column} TEXT`).run();
    }
  }
}

export function down(db: Db): void {
  for (const column of REASONING_COLUMNS) {
    if (hasColumn(db, 'request_attempts', column)) {
      try {
        db.prepare(`ALTER TABLE request_attempts DROP COLUMN ${column}`).run();
      } catch {
        // best-effort
      }
    }
  }
}
