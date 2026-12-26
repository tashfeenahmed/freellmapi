import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import {
  getRoutingScores, refreshStatsCache, setProviderMomentAttribution, failureAttributionFor,
} from '../../services/router.js';
import { getDb, initDb } from '../../db/index.js';
import { logRequest } from '../../lib/request-log.js';

// #2520 follow-up: a size rejection (context_too_large) says the REQUEST was
// too big for the model, not that the model is unreliable. The model never
// read the prompt. Such rows are tagged 'request_size' and stay out of the
// reliability stats, like key_scoped rows; a real provider error still counts.
function addModel(platform: string, modelId: string): number {
  const db = getDb();
  db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, monthly_token_budget, enabled, supports_vision, supports_tools)
    VALUES (?, ?, ?, 3, 1, 'Large', '~50M', 1, 0, 1)
  `).run(platform, modelId, modelId.toUpperCase());
  return (db.prepare('SELECT id FROM models WHERE platform = ? AND model_id = ?').get(platform, modelId) as { id: number }).id;
}

const scoreFor = (modelDbId: number) => getRoutingScores().scores.find(s => s.modelDbId === modelDbId);

const freeCap = () => Object.assign(
  new Error('Custom (OpenAI-compatible) API error 400: This request is too long for a free model (limit 8000 input tokens). Free models are never billed: shorten the input or use a paid model.'),
  { status: 400 },
);
const contextLength = () => Object.assign(
  new Error("Groq API error 400: This model's maximum context length is 131072 tokens. However, your messages resulted in 140000 tokens."),
  { status: 400 },
);
const byteCap = () => Object.assign(new Error('API error 413: Request body exceeds 512KB'), { status: 413 });

describe("size-rejection rows in the reliability stats (#2520 follow-up)", () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  beforeEach(() => {
    delete process.env.ROUTER_PROVIDER_MOMENT_ATTRIBUTION;
    getDb().prepare('DELETE FROM requests').run();
    const mine = getDb().prepare('SELECT id FROM models WHERE platform = ? AND model_id = ?')
      .get('groq', 'size-model') as { id: number } | undefined;
    if (mine) getDb().prepare('DELETE FROM models WHERE id = ?').run(mine.id);
    setProviderMomentAttribution(false);
  });

  it.each([
    ['free-model input cap', freeCap],
    ['context length exceeded', contextLength],
    ['byte-size 413', byteCap],
  ])('tags a %s as request_size with the switch off and on', (_name, mk) => {
    expect(failureAttributionFor(mk())).toBe('request_size');
    setProviderMomentAttribution(true);
    expect(failureAttributionFor(mk())).toBe('request_size');
  });

  it('leaves key-scoped and model failures as before', () => {
    expect(failureAttributionFor(Object.assign(new Error('Groq API error 402: Payment required'), { status: 402 }))).toBe('key_scoped');
    expect(failureAttributionFor(Object.assign(new Error('API error 500: boom'), { status: 500 }))).toBeNull();
    expect(failureAttributionFor(Object.assign(new Error("API error 400: Invalid value for 'tool_choice'"), { status: 400 }))).toBeNull();
  });

  it.each([false, true])('drops request_size rows from the model books (switch on: %s)', (on) => {
    const id = addModel('groq', 'size-model');
    logRequest('groq', 'size-model', null, 'success', 100, 50, 12, null);
    logRequest('groq', 'size-model', null, 'error', 70000, 0, 9, 'API error 400: This request is too long for a free model (limit 8000 input tokens).', null, null, null, null, failureAttributionFor(freeCap()));
    logRequest('groq', 'size-model', null, 'error', 140000, 0, 9, "API error 400: This model's maximum context length is 131072 tokens.", null, null, null, null, failureAttributionFor(contextLength()));
    setProviderMomentAttribution(on); // force-refreshes the stats cache
    refreshStatsCache(getDb(), true);
    const afterSizeRows = scoreFor(id)!;
    expect(afterSizeRows.totalRequests).toBe(1);

    // A real provider error still lowers the score (a malformed-request 400
    // is model evidence with the provider-moment switch off or on).
    const badRequest = Object.assign(new Error("API error 400: Invalid value for 'tool_choice'"), { status: 400 });
    logRequest('groq', 'size-model', null, 'error', 30, 0, 9, badRequest.message, null, null, null, null, failureAttributionFor(badRequest));
    refreshStatsCache(getDb(), true);
    const withModelFailure = scoreFor(id)!;
    expect(withModelFailure.totalRequests).toBe(2);
    expect(withModelFailure.reliability).toBeLessThan(afterSizeRows.reliability);
  });

  it('a size rejection leaves the score exactly where a model with no such row has it', () => {
    const id = addModel('groq', 'size-model');
    logRequest('groq', 'size-model', null, 'success', 100, 50, 12, null);
    refreshStatsCache(getDb(), true);
    const before = scoreFor(id)!;
    logRequest('groq', 'size-model', null, 'error', 70000, 0, 9, 'API error 400: This request is too long for a free model (limit 8000 input tokens).', null, null, null, null, failureAttributionFor(freeCap()));
    refreshStatsCache(getDb(), true);
    const after = scoreFor(id)!;
    expect(after.totalRequests).toBe(before.totalRequests);
    expect(after.reliability).toBe(before.reliability);
  });
});
