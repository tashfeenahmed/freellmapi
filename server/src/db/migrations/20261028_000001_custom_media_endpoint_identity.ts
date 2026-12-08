// Migration: media_models endpoint identity (custom endpoints scoped by base_url)
// PostgreSQL port of the upstream migration — deliberately NOT a table rebuild.
// Upstream (SQLite) recreates media_models to change its UNIQUE key; in
// PostgreSQL the equivalent, data-preserving sequence is: add the column,
// backfill it from the bound custom key's base_url, verify no duplicates would
// result (fail visibly instead of corrupting identity), swap the unique
// constraint, then add + backfill requests.media_model_db_id. Every step is
// guarded so a partially-applied state recovers by re-running. The whole
// migration runs in one transaction (runner), so a precondition failure rolls
// back cleanly — nothing is dropped before the checks pass.

import type { Db } from '../types.js';

const OLD_CONSTRAINT = 'media_models_platform_model_id_key';
const NEW_CONSTRAINT = 'media_models_platform_model_id_endpoint_scope_key';

async function hasColumn(db: Db, table: string, column: string): Promise<boolean> {
  const columns = await db.all('SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema AND table_name = ?', [table]) as { name: string }[];
  return columns.some(col => col.name === column);
}

async function hasConstraint(db: Db, name: string): Promise<boolean> {
  const row = await db.get<{ n: number }>(
    'SELECT count(*)::int AS n FROM information_schema.table_constraints WHERE table_schema = current_schema AND constraint_name = ?',
    [name],
  );
  return (row?.n ?? 0) > 0;
}

export async function up(db: Db): Promise<void> {
  if (!await hasColumn(db, 'media_models', 'endpoint_scope')) {
    await db.run("ALTER TABLE media_models ADD COLUMN endpoint_scope TEXT NOT NULL DEFAULT ''");
    // Custom rows are scoped by their endpoint; every other platform keeps ''.
    await db.run(`
      UPDATE media_models
         SET endpoint_scope = COALESCE((
           SELECT rtrim(btrim(base_url), '/') FROM api_keys
            WHERE id = media_models.key_id AND platform = 'custom'), '')
       WHERE platform = 'custom'`);
  }

  if (!await hasConstraint(db, NEW_CONSTRAINT)) {
    // Precondition: the new identity must not collide. Fail visibly (the
    // runner's transaction rolls back) rather than merging distinct rows.
    const dup = await db.get<{ n: number }>(`
      SELECT count(*)::int AS n FROM (
        SELECT 1 FROM media_models
         GROUP BY platform, model_id, endpoint_scope
        HAVING count(*) > 1
      ) d`);
    if ((dup?.n ?? 0) > 0) {
      throw new Error(
        'media_models contains duplicate (platform, model_id, endpoint_scope) rows; ' +
        'resolve them manually before applying custom media endpoint identity',
      );
    }
    await db.run(`ALTER TABLE media_models DROP CONSTRAINT IF EXISTS ${OLD_CONSTRAINT}`);
    await db.run(`ALTER TABLE media_models ADD CONSTRAINT ${NEW_CONSTRAINT} UNIQUE (platform, model_id, endpoint_scope)`);
  }
  await db.exec('CREATE INDEX IF NOT EXISTS idx_media_models_key_id ON media_models(key_id)');

  // Keep media identity separate from requests.model_db_id, which names chat models.
  if (!await hasColumn(db, 'requests', 'media_model_db_id')) {
    await db.run('ALTER TABLE requests ADD COLUMN media_model_db_id BIGINT');
  }
  await db.exec('CREATE INDEX IF NOT EXISTS idx_requests_media_model_db_id ON requests(media_model_db_id)');
  await db.run(`
    UPDATE requests SET media_model_db_id = (
      SELECT mm.id FROM media_models mm
       WHERE mm.platform = requests.platform AND mm.model_id = requests.model_id
         AND mm.modality = requests.request_type
         AND (mm.platform <> 'custom' OR mm.endpoint_scope = COALESCE((
           SELECT rtrim(btrim(k.base_url), '/') FROM api_keys k
            WHERE k.id = requests.key_id AND k.platform = 'custom'
         ), ''))
    ) WHERE request_type IN ('image', 'video', 'audio', 'transcription')`);
}

export async function down(db: Db): Promise<void> {
  const duplicate = await db.get<{ n: number }>(`
    SELECT count(*)::int AS n FROM (
      SELECT 1 FROM media_models GROUP BY platform, model_id HAVING count(*) > 1
    ) d`);
  if ((duplicate?.n ?? 0) > 0) {
    throw new Error('Cannot revert media endpoint identity while duplicate model IDs exist');
  }
  await db.exec('DROP INDEX IF EXISTS idx_requests_media_model_db_id');
  if (await hasColumn(db, 'requests', 'media_model_db_id')) {
    await db.run('ALTER TABLE requests DROP COLUMN media_model_db_id');
  }
  if (await hasConstraint(db, NEW_CONSTRAINT)) {
    await db.run(`ALTER TABLE media_models DROP CONSTRAINT ${NEW_CONSTRAINT}`);
    await db.run(`ALTER TABLE media_models ADD CONSTRAINT ${OLD_CONSTRAINT} UNIQUE (platform, model_id)`);
  }
  if (await hasColumn(db, 'media_models', 'endpoint_scope')) {
    await db.run('ALTER TABLE media_models DROP COLUMN endpoint_scope');
  }
}
