import { describe, it, expect, beforeEach } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { resolveRoutingChain } from '../../services/router.js';
import { saveProfileTiers } from '../../services/routing-tiers.js';

// #2699: `auto:<suffix>` used to consult GLOBAL_SORT_ALIASES before looking up
// a named profile. A chain named `reliable` / `fast` (or any other sort alias)
// was therefore unreachable: the request ranked the whole catalog instead of
// walking that chain's models, priorities, and routing tiers. A matching
// profile must win; the sort alias is the fallback when no such profile exists.

function addModel(modelId: string, intelligenceRank: number): number {
  const db = getDb();
  const inserted = db.prepare(`
    INSERT INTO models (
      platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
      rpm_limit, rpd_limit, tpm_limit, tpd_limit, monthly_token_budget,
      context_window, enabled, supports_vision, supports_tools
    )
    VALUES ('groq', ?, ?, ?, ?, 'Large', NULL, NULL, NULL, NULL, '~1M', 128000, 1, 0, 1)
  `).run(modelId, modelId, intelligenceRank, intelligenceRank);
  const id = Number(inserted.lastInsertRowid);
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)')
    .run(id, intelligenceRank);
  return id;
}

function addProfile(name: string, routingStrategy: string | null = 'priority'): number {
  const row = getDb().prepare(
    "INSERT INTO profiles (name, type, sort_order, routing_strategy) VALUES (?, 'custom', 1, ?) RETURNING id",
  ).get(name, routingStrategy) as { id: number };
  return row.id;
}

function addToChain(profileId: number, modelDbId: number, priority: number): void {
  getDb().prepare(
    'INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, ?, 1)',
  ).run(profileId, modelDbId, priority);
}

describe('auto:<sort-alias> vs named profile precedence (#2699)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  it('resolves auto:reliable to a profile named reliable, including its models and tiers', () => {
    const dull = addModel('alias-reliable-dull', 900);
    const bright = addModel('alias-reliable-bright', 1);
    const profile = addProfile('reliable');
    addToChain(profile, dull, 1);
    addToChain(profile, bright, 2);
    saveProfileTiers(getDb(), profile, [
      { name: 'Paid', rank: 1, modelDbIds: [dull] },
      { name: 'Free', rank: 2, modelDbIds: [bright] },
    ]);

    const resolved = resolveRoutingChain('auto:reliable');

    expect(resolved.strategyOverride).toBeUndefined();
    expect(resolved.strategyKey).toBe('auto:reliable');
    expect(resolved.chain.map(e => e.model_db_id)).toEqual([dull, bright]);
    expect(resolved.chain.map(e => e.priority)).toEqual([1, 2]);
    expect(resolved.chain.every(e => e.profile_strategy === 'priority')).toBe(true);
    expect(resolved.chain.find(e => e.model_db_id === dull)?.tier_rank).toBe(1);
    expect(resolved.chain.find(e => e.model_db_id === bright)?.tier_rank).toBe(2);
  });

  it('resolves auto:fast to a profile named fast, including its models and tiers', () => {
    const first = addModel('alias-fast-first', 50);
    const second = addModel('alias-fast-second', 80);
    const profile = addProfile('fast');
    addToChain(profile, first, 3);
    addToChain(profile, second, 7);
    saveProfileTiers(getDb(), profile, [
      { name: 'Primary', rank: 1, modelDbIds: [first] },
    ]);

    const resolved = resolveRoutingChain('auto:fast');

    expect(resolved.strategyOverride).toBeUndefined();
    expect(resolved.strategyKey).toBe('auto:fast');
    expect(resolved.chain.map(e => e.model_db_id)).toEqual([first, second]);
    expect(resolved.chain.map(e => e.priority)).toEqual([3, 7]);
    expect(resolved.chain.find(e => e.model_db_id === first)?.tier_rank).toBe(1);
    expect(resolved.chain.find(e => e.model_db_id === second)?.tier_rank ?? null).toBeNull();
  });

  it('uses the global sort when no profile matches auto:reliable', () => {
    addModel('alias-global-reliable-extra', 42);

    const resolved = resolveRoutingChain('auto:reliable');

    expect(resolved.strategyOverride).toBe('reliable');
    expect(resolved.strategyKey).toBe('auto:reliable');
    expect(resolved.chain.length).toBeGreaterThan(2);
    expect(resolved.chain.every(e => (e.tier_rank ?? null) == null)).toBe(true);
    expect(resolved.chain.some(e => e.model_id === 'alias-global-reliable-extra')).toBe(true);
  });

  it('uses the global sort when no profile matches auto:fast', () => {
    addModel('alias-global-fast-extra', 42);

    const resolved = resolveRoutingChain('auto:fast');

    expect(resolved.strategyOverride).toBe('fastest');
    expect(resolved.strategyKey).toBe('auto:fast');
    expect(resolved.chain.length).toBeGreaterThan(2);
    expect(resolved.chain.every(e => (e.tier_rank ?? null) == null)).toBe(true);
    expect(resolved.chain.some(e => e.model_id === 'alias-global-fast-extra')).toBe(true);
  });

  it('refuses an empty profile named after a sort alias instead of falling through', () => {
    addProfile('reliable');
    addModel('alias-empty-reliable-catalog', 10);

    expect(() => resolveRoutingChain('auto:reliable')).toThrow(/no enabled models/i);
  });
});
