// Migration: media_models.source provenance (catalog vs user) for the sync delete guard
// PostgreSQL port of the upstream migration. DEFAULT 'catalog' mirrors
// models.source; backfill = upstream logic (heuristic, then per-modality
// applied-catalog snapshot).

import type { Db } from '../types.js';

async function hasColumn(db: Db, table: string, column: string): Promise<boolean> {
  const columns = await db.all('SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema AND table_name = ?', [table]) as { name: string }[];
  return columns.some(candidate => candidate.name === column);
}

type Listing = { platform?: unknown; modelId?: unknown; engineId?: unknown };

function listedKeys(entries: unknown, idField: 'modelId' | 'engineId'): Set<string> | null {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const keys = new Set<string>();
  for (const e of entries as Listing[]) {
    const id = e?.[idField];
    if (typeof e?.platform === 'string' && typeof id === 'string') keys.add(`${e.platform}:${id}`);
  }
  return keys.size > 0 ? keys : null;
}

export async function up(db: Db): Promise<void> {
  if (!await hasColumn(db, 'media_models', 'source')) {
    await db.run("ALTER TABLE media_models ADD COLUMN source TEXT NOT NULL DEFAULT 'catalog'");
  }

  await db.run(`
    UPDATE media_models
       SET source = 'user'
     WHERE platform = 'custom'
        OR key_id IS NOT NULL`);

  try {
    const setting = await db.get<{ value: string }>(
      "SELECT value FROM settings WHERE key = 'catalog_applied_json'",
    );
    if (!setting) return;
    const parsed = JSON.parse(setting.value) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return;

    const models = Array.isArray(parsed.models) ? parsed.models as Listing[] : [];
    const chatMedia = listedKeys(models, 'modelId');
    const snapshots: [string[], Set<string> | null][] = [
      [['image', 'audio'], chatMedia],
      [['video'], listedKeys(parsed.videoModels, 'modelId')],
      [['transcription'], listedKeys(parsed.transcriptionModels, 'modelId')],
      [['search'], listedKeys(parsed.searchEngines, 'engineId')],
      [['decision'], listedKeys(parsed.decisionModels, 'modelId')],
    ];
    for (const [modalities, listed] of snapshots) {
      if (!listed) continue;
      for (const modality of modalities) {
        const rows = await db.all<{ id: number; platform: string; model_id: string }>(
          "SELECT id, platform, model_id FROM media_models WHERE source = 'catalog' AND modality = ?",
          [modality],
        );
        for (const row of rows) {
          if (!listed.has(`${row.platform}:${row.model_id}`)) {
            await db.run("UPDATE media_models SET source = 'user' WHERE id = ?", [row.id]);
          }
        }
      }
    }
  } catch {
    // A corrupt cached catalog must not block the migration.
  }
}

export async function down(db: Db): Promise<void> {
  if (await hasColumn(db, 'media_models', 'source')) {
    await db.run('ALTER TABLE media_models DROP COLUMN source');
  }
}
