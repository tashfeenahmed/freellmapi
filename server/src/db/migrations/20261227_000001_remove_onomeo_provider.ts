// Migration: remove the Onomeo provider
// Created: 2026-12-27
//
// DOWN: reversible (the removed rows are kept in settings)
//
// On 27 Dec 2026 onomeo.com answered 404 "Application not found" on every
// path, the API included. The adapter is gone, so these rows can never serve
// again: remove the keys, models, embedding and media rows, model overrides,
// and the chain, profile and per-model route entries that point at the
// models. Request history keeps its 'onomeo' rows; that is a record, not
// config. Same shape as the Logfare, Auray and GitHub Models removals.

import type { Db } from '../types.js';

const PLATFORM = 'onomeo';
const SETTING_KEY = 'migration_onomeo_removed_rows';

type Row = Record<string, unknown>;

// Insert order for DOWN: parents before the rows that reference them.
const TABLES = ['api_keys', 'models', 'embedding_models', 'media_models', 'model_overrides', 'fallback_config', 'profile_models', 'model_egress'] as const;
const MODEL_CHILD_TABLES = ['fallback_config', 'profile_models', 'model_egress'] as const;
type Table = (typeof TABLES)[number];

function tableExists(db: Db, table: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

function selectRows(db: Db, table: Table): Row[] {
  if (!tableExists(db, table)) return [];
  if ((MODEL_CHILD_TABLES as readonly string[]).includes(table)) {
    return db.prepare(`
      SELECT * FROM ${table} WHERE model_db_id IN (SELECT id FROM models WHERE platform = ?)
    `).all(PLATFORM) as Row[];
  }
  return db.prepare(`SELECT * FROM ${table} WHERE platform = ?`).all(PLATFORM) as Row[];
}

// Encrypted key columns may be BLOBs; JSON keeps them as tagged base64.
function encode(row: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = Buffer.isBuffer(v) ? { $buffer: v.toString('base64') } : v;
  }
  return out;
}

function decode(row: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    const tagged = v as { $buffer?: string } | null;
    out[k] = tagged && typeof tagged === 'object' && typeof tagged.$buffer === 'string'
      ? Buffer.from(tagged.$buffer, 'base64')
      : v;
  }
  return out;
}

export function up(db: Db): void {
  const removed: Partial<Record<Table, Row[]>> = {};
  for (const table of TABLES) removed[table] = selectRows(db, table).map(encode);

  // Children first: chain, profile and route rows reference models(id).
  for (const table of MODEL_CHILD_TABLES) {
    if (!tableExists(db, table)) continue;
    db.prepare(`
      DELETE FROM ${table} WHERE model_db_id IN (SELECT id FROM models WHERE platform = ?)
    `).run(PLATFORM);
  }
  for (const table of ['models', 'embedding_models', 'media_models', 'model_overrides', 'api_keys'] as const) {
    if (!tableExists(db, table)) continue;
    db.prepare(`DELETE FROM ${table} WHERE platform = ?`).run(PLATFORM);
  }

  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(SETTING_KEY, JSON.stringify(removed));
}

export function down(db: Db): void {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(SETTING_KEY) as { value: string } | undefined;
  const removed: Partial<Record<Table, Row[]>> = row ? JSON.parse(row.value) : {};
  for (const table of TABLES) {
    for (const raw of removed[table] ?? []) {
      const r = decode(raw);
      const cols = Object.keys(r);
      db.prepare(`INSERT OR IGNORE INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
        .run(...cols.map(c => r[c]));
    }
  }
  db.prepare('DELETE FROM settings WHERE key = ?').run(SETTING_KEY);
}
