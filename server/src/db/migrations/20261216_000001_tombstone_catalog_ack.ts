// Migration: an upstream retirement survives catalog syncs until the catalog
// itself has stopped listing the model as live
// Created: 2026-12-16
//
// DOWN: reversible (drops the column; retirements then fall back to the old
// rule, where any newer catalog that lists the model enabled lifts them)
//
// A provider 410 / end-of-life answer (#634) retires a catalog model on this
// install. The old rule lifted that retirement as soon as a newer catalog still
// listed the model enabled. When the catalog itself was behind the provider
// (NVIDIA rows past their end of life, December 2026), every publish switched
// the dead models back on, and each install had to find them dead again.
//
// `catalog_ack` records that a catalog applied after the retirement listed the
// model disabled, or did not list it at all. Only after that can a later
// catalog that lists it enabled again lift the retirement: the catalog has then
// changed its mind after it agreed the model was gone. Existing retirements
// start at 0, so they stay in force.

import type { Db } from '../types.js';

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some((candidate) => candidate.name === column);
}

export function up(db: Db): void {
  if (!hasColumn(db, 'catalog_model_tombstones', 'catalog_ack')) {
    db.prepare('ALTER TABLE catalog_model_tombstones ADD COLUMN catalog_ack INTEGER NOT NULL DEFAULT 0').run();
  }
}

export function down(db: Db): void {
  if (hasColumn(db, 'catalog_model_tombstones', 'catalog_ack')) {
    db.prepare('ALTER TABLE catalog_model_tombstones DROP COLUMN catalog_ack').run();
  }
}
