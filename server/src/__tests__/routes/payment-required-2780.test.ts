import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import type { Express } from 'express';

// #2780: an upstream HTTP 402 (payment / credits required — e.g. Septor or
// CheapLLM) used to reach the client as a temporary HTTP 429 `key_quota` with
// a 24h return time, hiding the provider's credit reason. Real router, real
// cooldown table, real request log; only the provider is fake.

const answers = new Map<string, () => Error | null>();
const calls: Array<{ apiKey: string; model: string }> = [];
function answer(apiKey: string, model: string): void {
  calls.push({ apiKey, model });
  const err = (answers.get(`${apiKey}:${model}`) ?? answers.get(apiKey))?.();
  if (err) throw err;
}
const fakeProvider = {
  name: 'fake',
  async chatCompletion(apiKey: string, _messages: unknown[], model: string) {
    answer(apiKey, model);
    return {
      id: 'c', object: 'chat.completion', created: 0, model,
      choices: [{ index: 0, message: { role: 'assistant', content: `served by ${apiKey} (${model})` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    };
  },
  async *streamChatCompletion(apiKey: string, _messages: unknown[], model: string) {
    answer(apiKey, model);
    yield { id: 'c', object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, delta: { role: 'assistant', content: `served by ${apiKey}` }, finish_reason: null }] };
    yield { id: 'c', object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
  },
} as any;

vi.mock('../../providers/index.js', async (importOriginal) => ({
  ...(await importOriginal() as any),
  getProvider: () => fakeProvider,
  resolveProvider: () => fakeProvider,
}));
vi.mock('../../services/health.js', () => ({
  checkKeyHealth: vi.fn().mockResolvedValue('invalid'),
  markKeyHealthyFromRequest: vi.fn(),
}));

const { createApp } = await import('../../app.js');
const { initDb, getDb, getUnifiedApiKey } = await import('../../db/index.js');
const { encrypt } = await import('../../lib/crypto.js');
const { setRoutingStrategy, clearAllPenalties } = await import('../../services/router.js');
const { clearCooldownsForKey, getCooldownSource } = await import('../../services/ratelimit.js');
const { exhaustedRetryError, paymentRequiredBody, resetModelFailureWindows, resetKeyStreaks } = await import('../../lib/fallback-loop.js');

const e402 = (text: string) => () => Object.assign(new Error(text), { status: 402 });
const SEPTOR = e402('Septor Labs API error 402: Insufficient credits to complete this request. Free models such as minimax-m2.5-free need no credits. Add credits: https://septorlabs.com/billing?api_key=sk-secret12345678');
const CHEAPLLM = e402('cheapllm.shop API error 402: Payment required. Please add credits to your account.');
const APINEX_CHECKIN = e402('APINex API error 402: Daily check-in required to use free models.');
const SUSPENDED = () => Object.assign(new Error('Groq API error 400: Organization has been restricted'), { status: 400 });
const RATE_LIMITED = () => Object.assign(new Error('Groq API error 429: Too many requests'), { status: 429, retryAfterMs: 5 * 60_000 });

let app: Express;
let unified: string;
let paidModel: { id: number; model_id: string };
let siblingFreeModel: { id: number; model_id: string };
let otherProviderModel: { id: number; model_id: string };
let apinexModel: { id: number; model_id: string };

function addKey(platform: string, apiKey: string): number {
  const { encrypted, iv, authTag } = encrypt(apiKey);
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, ?, ?, ?, ?, 'healthy', 1)
  `).run(platform, apiKey, encrypted, iv, authTag).lastInsertRowid);
}

function seedModel(platform: string, modelId: string, priority: number): { id: number; model_id: string } {
  const db = getDb();
  const existing = db.prepare('SELECT id, model_id FROM models WHERE platform = ? AND model_id = ?').get(platform, modelId) as { id: number; model_id: string } | undefined;
  const id = existing
    ? existing.id
    : Number(db.prepare(`
        INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled)
        VALUES (?, ?, ?, 50, 5, 1)
      `).run(platform, modelId, modelId).lastInsertRowid);
  db.prepare('UPDATE models SET enabled = 1, rpm_limit = NULL, rpd_limit = NULL, tpm_limit = NULL, tpd_limit = NULL WHERE id = ?').run(id);
  db.prepare('INSERT OR REPLACE INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(id, priority);
  return { id, model_id: modelId };
}

async function post(path: string, body: any) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${unified}`, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* SSE */ }
    return { status: res.status, headers: res.headers, text, json };
  } finally {
    server.close();
  }
}

const messages = [{ role: 'user', content: 'hi' }];
const chat = (model: string, extra: any = {}) => post('/v1/chat/completions', { model, messages, ...extra });

function expectPaymentRequired(res: Awaited<ReturnType<typeof post>>, provider = 'Septor Labs'): void {
  expect(res.status, res.text).toBe(400);
  expect(res.json.error).toMatchObject({ type: 'permission_error', code: 'provider_payment_required' });
  expect(res.json.error.message).toContain(`${provider} says: "`);
  expect(res.json.error.message).not.toMatch(/comes? back|free limits/);
  expect(res.json.error.retryAtMs).toBeUndefined();
  expect(res.json.error.cause).toBeUndefined();
  expect(res.headers.get('retry-after')).toBeNull();
  expect(res.headers.get('x-block-cause')).toBeNull();
}

describe('HTTP 402 payment/credits required is surfaced distinctly from 429 key_quota (#2780)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    unified = getUnifiedApiKey();
  });

  beforeEach(() => {
    const db = getDb();
    answers.clear();
    calls.length = 0;
    setRoutingStrategy('priority');
    db.prepare("DELETE FROM settings WHERE key = 'active_profile_id'").run();
    for (const { id } of db.prepare('SELECT id FROM api_keys').all() as { id: number }[]) clearCooldownsForKey(id);
    for (const table of ['api_keys', 'rate_limit_cooldowns', 'rate_limit_usage', 'requests']) db.prepare(`DELETE FROM ${table}`).run();
    clearAllPenalties();
    resetModelFailureWindows();
    resetKeyStreaks();
    db.prepare('UPDATE models SET enabled = 0').run();
    db.prepare('UPDATE fallback_config SET enabled = 0').run();

    paidModel = seedModel('septor', 'hermes-3-llama-3.1-405b-free', 1);
    siblingFreeModel = seedModel('septor', 'minimax-m2.5-free', 2);
    otherProviderModel = seedModel('groq', 'llama-3.3-70b-versatile', 3);
    apinexModel = seedModel('apinex', 'free/gemini-3.8-flash', 4);
  });

  it('Septor 402: first request and benched retry quote the redacted reason as 400, not 429 key_quota, and leave sibling free models working', async () => {
    const keyId = addKey('septor', 'septor-key');
    answers.set(`septor-key:${paidModel.model_id}`, SEPTOR);

    const first = await chat(paidModel.model_id);
    expectPaymentRequired(first, 'Septor Labs');
    expect(first.json.error.message).toContain('Insufficient credits to complete this request. Free models such as minimax-m2.5-free need no credits.');
    expect(first.json.error.message).not.toContain('sk-secret12345678');
    expect(first.json.error.message).not.toContain('https://septorlabs.com');
    expect(getCooldownSource('septor', paidModel.model_id, keyId)).toBe('credit');

    // Second request hits the active credit bench without calling upstream again.
    const second = await chat(paidModel.model_id);
    expectPaymentRequired(second, 'Septor Labs');
    expect(second.json.error.message).toBe(first.json.error.message);
    expect(calls).toEqual([{ apiKey: 'septor-key', model: paidModel.model_id }]);

    // Targeted per-route isolation: sibling free model on the same key still works.
    const sibling = await chat(siblingFreeModel.model_id);
    expect(sibling.status).toBe(200);
    expect(sibling.json.choices[0].message.content).toContain('minimax-m2.5-free');

    // Not blanket-permanent: once credits are added and cooldown is reset, the route recovers.
    answers.delete(`septor-key:${paidModel.model_id}`);
    clearCooldownsForKey(keyId);
    expect((await chat(paidModel.model_id)).status).toBe(200);
  });

  it('CheapLLM 402: surfaces payment/credits reason as 400 on first and benched requests', async () => {
    const cheapModel = seedModel('cheapllm', 'qwen4-35b-a3b', 5);
    addKey('cheapllm', 'cheap-key');
    answers.set('cheap-key', CHEAPLLM);

    const first = await chat(cheapModel.model_id);
    expectPaymentRequired(first, 'cheapllm.shop');
    expect(first.json.error.message).toContain('Payment required. Please add credits to your account.');

    const second = await chat(cheapModel.model_id);
    expectPaymentRequired(second, 'cheapllm.shop');
    expect(second.json.error.message).toBe(first.json.error.message);
    expect(calls).toHaveLength(1);
  });

  it('surfaces cleanly on streaming /v1/chat/completions, /v1/messages, and /v1/responses', async () => {
    addKey('septor', 'septor-key');
    answers.set(`septor-key:${paidModel.model_id}`, SEPTOR);

    expectPaymentRequired(await chat(paidModel.model_id, { stream: true }), 'Septor Labs');
    for (const stream of [false, true]) {
      const anth = await post('/v1/messages', { model: paidModel.model_id, max_tokens: 64, messages, stream });
      expectPaymentRequired(anth, 'Septor Labs');
      expect(anth.json.type).toBe('error');
    }
    for (const stream of [false, true]) {
      const resp = await post('/v1/responses', { model: paidModel.model_id, input: 'hi', stream });
      expectPaymentRequired(resp, 'Septor Labs');
    }
    expect(calls).toHaveLength(1);
  });

  it('preserves auto-routing failover and sibling-key failover on 402', async () => {
    // Sibling key with credits on the same pinned model succeeds immediately.
    addKey('septor', 'empty-key');
    addKey('septor', 'funded-key');
    answers.set(`empty-key:${paidModel.model_id}`, SEPTOR);

    for (let i = 0; i < 2; i++) {
      const res = await chat(paidModel.model_id);
      expect(res.status).toBe(200);
      expect(res.json.choices[0].message.content).toContain('funded-key');
    }
    expect(calls.filter(c => c.apiKey === 'empty-key')).toHaveLength(1);
  });

  it('keeps 429 with the rate-limited route Retry-After when a 402 route is mixed with a rate-limited route', async () => {
    const db = getDb();
    db.prepare('UPDATE models SET enabled = 0 WHERE id = ?').run(siblingFreeModel.id);
    const septorKey = addKey('septor', 'septor-key');
    addKey('groq', 'busy-groq');
    answers.set('septor-key', SEPTOR);
    answers.set('busy-groq', RATE_LIMITED);
    const retryAfter = (res: Awaited<ReturnType<typeof post>>) => Number(res.headers.get('retry-after'));

    for (let i = 0; i < 2; i++) {
      const res = await chat('auto');
      expect(res.status).toBe(429);
      expect(res.json.error.pausedKeyCount).toBe(1);
      expect(retryAfter(res)).toBeGreaterThan(280);
      expect(retryAfter(res)).toBeLessThanOrEqual(300);
    }

    // Even if the credit bench expires sooner, its expiry is not a rate-limit return time.
    db.prepare('UPDATE rate_limit_cooldowns SET expires_at_ms = ? WHERE key_id = ?').run(Date.now() + 60_000, septorKey);
    expect(retryAfter(await chat('auto'))).toBeGreaterThan(280);
  });

  it('preserves APINex daily check-in 402 as 429 provider_checkin_required', async () => {
    addKey('apinex', 'apinex-key');
    answers.set('apinex-key', APINEX_CHECKIN);

    for (let i = 0; i < 2; i++) {
      const res = await chat(apinexModel.model_id);
      expect(res.status).toBe(429);
      expect(res.json.error.code).toBe('provider_checkin_required');
      expect(res.json.error.message).toContain('https://apinex.bond/');
    }
  });

  it('does not treat a suspended-account credit bench as payment_required', async () => {
    addKey('groq', 'suspended-key');
    answers.set('suspended-key', SUSPENDED);

    const first = await chat(otherProviderModel.model_id);
    expect(first.status).toBe(429);
    const second = await chat(otherProviderModel.model_id);
    expect(second.status).toBe(429);
    expect(second.json.error.code).toBe('rate_limit_exceeded');
  });

  it('falls back to an ordinary cooldown once the request log row is pruned', async () => {
    addKey('septor', 'septor-key');
    answers.set(`septor-key:${paidModel.model_id}`, SEPTOR);

    expectPaymentRequired(await chat(paidModel.model_id), 'Septor Labs');
    getDb().prepare('DELETE FROM requests').run();
    expect((await chat(paidModel.model_id)).status).toBe(429);
  });

  it('shared-wallet 402 (HuggingFace): sibling model benched cross-platform also surfaces the triggering 402 reason', async () => {
    const hfA = seedModel('huggingface', 'hf-model-a', 6);
    const hfB = seedModel('huggingface', 'hf-model-b', 7);
    addKey('huggingface', 'hf-key');
    answers.set('hf-key', e402('HuggingFace Router API error 402: Payment required'));

    expectPaymentRequired(await chat(hfA.model_id), 'HuggingFace Router');
    const sibling = await chat(hfB.model_id);
    expectPaymentRequired(sibling, 'HuggingFace Router');
    expect(sibling.json.error.message).toContain('Payment required');
    expect(calls).toEqual([{ apiKey: 'hf-key', model: hfA.model_id }]);
  });

  it('shared-wallet 402 still surfaces 400 even when the sibling model logged an ordinary error just before', async () => {
    const db = getDb();
    db.prepare('UPDATE models SET enabled = 0').run();
    const hfA = seedModel('huggingface', 'hf-model-a', 1);
    const hfB = seedModel('huggingface', 'hf-model-b', 2);
    addKey('huggingface', 'hf-key');
    // hf-model-b first fails with an ordinary 500 (logs a non-credit error row).
    answers.set(`hf-key:${hfB.model_id}`, () => Object.assign(new Error('HuggingFace Router API error 500: Internal server error'), { status: 500 }));
    expect((await chat(hfB.model_id)).status).toBe(502);

    // Moments later hf-model-a hits 402 and benches the key across HuggingFace.
    answers.set(`hf-key:${hfA.model_id}`, e402('HuggingFace Router API error 402: Payment required'));
    expectPaymentRequired(await chat(hfA.model_id), 'HuggingFace Router');

    // Both pinned hf-model-b and auto still surface the 402 reason instead of short-circuiting on the earlier 500 row.
    expectPaymentRequired(await chat(hfB.model_id), 'HuggingFace Router');
    expectPaymentRequired(await chat('auto'), 'HuggingFace Router');
  });

  it('account suspension after an earlier single-model 402 does not misclassify an untouched sibling model as payment_required', async () => {
    const m1 = seedModel('groq', 'groq-model-1', 1);
    const m2 = seedModel('groq', 'groq-model-2', 2);
    const m3 = seedModel('groq', 'groq-model-3', 3);
    addKey('groq', 'groq-key');

    // Model 1 hits a per-route 402.
    answers.set(`groq-key:${m1.model_id}`, e402('Groq API error 402: Insufficient credits'));
    expectPaymentRequired(await chat(m1.model_id), 'Groq');

    // Immediately after, model 2 triggers an account suspension that benches the key across Groq.
    answers.set(`groq-key:${m2.model_id}`, SUSPENDED);
    expect((await chat(m2.model_id)).status).toBe(429);

    // Model 3 was never tried directly; its cross-platform bench came from the newer suspension, not model 1's older 402.
    const untouched = await chat(m3.model_id);
    expect(untouched.status).toBe(429);
    expect(untouched.json.error.code).toBe('rate_limit_exceeded');
  });

  it('unit helpers: paymentRequiredBody bounds quotes and redacts secrets; attempt cap among 402s stays retryable 502', () => {
    const bounded = paymentRequiredBody(Array.from({ length: 10 }, (_, i) => `P${i} API error 402: No credits for sk-secretkey999999`));
    expect(bounded).toMatchObject({ status: 400, type: 'permission_error', code: 'provider_payment_required' });
    expect(bounded.message).toContain('(+7 more)');
    expect(bounded.message).not.toContain('sk-secretkey999999');
    expect(bounded.retryAtMs).toBeUndefined();

    const capped = exhaustedRetryError(SEPTOR(), 1, {
      attempts: [{ platform: 'septor', modelId: 'hermes', keyOrdinal: 1, errorClass: 'out_of_credits' }],
    });
    expect(capped.status).toBe(502);
    expect(capped.retryAtMs).toBeUndefined();
  });
});
