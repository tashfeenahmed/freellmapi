import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';

// Real provider errors, each copied from a public bug report: "the prompt is
// too long" in many wordings, and look-alikes that mean something else.
// To update the copy, from the repository root:
//   curl -fsSL https://raw.githubusercontent.com/tm-droid/llm-error-messages/main/errors.json -o server/src/__tests__/fixtures/llm-errors.json

vi.mock('../../services/health.js', () => ({
  checkKeyHealth: vi.fn(),
  markKeyHealthyFromRequest: vi.fn(),
}));

import { initDb, getDb } from '../../db/index.js';
import { classifyAttemptError } from '../../lib/fallback-loop.js';
import { learnContextWindowFromError, parseProviderContextWindow } from '../../services/ratelimit.js';

interface LlmError {
  id: string;
  meaning: string;
  provider: string;
  status: number | null;
  message: string;
  context_window: number | null;
  max_input_tokens: number | null;
}

const ERRORS: LlmError[] = JSON.parse(readFileSync(new URL('../fixtures/llm-errors.json', import.meta.url), 'utf8'));
const cases = ERRORS.map(e => [e.id, e] as const);
const byId = (id: string) => ERRORS.find(e => e.id === id)!;

// As a provider adapter words it. A report without a status gets the usual 400.
const asError = (e: LlmError) =>
  Object.assign(new Error(`${e.provider} API error ${e.status ?? 400}: ${e.message}`), { status: e.status ?? 400 });

// Where this project answers differently from the list, on purpose.
const DIFFERENT: Record<string, boolean> = {
  // Larger than the per-minute limit, so this candidate can never take it.
  'groq-request-too-large': true,
  'openai-request-too-large': true,
  // Every 413 is a size refusal.
  'anthropic-request-size': true,
  // llama-server fails every running request with this 500 when they outgrow
  // the context they share, so it says nothing about this prompt.
  'llamacpp-context-exceeded': false,
};

function addModel(window: number | null): number {
  const info = getDb().prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, endpoint_scope, context_window)
    VALUES ('custom', 'llm-errors-model', 'llm-errors-model', 50, 50, 'Medium', 1, 'https://llm-errors.example/v1', ?)
  `).run(window);
  return Number(info.lastInsertRowid);
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

beforeEach(() => {
  getDb().prepare("DELETE FROM models WHERE model_id = 'llm-errors-model'").run();
});

describe('real provider error messages', () => {
  it.each(cases)('%s: tells a too long prompt from the look-alikes', (id, e) => {
    const tooLong = DIFFERENT[id] ?? e.meaning === 'context_overflow';
    expect(classifyAttemptError(asError(e)) === 'context_too_large').toBe(tooLong);
  });

  it.each(cases)('%s: reads the limit it names, and no other number', (_id, e) => {
    expect(parseProviderContextWindow(asError(e).message)).toBe(e.context_window ?? e.max_input_tokens);
  });

  // These don't say that the prompt alone was too big, so the size of the
  // prompt says nothing about the window.
  it.each(['minimax', 'zai-1210'])('%s: teaches no window', (id) => {
    expect(learnContextWindowFromError(addModel(131_072), asError(byId(id)), 2_100)).toBeNull();
  });

  it('bedrock-nova: names no limit but blames the input, so 0.9 x its size is learned', () => {
    expect(learnContextWindowFromError(addModel(null), asError(byId('bedrock-nova')), 210_000)).toBe(189_000);
  });

  // The number here counts the reply too. Without the named limit, the window
  // was guessed from the prompt, which can be a small part of it.
  it('cloudflare: learns the named limit, not a share of a short prompt', () => {
    expect(learnContextWindowFromError(addModel(131_072), asError(byId('cloudflare')), 2_100)).toBe(24_000);
  });

  it('leaves a limit in characters alone', () => {
    const err = Object.assign(new Error('API error 400: The maximum prompt length is 4000 characters.'), { status: 400 });
    expect(classifyAttemptError(err)).toBe('provider_bad_request');
    expect(parseProviderContextWindow(err.message)).toBeNull();
  });

  it('leaves a bad max_tokens range alone', () => {
    const err = Object.assign(new Error('API error 400: Range of max_tokens should be [1, 8192]'), { status: 400 });
    expect(classifyAttemptError(err)).toBe('provider_bad_request');
    expect(parseProviderContextWindow(err.message)).toBeNull();
  });
});
