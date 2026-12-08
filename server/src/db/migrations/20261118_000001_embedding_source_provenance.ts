// Migration: embedding_models.source provenance (catalog vs user) for the sync delete guard
// PostgreSQL port of the upstream migration. DEFAULT 'catalog' mirrors
// models.source; every user-facing write path is responsible for setting
// 'user' explicitly (application port). Backfill mirrors upstream: strongest
// signal first, then the applied-catalog snapshot from settings.

import type { Db } from '../types.js';

async function hasColumn(db: Db, table: string, column: string): Promise<boolean> {
  const columns = await db.all('SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema AND table_name = ?', [table]) as { name: string }[];
  return columns.some(candidate => candidate.name === column);
}

export async function up(db: Db): Promise<void> {
  if (!await hasColumn(db, 'embedding_models', 'source')) {
    await db.run("ALTER TABLE embedding_models ADD COLUMN source TEXT NOT NULL DEFAULT 'catalog'");
  }

  await db.run(`
    UPDATE embedding_models
       SET source = 'user'
     WHERE platform = 'custom'
        OR key_id IS NOT NULL`);

  try {
    const setting = await db.get<{ value: string }>(
      "SELECT value FROM settings WHERE key = 'catalog_applied_json'",
    );
    if (!setting) return;
    const parsed = JSON.parse(setting.value) as { embeddings?: unknown };
    if (!parsed || !Array.isArray(parsed.embeddings) || parsed.embeddings.length === 0) return;
    const inCatalog = new Set<string>();
    for (const e of parsed.embeddings as { platform?: unknown; modelId?: unknown }[]) {
      if (typeof e?.platform === 'string' && typeof e?.modelId === 'string') {
        inCatalog.add(`${e.platform}:${e.modelId}`);
      }
    }
    if (inCatalog.size === 0) return;
    const rows = await db.all<{ id: number; platform: string; model_id: string }>(
      "SELECT id, platform, model_id FROM embedding_models WHERE source = 'catalog'",
    );
    for (const row of rows) {
      if (!inCatalog.has(`${row.platform}:${row.model_id}`)) {
        await db.run("UPDATE embedding_models SET source = 'user' WHERE id = ?", [row.id]);
      }
    }
  } catch {
    // A corrupt cached catalog must not block the migration; rows keep the
    // heuristic-based backfill above.
  }
}

export async function down(db: Db): Promise<void> {
  if (await hasColumn(db, 'embedding_models', 'source')) {
    await db.run('ALTER TABLE embedding_models DROP COLUMN source');
  }
}
