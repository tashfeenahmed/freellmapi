import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// #2520: a relay's free tier answers an oversized prompt with
//   400 "This request is too long for a free model (limit 8000 input tokens).
//   Free models are never billed: shorten the input or use a paid model."
// It is a size rejection that names the ceiling. It was booked as
// provider_bad_request, so the model was not skipped for the request, no
// window was learned, and a tool request marked the model as tool-rejecting.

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
import { isBodySizeLimitError, isContextTooLargeError } from '../../lib/error-classify.js';
import { parseProviderContextWindow } from '../../services/ratelimit.js';
import type { RouteResult } from '../../services/router.js';

const FREE_CAP_MESSAGE = 'Custom (OpenAI-compatible) API error 400: This request is too long for a free model (limit 8000 input tokens). Free models are never billed: shorten the input or use a paid model.';
const freeCap = () => Object.assign(new Error(FREE_CAP_MESSAGE), { status: 400 });
const withStatus = (status: number, message: string) => Object.assign(new Error(message), { status });

function addModel(modelId: string, contextWindow: number | null): number {
  const info = getDb().prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, endpoint_scope, context_window)
    VALUES ('custom', ?, ?, 50, 50, 'Medium', 1, 'https://cap2520.example/v1', ?)
  `).run(modelId, modelId, contextWindow);
  return Number(info.lastInsertRowid);
}

const windowOf = (id: number) =>
  (getDb().prepare('SELECT context_window FROM models WHERE id = ?').get(id) as { context_window: number | null }).context_window;

let keySeq = 252_000;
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
    endpointScope: 'https://cap2520.example/v1',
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
  getDb().prepare("DELETE FROM models WHERE model_id LIKE 'cap2520-%'").run();
});

describe('classification', () => {
  it('books the free-model input cap as context_too_large', () => {
    expect(isContextTooLargeError(freeCap())).toBe(true);
    expect(classifyAttemptError(freeCap())).toBe('context_too_large');
  });

  it('matches close variants of the wording', () => {
    expect(isContextTooLargeError(withStatus(400, 'API error 400: Request is too long for this model.'))).toBe(true);
    expect(isContextTooLargeError(withStatus(400, 'API error 400: Prompt rejected (limit 16,000 input tokens).'))).toBe(true);
    expect(isContextTooLargeError(withStatus(400, 'API error 400: input over the limit of 32000 input tokens'))).toBe(true);
  });

  it('is a token cap, not a byte cap on the body', () => {
    expect(isBodySizeLimitError(freeCap())).toBe(false);
    // The byte-size relay cap keeps its own handling (#2489).
    const byteCap = withStatus(413, 'Custom (OpenAI-compatible) API error 413: {"error":{"message":"Request body exceeds 512KB"}}');
    expect(isBodySizeLimitError(byteCap)).toBe(true);
    expect(classifyAttemptError(byteCap)).toBe('context_too_large');
  });

  it('keeps per-minute input-token limits as rate limits', () => {
    const itpm = withStatus(429, 'Anthropic API error 429: This request would exceed the rate limit for your organization of 8,000 input tokens per minute.');
    expect(isContextTooLargeError(itpm)).toBe(false);
    expect(classifyAttemptError(itpm)).toBe('rate_limited');
    const perMinute = withStatus(429, 'API error 429: Rate limit exceeded: limit 8000 input tokens per minute');
    expect(isContextTooLargeError(perMinute)).toBe(false);
    expect(classifyAttemptError(perMinute)).toBe('rate_limited');
    const tooMany = withStatus(429, 'API error 429: Too many tokens per minute, please slow down.');
    expect(isContextTooLargeError(tooMany)).toBe(false);
    expect(classifyAttemptError(tooMany)).toBe('rate_limited');
  });

  it('leaves a genuinely malformed 400 as provider_bad_request', () => {
    const bad = withStatus(400, "Custom (OpenAI-compatible) API error 400: Invalid value for 'tool_choice': expected an object.");
    expect(isContextTooLargeError(bad)).toBe(false);
    expect(classifyAttemptError(bad)).toBe('provider_bad_request');
  });
});

describe('the named ceiling is the learned window', () => {
  it('parses 8000 from the message', () => {
    expect(parseProviderContextWindow(FREE_CAP_MESSAGE)).toBe(8000);
    expect(parseProviderContextWindow('Prompt rejected (limit 16,000 input tokens).')).toBe(16000);
  });

  it('never reads a per-minute input-token limit as a window', () => {
    expect(parseProviderContextWindow('Rate limit exceeded: limit 8000 input tokens per minute')).toBeNull();
    expect(parseProviderContextWindow('limit 8000 input tokens/min')).toBeNull();
  });

  it('recordRetryableFailure learns 8000, not 0.9 x the refused size, and skips the model', () => {
    const id = addModel('cap2520-gemma', null);
    const state = newFallbackState();
    state.estimatedTotalTokens = 56_242;
    const route = routeFor(id, 'cap2520-gemma');
    expect(recordRetryableFailure(route, freeCap(), state)).toBe(false);
    expect(windowOf(id)).toBe(8000);
    expect(state.skipModels.has(id)).toBe(true);
    // No cooldown: the model still serves every smaller request.
    const cooldown = getDb().prepare('SELECT 1 FROM rate_limit_cooldowns WHERE platform = ? AND key_id = ?').get('custom', route.keyId);
    expect(cooldown).toBeUndefined();
  });

  it('is not counted as a tool rejection on a tool request', () => {
    const id = addModel('cap2520-tools', null);
    const state = newFallbackState();
    state.wantsTools = true;
    state.estimatedTotalTokens = 56_242;
    recordRetryableFailure(routeFor(id, 'cap2520-tools'), freeCap(), state);
    expect(state.toolRejects?.size ?? 0).toBe(0);
  });
});
