import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// A 413 that caps the HTTP BODY in bytes ("Request body exceeds 512KB", a
// gateway's "Request Entity Too Large") is not a context window (#2489). The
// model behind the relay never read the prompt, so:
//   - no context_window is learned from it (it was learned as 0.9 x the
//     request estimate and stuck until the next catalog sync);
//   - nothing from it is latched into the routing size for later hops;
//   - the entrance that refused the bytes (that provider, or every row of that
//     custom relay) is ruled out for the request, so the ladder does not ship
//     the same body to every model behind it one hop at a time.
// A 413 that names a token window keeps the old behaviour.

vi.mock('../../services/health.js', () => ({
  checkKeyHealth: vi.fn(),
  markKeyHealthyFromRequest: vi.fn(),
}));

import { initDb, getDb } from '../../db/index.js';
import {
  runFallbackLoop,
  newFallbackState,
  recordRetryableFailure,
  classifyAttemptError,
  type FallbackHooks,
  type FallbackState,
} from '../../lib/fallback-loop.js';
import { isBodySizeLimitError } from '../../lib/error-classify.js';
import { learnContextWindowFromError } from '../../services/ratelimit.js';
import type { RouteResult } from '../../services/router.js';

let keySeq = 99_000;
function fakeRoute(overrides: Partial<RouteResult> = {}): RouteResult {
  const n = ++keySeq;
  return {
    provider: {} as any,
    modelId: 'fake-model',
    modelDbId: 990000 + n,
    apiKey: 'k',
    keyId: n,
    keyLabel: null,
    platform: 'fake',
    displayName: 'Fake Model',
    contextWindow: null,
    endpointScope: '',
    rpdLimit: null,
    tpdLimit: null,
    ...overrides,
  } as RouteResult;
}

function addModel(platform: string, modelId: string, contextWindow: number | null, endpointScope = ''): number {
  const info = getDb().prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, endpoint_scope, context_window)
    VALUES (?, ?, ?, 50, 50, 'Medium', 1, ?, ?)
  `).run(platform, modelId, modelId, endpointScope, contextWindow);
  return Number(info.lastInsertRowid);
}

const windowOf = (id: number) =>
  (getDb().prepare('SELECT context_window FROM models WHERE id = ?').get(id) as { context_window: number | null }).context_window;

const err413 = (message: string) => Object.assign(new Error(message), { status: 413 });
const relayByteCap = () => err413('Custom (OpenAI-compatible) API error 413: {"error":{"message":"Request body exceeds 512KB"}}');
const anthropicSize413 = () => err413('Anthropic API error 413: Request exceeds the maximum size');
const namedWindow413 = () => err413("API error 413: This model's maximum context length is 131072 tokens. However, your messages resulted in 260000 tokens.");

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

beforeEach(() => {
  getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
  getDb().prepare("DELETE FROM models WHERE model_id LIKE 'bs413-%'").run();
});

describe('isBodySizeLimitError', () => {
  it('matches byte caps on the request body', () => {
    expect(isBodySizeLimitError(relayByteCap())).toBe(true);
    expect(isBodySizeLimitError(err413('API error 413: <html><center><h1>413 Request Entity Too Large</h1></center>nginx</html>'))).toBe(true);
    expect(isBodySizeLimitError(err413('Cloudflare API error 413: Payload Too Large'))).toBe(true);
    expect(isBodySizeLimitError(err413('API error 413: max upload is 10 MB'))).toBe(true);
    expect(isBodySizeLimitError(err413('API error 413: body of 600000 bytes is over the limit'))).toBe(true);
    expect(isBodySizeLimitError(anthropicSize413())).toBe(true);
    expect(isBodySizeLimitError(err413('Anthropic API error 413: Request exceeds the maximum allowed number of bytes'))).toBe(true);
  });

  it('does not match a 413 that measured the prompt in tokens or names a window', () => {
    expect(isBodySizeLimitError(namedWindow413())).toBe(false);
    expect(isBodySizeLimitError(err413('GitHub Models API error 413: Request body too large for gpt-4.1 model. Max size: 8000 tokens.'))).toBe(false);
    expect(isBodySizeLimitError(err413('API error 413: Request exceeds the maximum size of 8000 tokens'))).toBe(false);
    expect(isBodySizeLimitError(err413('Groq API error 413: Request too large for model `x` on tokens per minute (TPM): Limit 8000, Requested 12122'))).toBe(false);
    expect(isBodySizeLimitError(err413('Cloudflare API error 413: The estimated number of input and maximum output tokens (24092) exceeded this model context window limit (24000).'))).toBe(false);
  });

  it('does not match a size rejection with no byte wording, or a non-size error', () => {
    expect(isBodySizeLimitError(err413('API error 413'))).toBe(false);
    expect(isBodySizeLimitError(new Error('BazaarLink API error 400: This request is too large for a free tier'))).toBe(false);
    expect(isBodySizeLimitError(Object.assign(new Error('API error 500: worker crashed after 512KB'), { status: 500 }))).toBe(false);
  });

  it('stays in the context_too_large class for the attempt trail', () => {
    expect(classifyAttemptError(relayByteCap())).toBe('context_too_large');
  });
});

describe('no context window learned from a byte cap', () => {
  it('learnContextWindowFromError ignores the refused size for a byte cap', () => {
    const id = addModel('openrouter', 'bs413-direct', null);
    expect(learnContextWindowFromError(id, relayByteCap(), 260_000)).toBeNull();
    expect(windowOf(id)).toBeNull();
  });

  it('recordRetryableFailure leaves the window unknown after a byte-cap 413', () => {
    const id = addModel('openrouter', 'bs413-unknown', null);
    const state = newFallbackState();
    state.estimatedTotalTokens = 260_000;
    recordRetryableFailure(fakeRoute({ platform: 'openrouter', modelDbId: id }), relayByteCap(), state);
    expect(windowOf(id)).toBeNull();
  });

  // A few large images are megabytes but few tokens: a 5,000 token request
  // taught a 200,000 token model a window of 4,500.
  it('recordRetryableFailure never lowers a published window after Anthropic\'s size 413', () => {
    const id = addModel('openrouter', 'bs413-anthropic', 200_000);
    const state = newFallbackState();
    state.estimatedTotalTokens = 5_000;
    recordRetryableFailure(fakeRoute({ platform: 'openrouter', modelDbId: id }), anthropicSize413(), state);
    expect(windowOf(id)).toBe(200_000);
  });

  it('recordRetryableFailure never lowers a published window after a byte-cap 413', () => {
    const id = addModel('openrouter', 'bs413-published', 1_000_000);
    const state = newFallbackState();
    state.estimatedTotalTokens = 260_000;
    recordRetryableFailure(fakeRoute({ platform: 'openrouter', modelDbId: id }), relayByteCap(), state);
    expect(windowOf(id)).toBe(1_000_000);
  });

  it('a 413 that names a token window still teaches it', () => {
    const id = addModel('openrouter', 'bs413-named', 1_000_000);
    const state = newFallbackState();
    state.estimatedTotalTokens = 260_000;
    recordRetryableFailure(fakeRoute({ platform: 'openrouter', modelDbId: id }), namedWindow413(), state);
    expect(windowOf(id)).toBe(131_072);
  });

  it('a 413 with no window and no byte wording still learns from the refused size (#1717)', () => {
    const id = addModel('openrouter', 'bs413-opaque', 1_000_000);
    const state = newFallbackState();
    state.estimatedTotalTokens = 500_000;
    recordRetryableFailure(fakeRoute({ platform: 'openrouter', modelDbId: id }), err413('API error 413: This request is too large for a free tier'), state);
    expect(windowOf(id)).toBe(450_000);
  });
});

describe('no routing size latched from a byte cap', () => {
  it('never reads a byte count as a requested token count', () => {
    // The Groq size parser anchors on "Requested N"; a byte cap worded that
    // way must not become a 600k-token routing estimate.
    const state = newFallbackState();
    recordRetryableFailure(
      fakeRoute({ platform: 'groq' }),
      err413('Groq API error 413: Request body exceeds limit: Requested 600000 bytes, max 524288 bytes'),
      state,
    );
    expect(state.observedTotalTokens).toBeUndefined();
    expect(state.observedInputTokens).toBeUndefined();
  });
});

describe('the refusing entrance is ruled out for the request', () => {
  it('a catalog provider is skipped wholesale', () => {
    const state = newFallbackState();
    const route = fakeRoute({ platform: 'unorouter' });
    expect(recordRetryableFailure(route, err413('API error 413: Request Entity Too Large'), state)).toBe(false);
    expect(state.skipPlatforms.has('unorouter')).toBe(true);
    expect(state.skipModels.has(route.modelDbId)).toBe(true);
    // No cooldown: the provider still serves every smaller request.
    const cooldown = getDb().prepare('SELECT 1 FROM rate_limit_cooldowns WHERE platform = ? AND key_id = ?').get('unorouter', route.keyId);
    expect(cooldown).toBeUndefined();
  });

  it('a custom relay skips every row behind it, not the other relays', () => {
    const scope = 'https://bs413-relay.example/v1';
    const relayRows = [
      addModel('custom', 'bs413-a', null, scope),
      addModel('custom', 'bs413-b', null, scope),
      addModel('custom', 'bs413-c', null, scope),
    ];
    const otherRelay = addModel('custom', 'bs413-a', null, 'https://bs413-other.example/v1');
    const state = newFallbackState();
    recordRetryableFailure(fakeRoute({ platform: 'custom', modelDbId: relayRows[0], endpointScope: scope }), relayByteCap(), state);
    for (const id of relayRows) expect(state.skipModels.has(id)).toBe(true);
    expect(state.skipModels.has(otherRelay)).toBe(false);
    expect(state.skipPlatforms.size).toBe(0);
  });

  it('a 413 that names a token window skips only the model', () => {
    const state = newFallbackState();
    const route = fakeRoute({ platform: 'unorouter' });
    recordRetryableFailure(route, namedWindow413(), state);
    expect(state.skipModels.has(route.modelDbId)).toBe(true);
    expect(state.skipPlatforms.size).toBe(0);
  });

  it('the ladder leaves a byte-capped relay after one hop instead of walking its models', async () => {
    const scope = 'https://bs413-ladder.example/v1';
    const relay = Array.from({ length: 20 }, (_, i) =>
      fakeRoute({ platform: 'custom', modelId: `bs413-m${i}`, modelDbId: addModel('custom', `bs413-m${i}`, null, scope), endpointScope: scope }));
    const elsewhere = fakeRoute({ platform: 'unorouter', modelId: 'big-window' });
    const state: FallbackState = newFallbackState();
    // A routing stand-in that honours the request's skip sets the way the
    // router does: first relay row not ruled out, then the other provider.
    const route = () => relay.find(r => !state.skipModels.has(r.modelDbId)) ?? elsewhere;
    const dispatch = vi.fn(async (r: RouteResult) => {
      if (r.platform === 'custom') throw relayByteCap();
      return 'done';
    });
    const onExhausted = vi.fn();
    const hooks: FallbackHooks = {
      state,
      timeBudgetMs: 0,
      maxRetries: 20,
      route,
      dispatch,
      logFailure: () => {},
      onFatal: () => {},
      onRoutingExhausted: () => {},
      onExhausted,
    };
    await runFallbackLoop(hooks);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch.mock.calls[1][0]).toBe(elsewhere);
    expect(onExhausted).not.toHaveBeenCalled();
  });
});
