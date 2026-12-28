// Migration: ordered priority tiers inside a profile chain (#2557).
//
// Adds explicit, ordered tiers to profile chains. Tiers outer-sort the chain;
// the active strategy still ranks models inside each tier. When no tiers are
// configured behaviour is unchanged.

import type { Db } from '../types.js';

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some(c => c.name === column);
}

export function up(db: Db): void {
  // Tier definitions scoped to one profile chain.
  db.exec(`
    CREATE TABLE IF NOT EXISTS routing_tiers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      name TEXT NOT NULL DEFAULT '',
      rank INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (profile_id, rank)
    );
    CREATE INDEX IF NOT EXISTS idx_routing_tiers_profile ON routing_tiers(profile_id, rank);
  `);

  if (!hasColumn(db, 'profile_models', 'tier_id')) {
    db.exec(`
      ALTER TABLE profile_models ADD COLUMN tier_id INTEGER REFERENCES routing_tiers(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_profile_models_tier ON profile_models(tier_id);
    `);
  }
}

export function down(db: Db): void {
  db.exec(`
    DROP INDEX IF EXISTS idx_profile_models_tier;
    DROP INDEX IF EXISTS idx_routing_tiers_profile;
    DROP TABLE IF EXISTS routing_tiers;
  `);
  try { db.exec('ALTER TABLE profile_models DROP COLUMN tier_id'); } catch { /* noop */ }
}
