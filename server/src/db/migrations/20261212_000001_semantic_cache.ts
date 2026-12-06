// Migration: persisted prompts for the semantic response cache
// Created: 2026-12-12
//
// DOWN: reversible (DROP TABLE)
//
// The semantic layer (RESPONSE_CACHE_SEMANTIC) kept its 500-entry ring in
// process memory only, so every restart started with an empty cache and a
// dashboard hit counter that had to earn its numbers again. Persisting the
// prompts fixes that without persisting embeddings: the vectors are hashed
// n-grams computed locally, so the text is enough to rebuild them at boot
// (services/semantic-cache.ts → resumeSemanticCache) and the schema stays one
// small table with no binary payloads.
//
// This table is a cache, not a record: rows are disposable, they carry no
// request ids, and DELETE /api/cache empties it together with the exact-match
// layer. Entries are capped at the same SEMANTIC_MAX_ENTRIES the in-memory ring
// uses, trimmed on insert so the table can never outgrow what can be hydrated.

import type { Db } from '../types.js';

export function up(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS semantic_cache_entries (
      cache_key TEXT PRIMARY KEY,
      prompt TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_semantic_cache_created
      ON semantic_cache_entries(created_at);
  `);
}

export function down(db: Db): void {
  db.exec('DROP TABLE IF EXISTS semantic_cache_entries');
}
