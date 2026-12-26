// Migration: per-model wire format for custom decision endpoints (#2148)
// Created: 2026-11-30
//
// DOWN: reversible (DROP COLUMN)
//
// A custom decision endpoint (#1777) could only be called as
// POST {base_url}/decide with { model, prompt, choices, context }. Most
// self-hosted decision servers (llama.cpp, Ollama, LM Studio, LiteLLM) serve
// the System One shape at POST {base_url}/systemone instead, the same shape
// FreeLLMAPI itself serves on /v1/systemone.
//
// This column stores the operator's choice per custom decision row:
//   NULL / 'decide' - POST {base_url}/decide, the behaviour every existing
//                     row had, so rows from before this column keep working
//                     with no backfill.
//   'systemone'     - POST {base_url}/systemone with { model, state, questions }.
// Catalog rows never set it: their adapters fix their own wire shape.
//
// Guarded like every other column add: catalog-sync re-runs migrations over a
// live schema, so ALTERs must be idempotent.

import type { Db } from '../types.js';

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some(col => col.name === column);
}

export function up(db: Db): void {
  if (!hasColumn(db, 'media_models', 'decision_format')) {
    db.prepare('ALTER TABLE media_models ADD COLUMN decision_format TEXT').run();
  }
}

export function down(db: Db): void {
  if (hasColumn(db, 'media_models', 'decision_format')) {
    db.prepare('ALTER TABLE media_models DROP COLUMN decision_format').run();
  }
}
