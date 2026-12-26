import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import { encrypt } from '../../lib/crypto.js';
import { resolveRoutingChain, routeRequest, setExploreEnabled, setRoutingStrategy } from '../../services/router.js';

// Ordered priority tiers inside a profile chain (#2557): tiers are a strict
// outer sort over the existing routing strategy.

let app: Express;
let dashToken = '';

async function request(method: string, path: string, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

function addKey(platform = 'groq'): number {
  const db = getDb();
  const enc = encrypt('test-key-for-tiers');
  const inserted = db.prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, ?, ?, ?, ?, 'healthy', 1)
  `).run(platform, platform + ' tier key', enc.encrypted, enc.iv, enc.authTag);
  return Number(inserted.lastInsertRowid);
}

/** Lower intelligence_rank = smarter. */
function addModel(modelId: string, intelligenceRank: number, budget = '~1M'): number {
  const db = getDb();
  const inserted = db.prepare(`
    INSERT INTO models (
      platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
      rpm_limit, rpd_limit, tpm_limit, tpd_limit, monthly_token_budget,
      context_window, enabled, supports_vision, supports_tools
    )
    VALUES ('groq', ?, ?, ?, ?, 'Large', NULL, NULL, NULL, NULL, ?, 128000, 1, 0, 1)
  `).run(modelId, modelId, intelligenceRank, intelligenceRank, budget);
  return Number(inserted.lastInsertRowid);
}

function addProfile(name: string): number {
  const row = getDb().prepare(
    "INSERT INTO profiles (name, type, sort_order) VALUES (?, 'custom', 1) RETURNING id",
  ).get(name) as { id: number };
  return row.id;
}

function addToChain(profileId: number, modelDbId: number, priority: number): void {
  getDb().prepare(
    'INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, ?, 1)',
  ).run(profileId, modelDbId, priority);
}

function routeWith(profileName: string, preferredModelDbId?: number) {
  return routeRequest(1000, undefined, preferredModelDbId, false, false, undefined,
    resolveRoutingChain('auto:' + profileName).chain);
}

describe('routing tiers (#2557)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
    setRoutingStrategy('smartest');
    addKey();
  });

  it('does not change routing when no tiers exist', () => {
    const profile = addProfile('plain');
    const dull = addModel('plain-dull', 900);
    const bright = addModel('plain-bright', 1);
    addToChain(profile, dull, 1);
    addToChain(profile, bright, 2);

    const route = routeWith('plain');
    expect(route.modelDbId).toBe(bright);
    expect(resolveRoutingChain('auto:plain').chain.every(e => e.tier_rank == null)).toBe(true);
  });

  it('orders chains strictly by tier rank before the active strategy', async () => {
    const profile = addProfile('tiered');
    const dull = addModel('tier-dull', 900);
    const bright = addModel('tier-bright', 1);
    addToChain(profile, dull, 1);
    addToChain(profile, bright, 2);

    const put = await request('PUT', `/api/profiles/${profile}/routing-tiers`, [
      { name: 'Paid', rank: 1, modelDbIds: [dull] },
      { name: 'Free', rank: 2, modelDbIds: [bright] },
    ]);
    expect(put.status).toBe(200);

    const route = routeWith('tiered');
    expect(route.modelDbId).toBe(dull);

    // Under the global Smartest preset, tier 1 still wins over the smarter tier-2 model.
    expect(resolveRoutingChain('auto:tiered').chain.find(e => e.model_db_id === dull)?.tier_rank).toBe(1);
  });

  it('keeps sticky preference inside its own tier instead of jumping ahead of a higher tier', async () => {
    const profile = addProfile('sticky');
    const dull = addModel('sticky-dull', 900);
    const bright = addModel('sticky-bright', 1);
    addToChain(profile, dull, 1);
    addToChain(profile, bright, 2);
    await request('PUT', `/api/profiles/${profile}/routing-tiers`, [
      { name: 'Paid', rank: 1, modelDbIds: [dull] },
      { name: 'Free', rank: 2, modelDbIds: [bright] },
    ]);

    const route = routeWith('sticky', bright);
    expect(route.modelDbId).toBe(dull);
  });

  describe('with a tier per model', () => {
    let profile: number, dull: number, bright: number;
    beforeEach(async () => {
      profile = addProfile('two');
      dull = addModel('two-dull', 900);
      bright = addModel('two-bright', 1);
      addToChain(profile, dull, 1);
      addToChain(profile, bright, 2);
      await request('PUT', `/api/profiles/${profile}/routing-tiers`, [
        { name: 'Paid', rank: 1, modelDbIds: [dull] },
        { name: 'Free', rank: 2, modelDbIds: [bright] },
      ]);
    });
    const members = async (id: number) => (await request('GET', `/api/profiles/${id}/routing-tiers`))
      .body.map((t: { name: string; modelDbIds: number[] }) => [t.name, t.modelDbIds]);

    it('keeps the tiers when the chain is reordered', async () => {
      const put = await request('PUT', `/api/profiles/${profile}/reorder`, [
        { modelDbId: bright, priority: 1, enabled: true },
        { modelDbId: dull, priority: 2, enabled: true },
      ]);
      expect(put.status).toBe(200);
      expect(await members(profile)).toEqual([['Paid', [dull]], ['Free', [bright]]]);
    });

    it('copies the tiers with the chain, and leaves the source alone', async () => {
      const copy = await request('POST', '/api/profiles', { name: 'copy', sourceProfileId: profile });
      expect(copy.status).toBe(201);
      const expected = [['Paid', [dull]], ['Free', [bright]]];
      expect(await members(copy.body.id)).toEqual(expected);
      expect(await members(profile)).toEqual(expected);
    });

    it('removes the tiers when the chain is reset', async () => {
      expect((await request('POST', `/api/profiles/${profile}/reset`)).status).toBe(200);
      expect(await members(profile)).toEqual([]);
    });

    it('does not let exploration jump ahead of a higher tier', () => {
      setExploreEnabled(true);
      const random = vi.spyOn(Math, 'random').mockReturnValue(0);
      try {
        expect(routeWith('two').modelDbId).toBe(dull);
      } finally {
        random.mockRestore();
      }
    });

    it('tries a tight context fit in tier 1 before tier 2', () => {
      getDb().prepare('UPDATE models SET context_window = 1100 WHERE id = ?').run(dull);
      expect(routeWith('two').modelDbId).toBe(dull);
    });

    it('explores and keeps the session model first in the last tier too', () => {
      const other = addModel('two-other', 500);
      addToChain(profile, other, 3); // Untiered: alone in the last tier.
      const ruledOut = new Set([dull, bright]);
      const chain = resolveRoutingChain('auto:two').chain;
      expect(routeRequest(1000, undefined, other, false, false, undefined, chain).modelDbId).toBe(dull);
      expect(routeRequest(1000, undefined, other, false, false, new Set([dull]), chain).modelDbId).toBe(bright);
      expect(routeRequest(1000, undefined, other, false, false, ruledOut, chain).modelDbId).toBe(other);
    });

    it('puts a model the client named, outside the chain, ahead of every tier', () => {
      const named = addModel('two-named', 950);
      expect(routeWith('two', named).modelDbId).toBe(named);
    });
  });

  it('stores, lists and validates tiers through the profiles API', async () => {
    const profile = addProfile('api');
    const model = addModel('api-model', 10);
    const other = addModel('api-other', 20);
    addToChain(profile, model, 1);
    addToChain(profile, other, 2);

    const put = await request('PUT', `/api/profiles/${profile}/routing-tiers`, [
      { name: 'Tier 1', rank: 1, modelDbIds: [model] },
      { name: 'Tier 2', rank: 2, modelDbIds: [other] },
    ]);
    expect(put.status).toBe(200);
    expect(put.body).toEqual([
      expect.objectContaining({ profileId: profile, name: 'Tier 1', rank: 1, modelDbIds: [model] }),
      expect.objectContaining({ profileId: profile, name: 'Tier 2', rank: 2, modelDbIds: [other] }),
    ]);

    const listed = await request('GET', `/api/profiles/${profile}/routing-tiers`);
    expect(listed.status).toBe(200);
    expect(listed.body).toHaveLength(2);
    expect(listed.body[0].modelDbIds).toEqual([model]);
    expect((getDb().prepare('SELECT tier_id FROM profile_models WHERE profile_id = ? AND model_db_id = ?')
      .get(profile, model) as { tier_id: number | null }).tier_id).toBe(put.body[0].id);

    const dupes = await request('PUT', `/api/profiles/${profile}/routing-tiers`, [
      { name: 'A', rank: 1 }, { name: 'B', rank: 1 },
    ]);
    expect(dupes.status).toBe(400);

    const droppedFields = await request('PUT', `/api/profiles/${profile}/routing-tiers`, [
      { name: 'A', rank: 1, strategy: 'smartest', quotaPolicy: 'drain', modelDbIds: [] },
    ]);
    expect(droppedFields.status).toBe(400);

    const duplicateModel = await request('PUT', `/api/profiles/${profile}/routing-tiers`, [
      { name: 'A', rank: 1, modelDbIds: [model] },
      { name: 'B', rank: 2, modelDbIds: [model] },
    ]);
    expect(duplicateModel.status).toBe(400);

    const unknownModel = await request('PUT', `/api/profiles/${profile}/routing-tiers`, [
      { name: 'A', rank: 1, modelDbIds: [999999] },
    ]);
    expect(unknownModel.status).toBe(400);

    const emptyName = await request('PUT', `/api/profiles/${profile}/routing-tiers`, [
      { name: '  ', rank: 1, modelDbIds: [] },
    ]);
    expect(emptyName.status).toBe(400);
  });
});
