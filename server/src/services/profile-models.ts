import type { Db } from '../db/types.js';

export function getActiveProfileId(db: Db): number | null {
  const setting = db.prepare("SELECT value FROM settings WHERE key = 'active_profile_id'").get() as { value: string } | undefined;
  if (!setting) return null;
  const profileId = parseInt(setting.value, 10);
  if (!Number.isInteger(profileId)) return null;
  const profile = db.prepare('SELECT id FROM profiles WHERE id = ?').get(profileId) as { id: number } | undefined;
  return profile ? profileId : null;
}

// Keyword rules (#1868). Words are plain, case-insensitive substrings of the
// model id: no regex, so a rule cannot fail to parse or match everything by
// accident.
export const MAX_KEYWORDS = 20;
export const MAX_KEYWORD_LENGTH = 40;

export function parseKeywords(value: string | null | undefined): string[] {
  const words = (value ?? '')
    .split(',')
    .map(word => word.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(words)];
}

/** The stored form: normalized words joined by ", ", or NULL for no rule. */
export function normalizeKeywords(value: string | null | undefined): string | null {
  const words = parseKeywords(value);
  return words.length > 0 ? words.join(', ') : null;
}

export function matchesKeywords(modelId: string, include: string[], exclude: string[]): boolean {
  const id = modelId.toLowerCase();
  return include.some(word => id.includes(word)) && !exclude.some(word => id.includes(word));
}

interface BackfillProfile {
  id: number;
  include: string[];
  exclude: string[];
}

// Chains the backfill writes to: those that still follow the whole catalog
// (#895), and those with a keyword rule (#1868). A chain created with
// `empty: true` and no rule holds exactly what was put in it, and a catalog
// sync must not quietly refill it. A chain with a rule gets only the models
// that match it, even when it also follows the catalog.
function backfillProfiles(db: Db): BackfillProfile[] {
  const rows = db.prepare(`
    SELECT id, auto_include_new_models, include_keywords, exclude_keywords
      FROM profiles
     WHERE auto_include_new_models = 1
        OR (include_keywords IS NOT NULL AND TRIM(include_keywords) != '')
     ORDER BY id ASC
  `).all() as { id: number; auto_include_new_models: number; include_keywords: string | null; exclude_keywords: string | null }[];
  return rows
    .map(row => ({ id: row.id, include: parseKeywords(row.include_keywords), exclude: parseKeywords(row.exclude_keywords), all: row.auto_include_new_models === 1 }))
    .filter(row => row.include.length > 0 || row.all)
    .map(({ id, include, exclude }) => ({ id, include, exclude }));
}

function accepts(profile: BackfillProfile, modelId: string): boolean {
  return profile.include.length === 0 || matchesKeywords(modelId, profile.include, profile.exclude);
}

export function ensureModelInProfiles(db: Db, modelDbId: number): void {
  const profiles = backfillProfiles(db);
  const fallback = db.prepare(`
    SELECT f.enabled, f.disabled_by_retirement, m.model_id
      FROM fallback_config f JOIN models m ON m.id = f.model_db_id
     WHERE f.model_db_id = ?
  `).get(modelDbId) as { enabled: number; disabled_by_retirement: number; model_id: string } | undefined;
  if (!fallback) return;

  const exists = db.prepare('SELECT 1 FROM profile_models WHERE profile_id = ? AND model_db_id = ?');
  const maxPriority = db.prepare('SELECT COALESCE(MAX(priority), 0) AS max_priority FROM profile_models WHERE profile_id = ?');
  const insert = db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled, disabled_by_retirement) VALUES (?, ?, ?, ?, ?)');

  for (const profile of profiles) {
    if (!accepts(profile, fallback.model_id)) continue;
    // A row that exists is the user's (or an earlier sync's) decision: a
    // model switched off by hand stays off.
    if (exists.get(profile.id, modelDbId)) continue;
    const max = maxPriority.get(profile.id) as { max_priority: number };
    insert.run(profile.id, modelDbId, max.max_priority + 1, fallback.enabled, fallback.disabled_by_retirement);
  }
}

export function ensureAllModelsInProfiles(db: Db): void {
  const profiles = backfillProfiles(db);
  if (profiles.length === 0) return;

  const missing = db.prepare(`
    SELECT m.id, m.model_id, f.enabled, f.disabled_by_retirement
      FROM fallback_config f
      JOIN models m ON m.id = f.model_db_id
      LEFT JOIN profile_models pm ON pm.profile_id = ? AND pm.model_db_id = m.id
     WHERE pm.id IS NULL
     ORDER BY f.priority, m.id
  `);
  const maxPriority = db.prepare('SELECT COALESCE(MAX(priority), 0) AS max_priority FROM profile_models WHERE profile_id = ?');
  const insert = db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled, disabled_by_retirement) VALUES (?, ?, ?, ?, ?)');

  // One transaction for the whole backfill (#1047): under WAL each bare
  // insert.run() is its own commit + fsync, and profiles × missing models of
  // those, run on the event loop, is how a catalog sync froze every request
  // on the box for minutes on slow storage.
  db.transaction(() => {
    for (const profile of profiles) {
      const rows = (missing.all(profile.id) as { id: number; model_id: string; enabled: number; disabled_by_retirement: number }[])
        .filter(row => accepts(profile, row.model_id));
      if (rows.length === 0) continue;
      const max = maxPriority.get(profile.id) as { max_priority: number };
      rows.forEach((row, index) => {
        insert.run(profile.id, row.id, max.max_priority + index + 1, row.enabled, row.disabled_by_retirement);
      });
    }
  })();
}

/**
 * Apply a chain's keyword rule to the catalog as it is now (#1868). Runs when
 * the user saves a rule, after a preview of exactly these models, so every
 * match is switched on in the chain: a missing row is appended, an existing
 * row that is off is switched on. A model a retirement switched off stays off.
 * Returns how many rows it added or switched on.
 */
export function applyKeywordRule(db: Db, profileId: number): number {
  const profile = db.prepare('SELECT include_keywords, exclude_keywords FROM profiles WHERE id = ?')
    .get(profileId) as { include_keywords: string | null; exclude_keywords: string | null } | undefined;
  if (!profile) return 0;
  const include = parseKeywords(profile.include_keywords);
  if (include.length === 0) return 0;
  const exclude = parseKeywords(profile.exclude_keywords);

  const catalog = db.prepare(`
    SELECT m.id, m.model_id, f.priority, f.disabled_by_retirement AS retired,
           pm.enabled AS chain_enabled
      FROM fallback_config f
      JOIN models m ON m.id = f.model_db_id
      LEFT JOIN profile_models pm ON pm.profile_id = ? AND pm.model_db_id = m.id
     WHERE m.enabled = 1
     ORDER BY f.priority, m.id
  `);
  const maxPriority = db.prepare('SELECT COALESCE(MAX(priority), 0) AS max_priority FROM profile_models WHERE profile_id = ?');
  const insert = db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled, disabled_by_retirement) VALUES (?, ?, ?, 1, 0)');
  const switchOn = db.prepare('UPDATE profile_models SET enabled = 1 WHERE profile_id = ? AND model_db_id = ?');

  let changed = 0;
  db.transaction(() => {
    const rows = (catalog.all(profileId) as { id: number; model_id: string; retired: number; chain_enabled: number | null }[])
      .filter(row => row.retired !== 1 && matchesKeywords(row.model_id, include, exclude));
    let next = (maxPriority.get(profileId) as { max_priority: number }).max_priority + 1;
    for (const row of rows) {
      if (row.chain_enabled === null) {
        insert.run(profileId, row.id, next++);
        changed++;
      } else if (row.chain_enabled === 0) {
        switchOn.run(profileId, row.id);
        changed++;
      }
    }
  })();
  return changed;
}
