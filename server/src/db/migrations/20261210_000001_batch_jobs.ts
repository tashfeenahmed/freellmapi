// Migration: OpenAI Batch API job + item tables
// Created: 2026-12-10
//
// DOWN: reversible (DROP TABLE)
//
// POST /v1/batches accepts a JSONL file of chat requests and answers with a
// job id, exactly like OpenAI's Batch API. The point on a free-tier stack is
// scheduling: a 200-request batch can be drained overnight, one request at a
// time inside the provider rate limits, instead of firing 200 concurrent calls
// that all 429. Batches therefore outlive the HTTP request that created them,
// so the job and its items are persisted here rather than held in memory: a
// restart resumes the queue (rows left in 'in_progress' are re-queued) instead
// of losing submitted work the caller already paid to upload.
//
// The output file is materialized in batch_items.response_json, one JSON line
// per item, so GET /v1/batches/:id/output is a plain SELECT.

import type { Db } from '../types.js';

export function up(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS batch_jobs (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      total_items INTEGER NOT NULL DEFAULT 0,
      completed_items INTEGER NOT NULL DEFAULT 0,
      failed_items INTEGER NOT NULL DEFAULT 0,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      errors_json TEXT,
      created_at_ms INTEGER NOT NULL,
      in_progress_at_ms INTEGER,
      completed_at_ms INTEGER
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS batch_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id TEXT NOT NULL,
      line_no INTEGER NOT NULL,
      custom_id TEXT NOT NULL,
      status TEXT NOT NULL,
      request_json TEXT NOT NULL,
      response_json TEXT,
      error_json TEXT,
      updated_at_ms INTEGER NOT NULL
    );
  `);
  // One row per (batch, custom_id) so a duplicate custom_id in the uploaded
  // file is rejected at insert time instead of silently producing two answers
  // the caller cannot tell apart.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS batch_items_custom_id ON batch_items (batch_id, custom_id);');
  db.exec('CREATE INDEX IF NOT EXISTS batch_items_batch ON batch_items (batch_id, line_no);');
}

export function down(db: Db): void {
  db.exec('DROP INDEX IF EXISTS batch_items_custom_id;');
  db.exec('DROP INDEX IF EXISTS batch_items_batch;');
  db.exec('DROP TABLE IF EXISTS batch_items;');
  db.exec('DROP TABLE IF EXISTS batch_jobs;');
}
