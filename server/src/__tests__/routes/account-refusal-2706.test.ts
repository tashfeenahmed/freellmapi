import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import type { Express } from 'express';

// #2706: a provider that refuses the ACCOUNT or the PLAN with a 403 that says
// what the user has to do. It used to reach the client as a 429 `key_quota` with
// a 24 h return time. Real router, real cooldown table, real request log; only
// the provider is fake, and it answers per API key.

const answers = new Map<string, () => Error | null>();
const calls: string[] = [];
function answer(apiKey: string): void {
  calls.push(apiKey);
  const err = answers.get(apiKey)?.();
  if (err) throw err;
}
const fakeProvider = {
  name: 'fake',
  async chatCompletion(apiKey: string) {
    answer(apiKey);
    return {
      id: 'c', object: 'chat.completion', created: 0, model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content: `served by ${apiKey}` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    };
  },
  async *streamChatCompletion(apiKey: string) {
    answer(apiKey);
    yield { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: `served by ${apiKey}` }, finish_reason: null }] };
    yield { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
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
const { clearCooldownsForKey, setCooldown } = await import('../../services/ratelimit.js');
const { resetModelFailureWindows } = await import('../../lib/fallback-loop.js');

const e403 = (text: string) => () => Object.assign(new Error(text), { status: 403 });
const AION = e403('Aion Labs API error 403: Free-tier access requires a verified payment card. Add one on the Billing page of your dashboard (https://api.aionlabs.ai/app/billing/); nothing is charged. Topping up credits also verifies the account.');
const PLUS = e403('TokenReply API error 403: This model requires a Plus subscription.');
const BARE = e403('Aion Labs API error 403: Forbidden');
const RATE_LIMITED = () => Object.assign(new Error('Groq API error 429: Too many requests'), { status: 429, retryAfterMs: 5 * 60_000 });

let app: Express;
let unified: string;
let refused: { id: number; model_id: string };
let other: { id: number; model_id: string };

function addKey(platform: string, apiKey: string): number {
  const { encrypted, iv, authTag } = encrypt(apiKey);
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, ?, ?, ?, ?, 'healthy', 1)
  `).run(platform, apiKey, encrypted, iv, authTag).lastInsertRowid);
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

function expectRefusal(res: Awaited<ReturnType<typeof post>>, provider = 'Aion Labs'): void {
  expect(res.status, res.text).toBe(400);
  expect(res.json.error).toMatchObject({ type: 'permission_error', code: 'provider_account_action_required' });
  expect(res.json.error.message).toContain(`${provider} says: "`);
  expect(res.json.error.message).not.toMatch(/comes? back|free limits/);
  expect(res.json.error.retryAtMs).toBeUndefined();
  expect(res.json.error.cause).toBeUndefined();
  expect(res.headers.get('retry-after')).toBeNull();
  expect(res.headers.get('x-block-cause')).toBeNull();
}

describe('a refused account or plan reaches the client as what it is (#2706)', () => {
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
    db.prepare('UPDATE models SET enabled = 0').run();
    const pick = (platform: string) => db.prepare(
      'SELECT m.id, m.model_id FROM models m JOIN fallback_config f ON f.model_db_id = m.id WHERE m.platform = ? ORDER BY m.id LIMIT 1',
    ).get(platform) as { id: number; model_id: string };
    refused = pick('mistral');
    other = pick('groq');
    for (const [priority, m] of [refused, other].entries()) {
      db.prepare('UPDATE models SET enabled = 1, rpm_limit = NULL, rpd_limit = NULL, tpm_limit = NULL, tpd_limit = NULL WHERE id = ?').run(m.id);
      db.prepare('UPDATE fallback_config SET enabled = 1, priority = ? WHERE model_db_id = ?').run(priority + 1, m.id);
    }
  });

  it('chat: the first request and the next one, which sends nothing upstream, say the same', async () => {
    addKey('mistral', 'aion');
    answers.set('aion', AION);

    const first = await chat(refused.model_id);
    expectRefusal(first);
    expect(first.json.error.message).toContain('Free-tier access requires a verified payment card');

    const second = await chat(refused.model_id);
    expectRefusal(second);
    expect(second.json.error.message).toBe(first.json.error.message);
    expect(calls).toEqual(['aion']);
  });

  it('chat, streaming: a plain JSON error before the first byte', async () => {
    addKey('mistral', 'aion');
    answers.set('aion', AION);
    expectRefusal(await chat(refused.model_id, { stream: true }));
    expectRefusal(await chat(refused.model_id, { stream: true }));
    expect(calls).toEqual(['aion']);
  });

  it.each([false, true])('/v1/messages (stream %s): the Anthropic error envelope with permission_error', async stream => {
    addKey('mistral', 'aion');
    answers.set('aion', AION);
    for (let i = 0; i < 2; i++) {
      const res = await post('/v1/messages', { model: refused.model_id, max_tokens: 64, messages, stream });
      expectRefusal(res);
      expect(res.json.type).toBe('error');
    }
  });

  it.each([false, true])('/v1/responses (stream %s)', async stream => {
    addKey('mistral', 'aion');
    answers.set('aion', AION);
    for (let i = 0; i < 2; i++) expectRefusal(await post('/v1/responses', { model: refused.model_id, input: 'hi', stream }));
  });

  it('auto moves on, and does not come back to the refused account on the next request', async () => {
    addKey('mistral', 'aion');
    addKey('groq', 'healthy');
    answers.set('aion', AION);
    for (let i = 0; i < 2; i++) {
      const res = await chat('auto');
      expect(res.status).toBe(200);
      expect(res.json.choices[0].message.content).toBe('served by healthy');
    }
    expect(calls).toEqual(['aion', 'healthy', 'healthy']);
  });

  it('a chain with a rate limit keeps its 429, with the time of the rate limit', async () => {
    const aion = addKey('mistral', 'aion');
    addKey('groq', 'busy');
    answers.set('aion', AION);
    answers.set('busy', RATE_LIMITED);
    const retryAfter = (res: Awaited<ReturnType<typeof post>>) => Number(res.headers.get('retry-after'));

    for (let i = 0; i < 2; i++) {
      const res = await chat('auto');
      expect(res.status).toBe(429);
      expect(res.json.error.pausedKeyCount).toBe(1);
      expect(retryAfter(res)).toBeGreaterThan(280);
      expect(retryAfter(res)).toBeLessThanOrEqual(300);
    }

    // The refused bench ends first: its end still brings nothing back.
    getDb().prepare('UPDATE rate_limit_cooldowns SET expires_at_ms = ? WHERE key_id = ?').run(Date.now() + 60_000, aion);
    expect(retryAfter(await chat('auto'))).toBeGreaterThan(280);
  });

  it('several refusals: every provider is quoted', async () => {
    addKey('mistral', 'aion');
    addKey('groq', 'tokenreply');
    answers.set('aion', AION);
    answers.set('tokenreply', PLUS);
    for (let i = 0; i < 2; i++) {
      const res = await chat('auto');
      expectRefusal(res);
      expectRefusal(res, 'TokenReply');
    }
    expect(calls).toEqual(['aion', 'tokenreply']);
  });

  it('account gate: another key of the provider is another account, so it is tried at once', async () => {
    addKey('mistral', 'aion');
    addKey('mistral', 'verified');
    answers.set('aion', AION);
    for (let i = 0; i < 3; i++) expect((await chat(refused.model_id)).status).toBe(200);
    expect(calls.filter(k => k === 'aion').length).toBeLessThanOrEqual(1);
  });

  it('plan gate: never final while another key of the model has not been refused', async () => {
    const free = addKey('mistral', 'free');
    const plus = addKey('mistral', 'plus');
    answers.set('free', PLUS);
    setCooldown('mistral', refused.model_id, plus, 60_000, 'authoritative');
    const first = await chat(refused.model_id);
    expect(first.status).toBe(429);
    const second = await chat(refused.model_id);
    expect(second.status).toBe(429);
    expect(Number(second.headers.get('retry-after'))).toBeLessThanOrEqual(60);
    expect(calls).toEqual(['free']);

    clearCooldownsForKey(plus);
    expect((await chat(refused.model_id)).status).toBe(200);
    clearCooldownsForKey(free);
  });

  it('a reset of the key cooldown brings the model back before the day ends', async () => {
    const aion = addKey('mistral', 'aion');
    answers.set('aion', AION);
    expectRefusal(await chat(refused.model_id));
    answers.delete('aion'); // the user added the card
    expectRefusal(await chat(refused.model_id));
    clearCooldownsForKey(aion);
    expect((await chat(refused.model_id)).status).toBe(200);
  });

  it('a 403 without a reason keeps its 429', async () => {
    addKey('mistral', 'aion');
    answers.set('aion', BARE);
    for (let i = 0; i < 2; i++) {
      const res = await chat(refused.model_id);
      expect(res.status).toBe(429);
      expect(res.json.error.code).toBe('rate_limit_exceeded');
    }
  });

  it('reads as an ordinary cooldown once the request log no longer has the reason', async () => {
    addKey('mistral', 'aion');
    answers.set('aion', AION);
    expectRefusal(await chat(refused.model_id));
    getDb().prepare('DELETE FROM requests').run();
    expect((await chat(refused.model_id)).status).toBe(429);
  });
});
