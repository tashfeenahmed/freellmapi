// Priority routing tiers inside a profile chain (#2557).
//
// Tiers are an optional outer sort layer above the existing routing strategy.
// When a profile has no tiers, routing behaves exactly as before. When tiers
// exist, the chain is ordered by tier rank first, then by the active strategy
// within each tier.

import type { Db } from '../db/types.js';

export interface RoutingTier {
  id: number;
  profileId: number;
  name: string;
  rank: number;
  modelDbIds: number[];
}

/** Load all tiers for a profile, ordered by rank, with their model memberships. */
export function getProfileTiers(db: Db, profileId: number): RoutingTier[] {
  const rows = db.prepare(`
    SELECT id, profile_id, name, rank
    FROM routing_tiers
    WHERE profile_id = ?
    ORDER BY rank ASC, id ASC
  `).all(profileId) as Array<{
    id: number;
    profile_id: number;
    name: string;
    rank: number;
  }>;
  const members = db.prepare(`
    SELECT tier_id, model_db_id
    FROM profile_models
    WHERE profile_id = ? AND tier_id IS NOT NULL
    ORDER BY priority ASC, model_db_id ASC
  `).all(profileId) as Array<{ tier_id: number; model_db_id: number }>;
  const byTier = new Map<number, number[]>();
  for (const m of members) {
    const list = byTier.get(m.tier_id) ?? [];
    list.push(m.model_db_id);
    byTier.set(m.tier_id, list);
  }
  return rows.map(r => ({
    id: r.id,
    profileId: r.profile_id,
    name: r.name,
    rank: r.rank,
    modelDbIds: byTier.get(r.id) ?? [],
  }));
}

/** Load tier membership for every model in a profile. */
export function getProfileTierMembership(db: Db, profileId: number): Map<number, number | null> {
  const rows = db.prepare(`
    SELECT model_db_id, tier_id
    FROM profile_models
    WHERE profile_id = ?
  `).all(profileId) as Array<{ model_db_id: number; tier_id: number | null }>;
  return new Map(rows.map(r => [r.model_db_id, r.tier_id]));
}

/** Replace a profile's tiers and reassign model memberships.
 *
 * The PUT body carries the full tier list (definitions + per-tier model ids).
 * Any existing tiers not in the list are deleted; model rows lose their
 * tier_id when their tier disappears. The catch-all (untiered) tier is implicit
 * and never persisted. */
export function saveProfileTiers(
  db: Db,
  profileId: number,
  tiers: Array<{
    name: string;
    rank: number;
    modelDbIds?: number[];
  }>,
): RoutingTier[] {
  const deleteTiers = db.prepare('DELETE FROM routing_tiers WHERE profile_id = ?');
  const insertTier = db.prepare(`
    INSERT INTO routing_tiers (profile_id, name, rank)
    VALUES (?, ?, ?)
  `);
  const clearMembership = db.prepare('UPDATE profile_models SET tier_id = NULL WHERE profile_id = ?');
  const assignMembership = db.prepare('UPDATE profile_models SET tier_id = ? WHERE profile_id = ? AND model_db_id = ?');

  db.transaction(() => {
    // Wipe and rewrite. Profiles are small enough that a full replace is
    // simple and keeps the API idempotent.
    deleteTiers.run(profileId);
    clearMembership.run(profileId);

    const sorted = [...tiers].sort((a, b) => a.rank - b.rank || 0);
    for (const t of sorted) {
      const result = insertTier.run(profileId, t.name, t.rank);
      const tierId = Number(result.lastInsertRowid);
      for (const modelDbId of (t.modelDbIds ?? [])) {
        assignMembership.run(tierId, profileId, modelDbId);
      }
    }
  })();

  return getProfileTiers(db, profileId);
}

/** Copy a chain's tiers onto another chain that already holds the same models. */
export function copyProfileTiers(db: Db, fromProfileId: number, toProfileId: number): void {
  const tiers = getProfileTiers(db, fromProfileId);
  if (tiers.length > 0) saveProfileTiers(db, toProfileId, tiers);
}
