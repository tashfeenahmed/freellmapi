import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  routeRequest, refreshStatsCache, setRoutingStrategy, setCustomWeights, getCustomWeights,
  getRoutingScores,
} from '../../services/router.js';
import { costScore, COST_UNKNOWN_SCORE, BANDIT_PRESETS, combineScore } from '../../services/scoring.js';
import { resetModelWeightOverrides } from '../../services/model-weight-overrides.js';
import * as ratelimit from '../../services/ratelimit.js';
import { getDb, initDb } from '../../db/index.js';
import { addToActiveChain } from '../helpers/chain.js';

vi.mock('../../services/ratelimit.js', async () => {
  const actual = await vi.importActual('../../services/ratelimit.js');
  return {
    ...actual,
    canMakeRequest: vi.fn(() => true),
    canUseTokens: vi.fn(() => true),
    isOnCooldown: vi.fn(() => false),
  };
});

vi.mock('../../lib/crypto.js', async () => {
  const actual = await vi.importActual('../../lib/crypto.js');
  return { ...actual, decrypt: vi.fn(() => 'mocked-api-key') };
});

function addModel(opts: {
  platform: string; modelId: string; name: string;
  intelligenceRank: number; sizeLabel: string; budget: string; priority: number;
  paidInput?: number | null; paidOutput?: number | null;
}): number {
  const db = getDb();
  db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, monthly_token_budget, enabled, supports_vision, supports_tools, paid_input_per_m, paid_output_per_m)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, 1, ?, ?)
  `).run(
    opts.platform, opts.modelId, opts.name, opts.intelligenceRank, 1, opts.sizeLabel, opts.budget,
    opts.paidInput ?? null, opts.paidOutput ?? null,
  );
  const id = (db.prepare('SELECT id FROM models WHERE platform = ? AND model_id = ?')
    .get(opts.platform, opts.modelId) as { id: number }).id;
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(id, opts.priority);
  addToActiveChain(id, opts.priority);
  db.prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'k', 'enc', 'iv', 'tag', 'healthy', 1)
  `).run(opts.platform);
  return id;
}

function addHistory(platform: string, modelId: string, successes: number) {
  const db = getDb();
  const ins = db.prepare(`
    INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, latency_ms, error, ttfb_ms)
    VALUES (?, ?, 1, 'success', 0, 100, 1000, NULL, NULL)
  `);
  for (let i = 0; i < successes; i++) ins.run(platform, modelId);
}

const ORIGINAL_DEV_MODE = process.env.DEV_MODE;
const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

describe('cost-aware routing', () => {
  beforeEach(() => {
    process.env.DEV_MODE = 'true';
    process.env.NODE_ENV = 'test';
    initDb(':memory:');
    resetModelWeightOverrides();
    getDb().exec('DELETE FROM fallback_config; DELETE FROM api_keys; DELETE FROM models; DELETE FROM requests;');
    vi.clearAllMocks();
    (ratelimit.canMakeRequest as any).mockReturnValue(true);
    (ratelimit.canUseTokens as any).mockReturnValue(true);
    (ratelimit.isOnCooldown as any).mockReturnValue(false);
  });

  afterEach(() => {
    if (ORIGINAL_DEV_MODE === undefined) delete process.env.DEV_MODE; else process.env.DEV_MODE = ORIGINAL_DEV_MODE;
    if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  });

  it('costScore ranks cheaper models higher and treats an unknown price as neutral', () => {
    // 1 = cheapest. min 0.02, max 10.00 across the chain.
    expect(costScore(0.02, 0.02, 10)).toBe(1);
    expect(costScore(10, 0.02, 10)).toBe(0);
    expect(costScore(null, 0.02, 10)).toBe(COST_UNKNOWN_SCORE);
    expect(costScore(undefined, 0.02, 10)).toBe(COST_UNKNOWN_SCORE);
    // A single price point is the top of the axis for every priced model.
    expect(costScore(0.5, 0.5, 0.5)).toBe(1);
  });

  it('combineScore gives the cost axis weight only where the vector weights it', () => {
    const inputs = { reliability: 0.8, speed: 0.8, intelligence: 0.8, cost: 0, headroom: 1, rateLimit: 1 };
    // Balanced carries no cost weight: a maximally expensive model scores the
    // same as a free one.
    expect(combineScore(inputs, BANDIT_PRESETS.balanced))
      .toBe(combineScore({ ...inputs, cost: 1 }, BANDIT_PRESETS.balanced));
    // Cheapest does: the free model outscores the expensive one.
    expect(combineScore({ ...inputs, cost: 1 }, BANDIT_PRESETS.cheapest))
      .toBeGreaterThan(combineScore({ ...inputs, cost: 0 }, BANDIT_PRESETS.cheapest));
    // Missing cost input falls back to the neutral value.
    const { cost: _omit, ...withoutCost } = inputs;
    expect(combineScore(withoutCost, BANDIT_PRESETS.cheapest))
      .toBe(combineScore({ ...withoutCost, cost: COST_UNKNOWN_SCORE }, BANDIT_PRESETS.cheapest));
  });

  it('custom weight vectors round-trip the optional cost axis', () => {
    setCustomWeights({ reliability: 1, speed: 1, intelligence: 1, cost: 1 });
    const w = getCustomWeights();
    expect(w.cost).toBeCloseTo(0.25, 10);
    // Legacy vector without a cost key still loads, with cost = 0.
    setCustomWeights({ reliability: 1, speed: 1, intelligence: 2 });
    expect(getCustomWeights().cost).toBe(0);
  });

  it('cheapest strategy routes to the low-priced model and balanced ignores price', () => {
    addModel({ platform: 'google', modelId: 'pricey', name: 'Pricey', intelligenceRank: 3, sizeLabel: 'Large', budget: '~50M', priority: 1, paidInput: 5, paidOutput: 15 });
    addModel({ platform: 'groq', modelId: 'cheap', name: 'Cheap', intelligenceRank: 3, sizeLabel: 'Large', budget: '~50M', priority: 2, paidInput: 0.02, paidOutput: 0.04 });
    addHistory('google', 'pricey', 40);
    addHistory('groq', 'cheap', 40);
    refreshStatsCache(getDb(), true);

    // Cost-blind preset: price never changes the ranking. Both models have
    // identical axes, so the pick is a bandit draw between equals — over many
    // draws the chain head wins far more often, which is what a price-blind
    // router has to do.
    setRoutingStrategy('balanced');
    const blind: Record<string, number> = {};
    for (let i = 0; i < 200; i++) {
      const r = routeRequest(100);
      blind[r.modelId] = (blind[r.modelId] ?? 0) + 1;
    }
    expect(blind.pricey ?? 0).toBeGreaterThan(0);

    setRoutingStrategy('cheapest');
    refreshStatsCache(getDb(), true);
    const counts: Record<string, number> = {};
    for (let i = 0; i < 200; i++) {
      const r = routeRequest(100);
      counts[r.modelId] = (counts[r.modelId] ?? 0) + 1;
    }
    expect(counts.cheap ?? 0).toBeGreaterThan((counts.pricey ?? 0) * 5);
  });

  it('exposes a cost axis on the scored models only when the strategy weights it', () => {
    addModel({ platform: 'google', modelId: 'a', name: 'A', intelligenceRank: 3, sizeLabel: 'Large', budget: '~50M', priority: 1, paidInput: 1, paidOutput: 1 });
    addModel({ platform: 'groq', modelId: 'b', name: 'B', intelligenceRank: 3, sizeLabel: 'Large', budget: '~50M', priority: 2, paidInput: 3, paidOutput: 3 });
    setRoutingStrategy('cheapest');
    refreshStatsCache(getDb(), true);
    const { scores } = getRoutingScores();
    const byId = Object.fromEntries(scores.map(s => [s.modelId, s]));
    expect(byId['a'].cost).toBeCloseTo(1, 6);
    expect(byId['b'].cost).toBeCloseTo(0, 6);
  });
});
