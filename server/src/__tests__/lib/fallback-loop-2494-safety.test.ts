import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// #2494 / PR #2511: failover must never stop a request while a remaining
// candidate could still serve it. A proposed "no-progress" early exit (stop
// after 5 distinct models fail the same request-intrinsic way) was dropped
// because it failed these cases: 5 relays of one small model, or 5 small
// models, say nothing about a later model with a bigger window, and 5
// providers that reject a parameter say nothing about a 6th that accepts it.

const { mockCheckKeyHealth } = vi.hoisted(() => ({ mockCheckKeyHealth: vi.fn() }));
vi.mock('../../services/health.js', () => ({
  checkKeyHealth: mockCheckKeyHealth,
  markKeyHealthyFromRequest: vi.fn(),
}));

import { initDb, getDb } from '../../db/index.js';
import { runFallbackLoop, newFallbackState, type FallbackHooks } from '../../lib/fallback-loop.js';
import type { RouteResult } from '../../services/router.js';

let seq = 251_100;
function route(o: Partial<RouteResult> = {}): RouteResult {
  const n = ++seq;
  return {
    provider: {} as any, modelId: `m-${n}`, modelDbId: 2511000 + n, apiKey: 'sk', keyId: n, keyLabel: null,
    platform: `p${n}`, displayName: 'M', contextWindow: null, endpointScope: '', rpdLimit: null, tpdLimit: null, ...o,
  } as RouteResult;
}
// Opaque context error: no token count, so nothing is latched for the router.
const tooLarge = () => Object.assign(new Error('API error 400: context length exceeded'), { status: 400 });
const paramRejected = () => Object.assign(new Error('API error 400: Invalid parameter: parallel_tool_calls is not supported'), { status: 400 });

function hooks(o: Partial<FallbackHooks>): FallbackHooks {
  return {
    state: newFallbackState(), timeBudgetMs: 0, route: () => route(), dispatch: async () => 'done',
    logFailure: () => {}, onFatal: () => {}, onRoutingExhausted: () => {}, onExhausted: () => {}, ...o,
  };
}

beforeAll(() => { process.env.ENCRYPTION_KEY = '0'.repeat(64); initDb(':memory:'); });
beforeEach(() => { mockCheckKeyHealth.mockReset(); getDb().prepare('DELETE FROM rate_limit_cooldowns').run(); });

// Ladder: `failing` routes that throw `err`, then one route that serves.
async function ladder(failing: Partial<RouteResult>[], err: () => Error) {
  const routes = [...failing.map(f => route(f)), route({ modelId: 'big-window-model', contextWindow: 1_000_000 })];
  let i = 0;
  const served: string[] = [];
  const onExhausted = vi.fn();
  await runFallbackLoop(hooks({
    maxRetries: 20,
    route: () => routes[i++] ?? null as any,
    dispatch: async (r: RouteResult) => {
      if (r.modelId === 'big-window-model') { served.push(r.modelId); return 'done'; }
      throw err();
    },
    onExhausted,
  }));
  return { served, onExhausted, tried: i };
}

describe('failover walks on while a remaining candidate can serve (#2494)', () => {
  it('3 relays of one model too small, then a bigger model serves', async () => {
    const relays = [1, 2, 3].map(k => ({ modelId: 'llama-3.3-70b', platform: `relay${k}`, contextWindow: 8192 }));
    const r = await ladder(relays, tooLarge);
    expect(r.served).toEqual(['big-window-model']);
    expect(r.onExhausted).not.toHaveBeenCalled();
  });

  it('5 relays of one model too small, then a bigger model serves', async () => {
    const relays = [1, 2, 3, 4, 5].map(k => ({ modelId: 'llama-3.3-70b', platform: `relay${k}`, contextWindow: 8192 }));
    const r = await ladder(relays, tooLarge);
    expect(r.served).toEqual(['big-window-model']);
    expect(r.onExhausted).not.toHaveBeenCalled();
  });

  it('5 different small-window models too small, then a 1M-window model serves', async () => {
    const small = [8192, 8192, 16384, 32768, 32768].map(w => ({ contextWindow: w }));
    const r = await ladder(small, tooLarge);
    expect(r.served).toEqual(['big-window-model']);
    expect(r.onExhausted).not.toHaveBeenCalled();
  });

  it('5 providers reject one parameter, the 6th accepts it', async () => {
    const r = await ladder([{}, {}, {}, {}, {}], paramRejected);
    expect(r.served).toEqual(['big-window-model']);
    expect(r.onExhausted).not.toHaveBeenCalled();
  });

  it('a mix where the 7th candidate serves', async () => {
    let n = 0;
    const r = await ladder([{}, {}, {}, {}, {}, {}], () => (++n % 2 ? tooLarge() : paramRejected()));
    expect(r.served).toEqual(['big-window-model']);
  });
});
