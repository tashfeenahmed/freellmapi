import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// Six more wordings of "the prompt does not fit". None matched, so each was
// booked as provider_bad_request: the model got a cooldown and a penalty for a
// prompt it could never hold, and stayed out for the short ones it can serve.

vi.mock('../../services/health.js', () => ({
  checkKeyHealth: vi.fn(),
  markKeyHealthyFromRequest: vi.fn(),
}));

import { initDb, getDb } from '../../db/index.js';
import {
  newFallbackState,
  recordRetryableFailure,
  classifyAttemptError,
} from '../../lib/fallback-loop.js';
import { parseProviderContextWindow } from '../../services/ratelimit.js';
import type { RouteResult } from '../../services/router.js';

// [name, message as the provider adapter words it, the window it names]
const REFUSALS: [string, string, number | null][] = [
  [
    'Ollama Cloud',
    'Ollama Cloud API error 400: prompt too long; exceeded max context length by 668997 tokens',
    null,
  ],
  [
    'Cerebras',
    'Cerebras API error 400: Please reduce the length of the messages or completion. Current length is 70000 while limit is 65536',
    65536,
  ],
  [
    'LM Studio',
    'Custom (OpenAI-compatible) API error 400: The number of tokens to keep from the initial prompt is greater than the context length. Try to load the model with a larger context length, or provide a shorter input',
    null,
  ],
  [
    'LM Studio, loaded window',
    'Custom (OpenAI-compatible) API error 400: Trying to keep the first 15857 tokens when context the overflows. However, the model is loaded with context length of only 4096 tokens, which is not enough. Try to load the model with a larger context length, or provide a shorter input',
    4096,
  ],
  [
    'vLLM, prompt length',
    'Custom (OpenAI-compatible) API error 400: The decoder prompt (length 40000) is longer than the maximum model length of 32768. Make sure that `max_model_len` is no smaller than the number of text tokens.',
    32768,
  ],
  [
    'vLLM, token counts',
    "Custom (OpenAI-compatible) API error 400: You passed 202753 input tokens and requested 0 output tokens. However, the model's context length is only 202752 tokens, resulting in a maximum input length of 202752 tokens.",
    202752,
  ],
];
const refusal = (message: string) => Object.assign(new Error(message), { status: 400 });

function addModel(modelId: string): number {
  const info = getDb().prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, endpoint_scope, context_window)
    VALUES ('custom', ?, ?, 50, 50, 'Medium', 1, 'https://wordings.example/v1', NULL)
  `).run(modelId, modelId);
  return Number(info.lastInsertRowid);
}

const windowOf = (id: number) =>
  (getDb().prepare('SELECT context_window FROM models WHERE id = ?').get(id) as { context_window: number | null }).context_window;

let keySeq = 254_000;
function routeFor(modelDbId: number, modelId: string): RouteResult {
  const n = ++keySeq;
  return {
    provider: {} as any,
    modelId,
    modelDbId,
    apiKey: 'k',
    keyId: n,
    keyLabel: null,
    platform: 'custom',
    displayName: modelId,
    contextWindow: null,
    endpointScope: 'https://wordings.example/v1',
    rpdLimit: null,
    tpdLimit: null,
  } as RouteResult;
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

beforeEach(() => {
  getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
  getDb().prepare("DELETE FROM models WHERE model_id LIKE 'wordings-%'").run();
});

describe('context_too_large wordings', () => {
  it.each(REFUSALS)('books %s as context_too_large', (_name, message) => {
    expect(classifyAttemptError(refusal(message))).toBe('context_too_large');
  });

  it.each(REFUSALS)('reads the window %s names', (_name, message, window) => {
    expect(parseProviderContextWindow(message)).toBe(window);
  });

  it.each(REFUSALS)('%s costs the model this request only', (_name, message, window) => {
    const id = addModel('wordings-model');
    const state = newFallbackState();
    state.estimatedTotalTokens = 210_000;
    const route = routeFor(id, 'wordings-model');

    recordRetryableFailure(route, refusal(message), state);

    expect(state.skipModels.has(id)).toBe(true);
    // The named window, or 0.9 x the refused size when it names none.
    expect(windowOf(id)).toBe(window ?? 189_000);
    const cooldown = getDb().prepare('SELECT 1 FROM rate_limit_cooldowns WHERE platform = ? AND key_id = ?').get('custom', route.keyId);
    expect(cooldown).toBeUndefined();
  });

  // Prompt plus max_tokens is what these refuse, and the size the loop knows
  // counts at most 2000 tokens of max_tokens (OUTPUT_RESERVE_CAP). 0.9 x that
  // size would teach a 131k model a window below prompts it serves every day.
  it.each([
    ['a short prompt', 2_100],
    ['a mid-size prompt', 32_000],
  ])('learns no window when a big max_tokens on %s may be the cause', (_name, estimated) => {
    const id = addModel('wordings-completion');
    getDb().prepare('UPDATE models SET context_window = 131072 WHERE id = ?').run(id);
    const state = newFallbackState();
    state.estimatedTotalTokens = estimated;
    const err = refusal('Groq API error 400: Please reduce the length of the messages or completion.');

    expect(classifyAttemptError(err)).toBe('context_too_large');
    recordRetryableFailure(routeFor(id, 'wordings-completion'), err, state);

    expect(state.skipModels.has(id)).toBe(true);
    expect(windowOf(id)).toBe(131_072);
  });

  it.each([
    ['Cerebras', 'Cerebras API error 400: Please reduce the length of the messages or completion. Current length is 128100 while limit is 65536', 65536],
    ['vLLM', "Custom (OpenAI-compatible) API error 400: You passed 100 input tokens and requested 128000 output tokens. However, the model's context length is only 32768 tokens, resulting in a maximum input length of 0 tokens.", 32768],
  ])('%s: a named limit is still learned when max_tokens is the big part', (_name, message, window) => {
    const id = addModel('wordings-named');
    const state = newFallbackState();
    state.estimatedTotalTokens = 2_100;
    recordRetryableFailure(routeFor(id, 'wordings-named'), refusal(message), state);
    expect(windowOf(id)).toBe(window);
  });

  it('does not take a max_tokens or a throughput rejection for a long prompt', () => {
    const maxTokens = refusal('API error 400: max_tokens (128000) is greater than the context length of this model');
    expect(classifyAttemptError(maxTokens)).toBe('provider_bad_request');
    const perMinute = Object.assign(
      new Error('API error 429: Rate limit reached on tokens per minute. Please reduce the length of the messages or try again in 20s.'),
      { status: 429 },
    );
    expect(classifyAttemptError(perMinute)).toBe('rate_limited');
  });

  it('leaves an output cap and a rate limit as they were', () => {
    const outputCap = refusal('API error 400: max_tokens is too large: 131072. This model supports at most 128000 completion tokens, whereas you provided 131072.');
    expect(classifyAttemptError(outputCap)).toBe('provider_bad_request');
    const rateLimit = Object.assign(new Error('API error 429: Too many tokens, please wait before trying again.'), { status: 429 });
    expect(classifyAttemptError(rateLimit)).toBe('rate_limited');
  });
});
