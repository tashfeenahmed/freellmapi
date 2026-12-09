// Migration: per-model network route (#1947)
// Created: 2026-12-09
//
// DOWN: reversible (DROP TABLE)
//
// One row per model that has its own route. No row = inherit (the key's proxy,
// then the platform switch, then the global proxy). `mode = 'proxy'` with no
// URL means "the global proxy address". The URL can carry credentials, so it
// is stored like a key's proxy URL: AES-256-GCM ciphertext + iv + auth tag.
//
// Keyed by model row and deleted with it (ON DELETE CASCADE; foreign keys are
// on for every connection, see db/index.ts).

import type { Db } from '../types.js';

export function up(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_egress (
      model_db_id INTEGER PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE,
      mode TEXT NOT NULL CHECK (mode IN ('direct', 'proxy')),
      proxy_encrypted TEXT,
      proxy_iv TEXT,
      proxy_auth_tag TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

export function down(db: Db): void {
  db.exec('DROP TABLE IF EXISTS model_egress;');
}
