import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { specialistKeyError } from '../../providers/cloudinary-nyckel.js';
import { decisionsAvailable, runDecision } from '../../services/decision.js';
import { setDecisionRoutingSettings } from '../../services/routing-decision.js';
import { runEmbeddings } from '../../services/embeddings.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';

const key = 'apv_test-only-not-a-real-key';
const model = 'sentimentanalysis';
const embedding = 'all-MiniLM-L6-v2';
const request = {
  state: 'A book.',
  questions: { mood: { type: 'choice' as const, instructions: 'Classify sentiment', criteria: { positive: null, negative: null, neutral: null } } },
};
function mock(data: unknown) {
  return vi.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ status: 'ok', data }));
}

beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  clearAllCooldowns(Number.MAX_SAFE_INTEGER);
  const db = getDb();
  const k = encrypt(key);
  db.prepare("INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES ('apiverve','test',?,?,?,'healthy',1)").run(k.encrypted, k.iv, k.authTag);
  db.prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled,quota_label) VALUES ('apiverve',?,'Mood','decision',1,1,'shared')").run(model);
  db.prepare("INSERT INTO embedding_models (family,platform,model_id,display_name,dimensions,max_input_tokens,priority,enabled,quota_label) VALUES ('test-apv','apiverve',?,'MiniLM',384,256,1,1,'shared')").run(embedding);
});
afterEach(() => { vi.restoreAllMocks(); getDb().close(); });

describe('APIVerve', () => {
  it('only accepts its own key format', () => {
    expect(specialistKeyError('apiverve', key)).toBeNull();
    expect(specialistKeyError('apiverve', 'no-key')).toBeTruthy();
  });

  it('never sends general decisions or routing prompts to sentiment', async () => {
    const fetch = vi.spyOn(global, 'fetch');
    expect(decisionsAvailable()).toBe(false);
    expect(() => setDecisionRoutingSettings({ model })).toThrow(/sentiment-only/);
    await expect(runDecision(request, { model: 'auto' })).rejects.toThrow();
    await expect(runDecision({ state: 'text', questions: { q: { ...request.questions.mood, instructions: 'Pick a route' } } }, { model })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([[-9, 'negative'], [0, 'neutral'], [10, 'positive']] as const)('maps polarity %s without guessing confidence', async (sentiment, choice) => {
    const fetch = mock({ sentiment, isPositive: sentiment > 0, isNegative: sentiment < 0 });
    const res = await runDecision(request, { model });
    expect(res.answers.mood).toEqual({ type: 'choice', choice });
    expect(fetch).toHaveBeenCalledWith('https://api.apiverve.com/v1/sentimentanalysis', expect.objectContaining({
      redirect: 'error', headers: expect.objectContaining({ 'X-API-Key': key }), body: JSON.stringify({ text: request.state }),
    }));
  });

  it('rejects inconsistent sentiment instead of reporting neutral', async () => {
    mock({ sentiment: -1, isPositive: true, isNegative: false });
    await expect(runDecision(request, { model })).rejects.toThrow(/sentiment/);
  });

  const vector = Array(384).fill(0.01);
  it('submits one batch of up to four texts, with no redirects', async () => {
    const inputs = ['one', 'two', 'three', 'four'];
    const fetch = mock({ model: embedding, count: 4, dimensions: 384, embeddings: inputs.map((_, index) => ({ index, embedding: vector })) });
    const result = await runEmbeddings('test-apv', inputs);
    expect(result.vectors).toEqual(inputs.map(() => vector));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('https://api.apiverve.com/v1/textembeddings', expect.objectContaining({
      redirect: 'error', headers: expect.objectContaining({ 'X-API-Key': key }), body: JSON.stringify({ texts: inputs }),
    }));
  });

  it('does not spend credits for oversized batches or unsupported widths', async () => {
    const fetch = vi.spyOn(global, 'fetch');
    await expect(runEmbeddings('test-apv', Array(5).fill('text'))).rejects.toThrow();
    await expect(runEmbeddings('test-apv', ['test'], 128)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { model: 'wrong', index: 0, embedding: vector },
    { model: embedding, index: 1, embedding: vector },
    { model: embedding, index: 0, embedding: [1] },
    { model: embedding, index: 0, embedding: Array(384).fill(0) },
  ])('rejects mismatched or malformed vectors', async ({ model, ...item }) => {
    mock({ model, count: 1, dimensions: 384, embeddings: [item] });
    await expect(runEmbeddings('test-apv', ['test'])).rejects.toThrow();
  });
});
