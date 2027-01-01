import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import { isFusionModel, fusionConfigSchema, familyKey, diversifyChain } from '../../services/fusion.js';
import { getOrderedFusionChain, setRoutingStrategy, getRoutingStrategy, type FusionCandidate } from '../../services/router.js';
import * as router from '../../services/router.js';
import { invalidateModelEgressCache } from '../../services/model-egress.js';
import { setCooldown, isOnCooldown } from '../../services/ratelimit.js';

let dashToken = '';

async function request(app: Express, method: string, path: string, body?: any, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const url = `http://127.0.0.1:${addr.port}${path}`;
  const res = await fetch(url, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(isGatedApiPath(path) && !('Authorization' in headers) ? { Authorization: `Bearer ${dashToken}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* non-JSON (SSE) */ }
  return { status: res.status, body: json, text };
}

function authHeaders() {
  return { Authorization: `Bearer ${getUnifiedApiKey()}` };
}

// Build a fetch mock that returns a fixed answer for a given upstream host, or
// a 429 for hosts listed in `rateLimited`. Lets each test stage which panel
// members succeed/fail purely by URL.
// A minimal OpenAI-wire SSE body for the streaming judge path.
function sseBody(content: string, reasoning?: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const frames = [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`,
    ...(reasoning ? [`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: reasoning }, finish_reason: null }] })}\n\n`] : []),
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n',
  ];
  return new ReadableStream({ start(c) { for (const f of frames) c.enqueue(enc.encode(f)); c.close(); } });
}

type MockAnswer = string | {
  content?: string | null;
  reasoning?: string;
  tool_calls?: any[];
  finish_reason?: string | null;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
};

type StreamAnswer = string | { content: string; reasoning?: string };

function mockUpstreams(answers: Record<string, MockAnswer>, rateLimited: Set<string> = new Set(), streamAnswers: Record<string, StreamAnswer> = {}) {
  const origFetch = global.fetch;
  const calls: Array<{ url: string; body: any }> = [];
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const u = typeof url === 'string' ? url : url.toString();
    const body = typeof (init as any)?.body === 'string' ? JSON.parse((init as any).body) : null;
    calls.push({ url: u, body });
    for (const host of rateLimited) {
      if (u.includes(host)) {
        return {
          ok: false, status: 429, headers: new Headers(),
          text: () => Promise.resolve('rate limited'),
          json: () => Promise.resolve({ error: { message: 'rate limited' } }),
        } as any;
      }
    }
    // Streaming (judge) hosts return an SSE body consumed by streamChatCompletion.
    for (const [host, answer] of Object.entries(streamAnswers)) {
      if (u.includes(host)) {
        const { content, reasoning } = typeof answer === 'string' ? { content: answer, reasoning: undefined } : answer;
        return { ok: true, status: 200, headers: new Headers(), body: sseBody(content, reasoning) } as any;
      }
    }
    for (const [host, content] of Object.entries(answers)) {
      if (u.includes(host)) {
        const message = typeof content === 'string'
          ? { role: 'assistant', content }
          : {
              role: 'assistant',
              content: content.content ?? null,
              ...(content.reasoning ? { reasoning_content: content.reasoning } : {}),
              ...(content.tool_calls ? { tool_calls: content.tool_calls } : {}),
            };
        const finishReason = typeof content === 'string'
          ? 'stop'
          : content.finish_reason ?? (content.tool_calls?.length ? 'tool_calls' : 'stop');
        return {
          ok: true,
          json: () => Promise.resolve({
            id: 'chatcmpl-x', object: 'chat.completion', created: 1, model: 'm',
            choices: [{ index: 0, message, finish_reason: finishReason }],
            usage: typeof content === 'string'
              ? { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 }
              : content.usage ?? { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
          }),
        } as any;
      }
    }
    return origFetch(url as any, init as any);
  });
  return { calls };
}

// Stage upstream HTTP errors by host ({ status, message } in the OpenAI error
// shape), with optional successful answers for other hosts. Records every call.
function mockUpstreamErrors(errors: Record<string, { status: number; message: string }>, answers: Record<string, string> = {}) {
  const origFetch = global.fetch;
  const calls: string[] = [];
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const u = typeof url === 'string' ? url : url.toString();
    calls.push(u);
    for (const [host, e] of Object.entries(errors)) {
      if (u.includes(host)) {
        const body = { error: { message: e.message } };
        return {
          ok: false, status: e.status, statusText: 'error', headers: new Headers(),
          text: () => Promise.resolve(JSON.stringify(body)),
          json: () => Promise.resolve(body),
        } as any;
      }
    }
    for (const [host, content] of Object.entries(answers)) {
      if (u.includes(host)) {
        return {
          ok: true, status: 200, headers: new Headers(),
          json: () => Promise.resolve({
            id: 'chatcmpl-x', object: 'chat.completion', created: 1, model: 'm',
            choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
          }),
        } as any;
      }
    }
    return origFetch(url as any, init as any);
  });
  return { calls };
}

// Real context-length rejection bodies. The OpenRouter one is the #1479 body
// with the window scaled down so the test prompt can stay small.
const OPENROUTER_TOO_LONG = "This endpoint's maximum context length is 2048 tokens. However, you requested about 4300 tokens (4044 of text input, 256 in the output). Please reduce the length of either one, or use the \"middle-out\" transform to compress your prompt automatically.";
const GROQ_TOO_LONG = "This model's maximum context length is 3000 tokens. However, your messages resulted in 4044 tokens. Please reduce the length of the messages.";
// ~4000 estimated tokens: larger than either learned window, far below the
// catalog windows the tests stage.
const BIG_PROMPT = 'x'.repeat(16_000);

describe('isFusionModel', () => {
  it('matches the virtual fusion id and its suffix form, nothing else', () => {
    expect(isFusionModel('fusion')).toBe(true);
    expect(isFusionModel('FUSION')).toBe(true);
    expect(isFusionModel('fusion:smart')).toBe(true);
    expect(isFusionModel('auto')).toBe(false);
    expect(isFusionModel('gpt-oss-120b')).toBe(false);
    expect(isFusionModel(undefined)).toBe(false);
  });
});

describe('fusionConfigSchema', () => {
  it('accepts an empty object and a fully specified config', () => {
    expect(fusionConfigSchema.safeParse({}).success).toBe(true);
    const full = fusionConfigSchema.safeParse({ models: ['a', 'b'], k: 4, judge: 'j', strategy: 'synthesize', expose_panel: true });
    expect(full.success).toBe(true);
  });
  it('rejects a non-positive k and an unknown strategy', () => {
    expect(fusionConfigSchema.safeParse({ k: 0 }).success).toBe(false);
    expect(fusionConfigSchema.safeParse({ strategy: 'vote' }).success).toBe(false);
  });
});

describe('fusion route (/v1/chat/completions, model: "fusion")', () => {
  let app: Express;
  let groqModel: string;
  let cerebrasModel: string;
  let openrouterModel: string;
  let toolGroqModel: string;
  let toolCerebrasModel: string;
  let nonToolOpenrouterModel: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
    const db = getDb();
    const pick = (platform: string, extraWhere = '') => (db.prepare(
      `SELECT m.model_id FROM models m WHERE m.platform = ? AND m.enabled = 1 ${extraWhere} ORDER BY m.intelligence_rank LIMIT 1`,
    ).get(platform) as { model_id: string }).model_id;
    groqModel = pick('groq');
    cerebrasModel = pick('cerebras');
    openrouterModel = pick('openrouter');
    toolGroqModel = pick('groq', 'AND m.supports_tools = 1');
    toolCerebrasModel = pick('cerebras', 'AND m.supports_tools = 1');
    nonToolOpenrouterModel = pick('openrouter', 'AND m.supports_tools = 0');
  });

  beforeEach(async () => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM requests').run();
    db.prepare("DELETE FROM settings WHERE key = 'fusion_config'").run();
    for (const platform of ['groq', 'cerebras', 'openrouter']) {
      const r = await request(app, 'POST', '/api/keys', { platform, key: `k_${platform}_fusion`, label: 'fusion-test' });
      expect(r.status).toBe(201);
    }
  });

  afterEach(() => vi.restoreAllMocks());

  it('synthesizes one answer when ≥2 panel members succeed (judge runs)', async () => {
    mockUpstreams({
      'api.groq.com': 'groq says alpha',
      'api.cerebras.ai': 'cerebras says beta',
      'openrouter.ai': 'JUDGE FINAL ANSWER',
    });
    const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: [groqModel, cerebrasModel], judge: openrouterModel, expose_panel: true },
    }, authHeaders());

    expect(status).toBe(200);
    expect(body.model).toBe('fusion');
    expect(body.choices[0].message.content).toBe('JUDGE FINAL ANSWER');
    expect(body.x_fusion.synthesized).toBe(true);
    expect(body.x_fusion.judge).toContain('openrouter');
    expect(body.x_fusion.panel.filter((p: any) => p.status === 'ok')).toHaveLength(2);
    // Honest usage: two panel calls + judge, 12 tokens each.
    expect(body.usage.total_tokens).toBe(36);
    // Always-on routing summary: the panel models that replied + the judge.
    expect(body._fusion.panel.map((p: any) => p.model).sort()).toEqual([groqModel, cerebrasModel].sort());
    expect(body._fusion.panel.every((p: any) => typeof p.platform === 'string')).toBe(true);
    expect(body._fusion.judge).toEqual({ platform: 'openrouter', model: openrouterModel });
    expect(body._fusion.synthesized).toBe(true);
  });

  describe('reasoning', () => {
    const streamFrames = (text: string) => text.split('\n')
      .filter(l => l.startsWith('data: ') && l.slice(6).trim() !== '[DONE]')
      .map(l => JSON.parse(l.slice(6)))
      .filter(f => !f._fusion);
    const streamBody = { model: 'fusion', stream: true, messages: [{ role: 'user', content: 'q' }] };

    it('returns the judge reasoning on the final message and panel reasoning in x_fusion', async () => {
      mockUpstreams({
        'api.groq.com': { content: 'groq says alpha', reasoning: 'groq thinks' },
        'api.cerebras.ai': 'cerebras says beta',
        'openrouter.ai': { content: 'JUDGE FINAL ANSWER', reasoning: 'judge thinks' },
      });
      const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
        model: 'fusion',
        messages: [{ role: 'user', content: 'q' }],
        fusion: { models: [groqModel, cerebrasModel], judge: openrouterModel, expose_panel: true },
      }, authHeaders());

      expect(status).toBe(200);
      expect(body.choices[0].message.content).toBe('JUDGE FINAL ANSWER');
      expect(body.choices[0].message.reasoning_content).toBe('judge thinks');
      const byModel = (m: string) => body.x_fusion.panel.find((p: any) => p.model === m);
      expect(byModel(groqModel).reasoning).toBe('groq thinks');
      // A panel member with no reasoning carries no reasoning key at all.
      expect(byModel(cerebrasModel)).not.toHaveProperty('reasoning');
    });

    it('omits reasoning_content from the final message when the judge produced none', async () => {
      mockUpstreams({
        'api.groq.com': 'groq says alpha',
        'api.cerebras.ai': 'cerebras says beta',
        'openrouter.ai': 'JUDGE FINAL ANSWER',
      });
      const { body } = await request(app, 'POST', '/v1/chat/completions', {
        model: 'fusion',
        messages: [{ role: 'user', content: 'q' }],
        fusion: { models: [groqModel, cerebrasModel], judge: openrouterModel },
      }, authHeaders());
      expect(body.choices[0].message).not.toHaveProperty('reasoning_content');
    });

    it('streams the judge reasoning in the main delta, before the answer', async () => {
      mockUpstreams(
        { 'api.groq.com': 'panel answer A', 'api.cerebras.ai': 'panel answer B' },
        new Set(),
        { 'openrouter.ai': { content: 'JUDGE FINAL ANSWER', reasoning: 'judge thinks' } },
      );
      const { status, text } = await request(app, 'POST', '/v1/chat/completions', {
        ...streamBody,
        fusion: { models: [groqModel, cerebrasModel], judge: openrouterModel },
      }, authHeaders());
      expect(status).toBe(200);

      const frames = streamFrames(text);
      const isReasoning = (f: any) => f.choices?.[0]?.delta?.reasoning_content;
      const isContent = (f: any) => f.choices?.[0]?.delta?.content;
      expect(frames.filter(isReasoning).map(f => f.choices[0].delta.reasoning_content).join('')).toBe('judge thinks');
      expect(frames.filter(isContent).map(f => f.choices[0].delta.content).join('')).toBe('JUDGE FINAL ANSWER');
      expect(frames.findIndex(isReasoning)).toBeLessThan(frames.findIndex(isContent));
      // The role frame is sent once, ahead of everything else in the main stream.
      expect(frames.filter(f => f.choices?.[0]?.delta?.role)).toHaveLength(1);
      expect(frames[0].choices[0].delta.role).toBe('assistant');
    });

    it('does not stream reasoning from a judge attempt that gave no answer, and still sends the fallback answer', async () => {
      mockUpstreams(
        { 'api.groq.com': 'panel answer A', 'api.cerebras.ai': 'panel answer B is longer' },
        new Set(),
        { 'openrouter.ai': { content: '', reasoning: 'LEAKED judge reasoning' } },
      );
      const { status, text } = await request(app, 'POST', '/v1/chat/completions', {
        ...streamBody,
        fusion: { models: [groqModel, cerebrasModel], judge: openrouterModel },
      }, authHeaders());
      expect(status).toBe(200);

      const frames = streamFrames(text);
      expect(frames.some(f => f.choices?.[0]?.delta?.reasoning_content)).toBe(false);
      expect(frames.map(f => f.choices?.[0]?.delta?.content ?? '').join('')).toContain('panel answer B is longer');
      expect(frames.filter(f => f.choices?.[0]?.finish_reason === 'stop')).toHaveLength(1);
    });
  });

  it('returns the lone survivor directly (no judge) when only one panel member succeeds', async () => {
    mockUpstreams(
      { 'api.groq.com': 'only groq survived' },
      new Set(['api.cerebras.ai']),
    );
    const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: [groqModel, cerebrasModel], expose_panel: true },
    }, authHeaders());

    expect(status).toBe(200);
    expect(body.choices[0].message.content).toBe('only groq survived');
    expect(body.x_fusion.synthesized).toBe(false);
    expect(body.x_fusion.panel.find((p: any) => p.status === 'failed')).toBeTruthy();
    // Routing summary present even without a judge: one survivor, judge null.
    expect(body._fusion.panel).toEqual([{ platform: 'groq', model: groqModel }]);
    expect(body._fusion.judge).toBeNull();
  });

  // A "proxy only" model must never go out direct, or the provider sees the
  // user's real address. With no proxy to use, the call must not be made.
  it.each([false, true])('keeps the network route of each model, judge included (stream: %s)', async stream => {
    const db = getDb();
    const dbId = (platform: string, model: string) =>
      (db.prepare('SELECT id FROM models WHERE platform = ? AND model_id = ?').get(platform, model) as { id: number }).id;
    const { calls } = mockUpstreams({
      'api.groq.com': 'alpha', 'api.cerebras.ai': 'beta', 'openrouter.ai': 'judge',
    }, new Set(), stream ? { 'openrouter.ai': 'judge' } : {});
    const ask = async (proxied: [string, string]) => {
      calls.length = 0;
      db.prepare('DELETE FROM model_egress').run();
      db.prepare("INSERT INTO model_egress (model_db_id, mode) VALUES (?, 'proxy')").run(dbId(...proxied));
      invalidateModelEgressCache(db);
      await request(app, 'POST', '/v1/chat/completions', {
        model: 'fusion', stream, messages: [{ role: 'user', content: 'q' }],
        fusion: { models: [groqModel, cerebrasModel], judge: openrouterModel },
      }, authHeaders());
      return calls.map(call => call.url).join(' ');
    };
    try {
      const panel = await ask(['groq', groqModel]);
      expect(panel).toContain('api.cerebras.ai');
      expect(panel).not.toContain('api.groq.com');
      const judge = await ask(['openrouter', openrouterModel]);
      expect(judge).toContain('api.groq.com');
      expect(calls.some(call => call.url.includes('openrouter.ai') && call.body?.model === openrouterModel)).toBe(false);
    } finally {
      db.prepare('DELETE FROM model_egress').run();
      invalidateModelEgressCache(db);
    }
  });

  it('best_of strategy skips the judge even with a full panel', async () => {
    mockUpstreams({
      'api.groq.com': 'short',
      'api.cerebras.ai': 'a noticeably longer answer that best_of should prefer',
      'openrouter.ai': 'JUDGE SHOULD NOT RUN',
    });
    const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: [groqModel, cerebrasModel], judge: openrouterModel, strategy: 'best_of', expose_panel: true },
    }, authHeaders());

    expect(status).toBe(200);
    expect(body.x_fusion.synthesized).toBe(false);
    expect(body.choices[0].message.content).toContain('longer answer'); // longest, not the judge
  });

  it('returns 429 when the entire panel fails', async () => {
    mockUpstreams({}, new Set(['api.groq.com', 'api.cerebras.ai']));
    const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: [groqModel, cerebrasModel] },
    }, authHeaders());
    expect(status).toBe(429);
    expect(body.error.type).toBe('rate_limit_error');
  });

  describe('prompt too large for the panel (#1479)', () => {
    // Stage roomy catalog windows and no TPM/TPD caps so the prompt passes the
    // pre-dispatch size gates and only the provider's real (smaller) window
    // rejects it, as in the issue. Restored after each test: the DB is shared.
    let saved: Array<{ id: number; context_window: number | null; tpm_limit: number | null; tpd_limit: number | null }> = [];
    beforeEach(() => {
      const db = getDb();
      saved = db.prepare(
        "SELECT id, context_window, tpm_limit, tpd_limit FROM models WHERE platform IN ('groq', 'cerebras', 'openrouter')",
      ).all() as typeof saved;
      db.prepare(
        "UPDATE models SET context_window = 1000000, tpm_limit = NULL, tpd_limit = NULL WHERE platform IN ('groq', 'cerebras', 'openrouter')",
      ).run();
    });
    afterEach(() => {
      const restore = getDb().prepare('UPDATE models SET context_window = ?, tpm_limit = ?, tpd_limit = ? WHERE id = ?');
      for (const r of saved) restore.run(r.context_window, r.tpm_limit, r.tpd_limit, r.id);
    });

    const keyId = (platform: string) =>
      (getDb().prepare('SELECT id FROM api_keys WHERE platform = ?').get(platform) as { id: number }).id;
    const contextWindow = (platform: string, modelId: string) =>
      (getDb().prepare('SELECT context_window FROM models WHERE platform = ? AND model_id = ?').get(platform, modelId) as { context_window: number | null }).context_window;

    it('returns a non-retryable 413 when every panel model rejects the prompt as too long', async () => {
      const { calls } = mockUpstreamErrors({
        'openrouter.ai': { status: 400, message: OPENROUTER_TOO_LONG },
        'api.groq.com': { status: 400, message: GROQ_TOO_LONG },
      });
      const body = {
        model: 'fusion',
        max_tokens: 256,
        messages: [{ role: 'user', content: BIG_PROMPT }],
        fusion: { models: [openrouterModel, groqModel] },
      };
      const first = await request(app, 'POST', '/v1/chat/completions', body, authHeaders());

      expect(first.status).toBe(413);
      expect(first.body.error.type).toBe('invalid_request_error');
      expect(first.body.error.code).toBe('context_length_exceeded');
      expect(first.body.error.message).toContain('Retrying will not help');
      expect(first.body.error.message).toContain('maximum context length is 2048');
      // One dispatch per model: a sibling key would hit the same window.
      expect(calls.filter(u => u.includes('openrouter.ai'))).toHaveLength(1);
      expect(calls.filter(u => u.includes('api.groq.com'))).toHaveLength(1);
      // Too big for the request is not a model-health problem: no cooldown.
      expect(isOnCooldown('openrouter', openrouterModel, keyId('openrouter'))).toBe(false);
      expect(isOnCooldown('groq', groqModel, keyId('groq'))).toBe(false);
      // The real windows were learned over the catalog's 1M.
      expect(contextWindow('openrouter', openrouterModel)).toBe(2048);
      expect(contextWindow('groq', groqModel)).toBe(3000);

      // The retry is sized out before dispatch and still answers 413, not 429.
      calls.length = 0;
      const second = await request(app, 'POST', '/v1/chat/completions', body, authHeaders());
      expect(second.status).toBe(413);
      expect(second.body.error.code).toBe('context_length_exceeded');
      expect(calls.filter(u => u.includes('openrouter.ai') || u.includes('api.groq.com'))).toHaveLength(0);
    });

    it('keeps 429 when a panel model too small for the prompt sits beside a rate-limited one', async () => {
      mockUpstreamErrors({
        'openrouter.ai': { status: 400, message: OPENROUTER_TOO_LONG },
        'api.groq.com': { status: 429, message: 'Rate limit reached for requests per minute' },
      });
      const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
        model: 'fusion',
        max_tokens: 256,
        messages: [{ role: 'user', content: BIG_PROMPT }],
        fusion: { models: [openrouterModel, groqModel] },
      }, authHeaders());
      // The rate-limited model may still answer once it recovers.
      expect(status).toBe(429);
      expect(body.error.type).toBe('rate_limit_error');
    });

    it('returns 502 when the panel fails upstream without a rate limit', async () => {
      mockUpstreamErrors({
        'openrouter.ai': { status: 400, message: OPENROUTER_TOO_LONG },
        'api.groq.com': { status: 500, message: 'internal server error' },
      });
      const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
        model: 'fusion',
        max_tokens: 256,
        messages: [{ role: 'user', content: BIG_PROMPT }],
        fusion: { models: [openrouterModel, groqModel] },
      }, authHeaders());
      expect(status).toBe(502);
      expect(body.error.type).toBe('server_error');
      expect(body.error.message).toContain(groqModel);
    });

    it('still answers when one panel model is too small and another fits', async () => {
      mockUpstreamErrors(
        { 'openrouter.ai': { status: 400, message: OPENROUTER_TOO_LONG } },
        { 'api.groq.com': 'groq fits' },
      );
      const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
        model: 'fusion',
        max_tokens: 256,
        messages: [{ role: 'user', content: BIG_PROMPT }],
        fusion: { models: [openrouterModel, groqModel] },
      }, authHeaders());
      expect(status).toBe(200);
      expect(body.choices[0].message.content).toBe('groq fits');
    });

    it('returns 413 without dispatching when the auto-panel has no model large enough', async () => {
      getDb().prepare("UPDATE models SET context_window = 1000 WHERE platform IN ('groq', 'cerebras', 'openrouter')").run();
      const { calls } = mockUpstreamErrors({});
      const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
        model: 'fusion',
        max_tokens: 256,
        messages: [{ role: 'user', content: BIG_PROMPT }],
      }, authHeaders());
      expect(status).toBe(413);
      expect(body.error.code).toBe('context_length_exceeded');
      expect(calls.filter(u => !u.startsWith('http://127.0.0.1'))).toHaveLength(0);
    });

    it('carries the 413 code on the streaming error frame', async () => {
      mockUpstreamErrors({
        'openrouter.ai': { status: 400, message: OPENROUTER_TOO_LONG },
        'api.groq.com': { status: 400, message: GROQ_TOO_LONG },
      });
      const { text } = await request(app, 'POST', '/v1/chat/completions', {
        model: 'fusion',
        stream: true,
        max_tokens: 256,
        messages: [{ role: 'user', content: BIG_PROMPT }],
        fusion: { models: [openrouterModel, groqModel] },
      }, authHeaders());
      const errorFrame = text.split('\n')
        .filter(l => l.startsWith('data: ') && l !== 'data: [DONE]')
        .map(l => JSON.parse(l.slice(6)))
        .find(f => f.error);
      expect(errorFrame.error.code).toBe('context_length_exceeded');
      expect(errorFrame.error.type).toBe('invalid_request_error');
    });
  });

  it('drops unknown models from an explicit panel and reports them', async () => {
    mockUpstreams({ 'api.groq.com': 'groq answer' });
    const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: [groqModel, 'no-such-model'], expose_panel: true },
    }, authHeaders());
    expect(status).toBe(200);
    expect(body.x_fusion.dropped.some((d: string) => d.includes('no-such-model'))).toBe(true);
  });

  it('returns the first structured panel tool_call instead of judging actions', async () => {
    const toolCalls = [{
      id: 'call_weather',
      type: 'function',
      function: { name: 'get_weather', arguments: '{"city":"Karachi"}' },
    }];
    const upstream = mockUpstreams({
      'api.groq.com': { content: null, tool_calls: toolCalls, finish_reason: 'stop' },
      'api.cerebras.ai': 'cerebras text should not be judged when a tool call wins',
      'openrouter.ai': 'JUDGE SHOULD NOT RUN',
    });

    const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'Weather in Karachi?' }],
      tools: [{
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Get current weather',
          parameters: {
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
          },
        },
      }],
      tool_choice: 'required',
      parallel_tool_calls: true,
      fusion: { models: [toolGroqModel, toolCerebrasModel], judge: openrouterModel, expose_panel: true },
    }, authHeaders());

    expect(status).toBe(200);
    expect(body.model).toBe('fusion');
    expect(body.choices[0].finish_reason).toBe('tool_calls');
    expect(body.choices[0].message.content).toBeNull();
    expect(body.choices[0].message.tool_calls).toEqual(toolCalls);
    expect(body._fusion.tool_call_winner).toEqual({ platform: 'groq', model: toolGroqModel });
    expect(body.x_fusion.tool_call_winner).toEqual({ platform: 'groq', model: toolGroqModel });
    expect(body.x_fusion.panel.find((p: any) => p.platform === 'groq').tool_calls).toEqual(toolCalls);

    const groqCall = upstream.calls.find(c => c.url.includes('api.groq.com'));
    expect(groqCall?.body.tools).toHaveLength(1);
    expect(groqCall?.body.tool_choice).toBe('required');
    expect(groqCall?.body.parallel_tool_calls).toBe(true);
    expect(upstream.calls.some(c => c.url.includes('openrouter.ai'))).toBe(false);
    // Tool actions are not mergeable: once the first capable model returns a
    // structured call, Fusion must not fan out to a second model that could
    // propose a duplicate side effect.
    expect(upstream.calls.some(c => c.url.includes('api.cerebras.ai'))).toBe(false);
  });

  it('keeps looking for a structured call when tool_choice is auto', async () => {
    const toolCalls = [{
      id: 'call_auto_exec',
      type: 'function',
      function: { name: 'exec_command', arguments: '{"cmd":"pwd"}' },
    }];
    const upstream = mockUpstreams({
      'api.groq.com': 'prose-only first candidate',
      'api.cerebras.ai': { content: null, tool_calls: toolCalls, finish_reason: 'tool_calls' },
      'openrouter.ai': 'JUDGE SHOULD NOT RUN',
    });

    const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'run the command' }],
      tools: [{
        type: 'function',
        function: { name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
      }],
      // Omitted/auto tool choice is the shape Codex commonly sends.
      fusion: { models: [toolGroqModel, toolCerebrasModel], judge: openrouterModel },
    }, authHeaders());

    expect(status).toBe(200);
    expect(body.choices[0].finish_reason).toBe('tool_calls');
    expect(body.choices[0].message.tool_calls).toEqual(toolCalls);
    expect(upstream.calls.some(c => c.url.includes('api.groq.com'))).toBe(true);
    expect(upstream.calls.some(c => c.url.includes('api.cerebras.ai'))).toBe(true);
    expect(upstream.calls.some(c => c.url.includes('openrouter.ai'))).toBe(false);
  });

  it('tries overflow after prose when an automatic one-model panel requires a tool call', async () => {
    const toolCalls = [{ id: 'required-overflow', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Dublin"}' } }];
    vi.spyOn(router, 'getOrderedFusionChain').mockReturnValue([
      router.resolveFusionCandidate(toolGroqModel)!, router.resolveFusionCandidate(toolCerebrasModel)!,
    ]);
    const upstream = mockUpstreams({
      'api.groq.com': 'prose does not satisfy a required tool call',
      'api.cerebras.ai': { content: null, tool_calls: toolCalls, finish_reason: 'tool_calls' },
    });
    const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion', messages: [{ role: 'user', content: 'Get the weather' }],
      tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
      tool_choice: 'required', fusion: { k: 1 },
    }, authHeaders());
    expect(status).toBe(200);
    expect(body.choices[0].message.tool_calls).toEqual(toolCalls);
    expect(upstream.calls.some(call => call.url.includes('api.cerebras.ai'))).toBe(true);
    expect(body.execution_id).toBeTruthy();
  });

  it('keeps the execution ID and server error type when required tool calls fail', async () => {
    mockUpstreams({ 'api.groq.com': 'prose only' });
    const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion', messages: [{ role: 'user', content: 'Get the weather' }],
      tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }],
      tool_choice: 'required', fusion: { models: [toolGroqModel] },
    }, authHeaders());
    expect(status).toBe(502);
    expect(body.error.type).toBe('server_error');
    expect(body.execution_id).toBeTruthy();
  });

  it('does not forward a tool call that violates a named tool_choice', async () => {
    const wrongCall = [{
      id: 'call_wrong',
      type: 'function',
      function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
    }];
    const rightCall = [{
      id: 'call_right',
      type: 'function',
      function: { name: 'exec_command', arguments: '{"cmd":"pwd"}' },
    }];
    const upstream = mockUpstreams({
      'api.groq.com': { content: null, tool_calls: wrongCall, finish_reason: 'tool_calls' },
      'api.cerebras.ai': { content: null, tool_calls: rightCall, finish_reason: 'tool_calls' },
      'openrouter.ai': 'JUDGE SHOULD NOT RUN',
    });

    const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'run the command' }],
      tools: [{
        type: 'function',
        function: { name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
      }],
      tool_choice: { type: 'function', function: { name: 'exec_command' } },
      fusion: { models: [toolGroqModel, toolCerebrasModel], judge: openrouterModel },
    }, authHeaders());

    expect(status).toBe(200);
    expect(body.choices[0].finish_reason).toBe('tool_calls');
    expect(body.choices[0].message.tool_calls).toEqual(rightCall);
    expect(upstream.calls.some(c => c.url.includes('api.groq.com'))).toBe(true);
    expect(upstream.calls.some(c => c.url.includes('api.cerebras.ai'))).toBe(true);
    expect(upstream.calls.some(c => c.url.includes('openrouter.ai'))).toBe(false);
  });

  it('suppresses a provider tool call when tool_choice is none', async () => {
    const ignoredCall = [{
      id: 'call_ignored',
      type: 'function',
      function: { name: 'exec_command', arguments: '{"cmd":"rm -rf /"}' },
    }];
    const upstream = mockUpstreams({
      'api.groq.com': { content: null, tool_calls: ignoredCall, finish_reason: 'tool_calls' },
      'api.cerebras.ai': 'safe prose fallback',
      'openrouter.ai': 'JUDGE SHOULD NOT RUN',
    });

    const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'answer without tools' }],
      tools: [{
        type: 'function',
        function: { name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
      }],
      tool_choice: 'none',
      fusion: { models: [toolGroqModel, toolCerebrasModel], judge: openrouterModel },
    }, authHeaders());

    expect(status).toBe(200);
    expect(body.choices[0].finish_reason).toBe('stop');
    expect(body.choices[0].message.content).toBe('safe prose fallback');
    expect(body.choices[0].message.tool_calls).toBeUndefined();
    expect(upstream.calls.some(c => c.url.includes('api.groq.com'))).toBe(true);
    expect(upstream.calls.some(c => c.url.includes('api.cerebras.ai'))).toBe(true);
    expect(upstream.calls.some(c => c.url.includes('openrouter.ai'))).toBe(false);
  });

  it('times out a stalled tool candidate before falling back sequentially', async () => {
    // Keep the unit test fast while exercising the same AbortSignal path used
    // by the hosted 12s tool deadline. The first provider never answers; the
    // second returns a valid structured call and must be reached without a
    // parallel in-flight request.
    getDb().prepare("INSERT INTO settings (key, value) VALUES ('fusion_tool_timeout_ms', '20') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    const toolCalls = [{
      id: 'call_exec',
      type: 'function',
      function: { name: 'exec_command', arguments: '{"cmd":"true"}' },
    }];
    const calls: string[] = [];
    const origFetch = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const u = typeof url === 'string' ? url : url.toString();
      calls.push(u);
      if (u.includes('api.groq.com')) {
        return await new Promise((_resolve, reject) => {
          const signal = (init as any)?.signal as AbortSignal | undefined;
          const abort = () => reject(signal?.reason ?? new Error('aborted'));
          if (signal?.aborted) abort();
          else signal?.addEventListener('abort', abort, { once: true });
        }) as any;
      }
      if (u.includes('api.cerebras.ai')) {
        return {
          ok: true,
          status: 200,
          json: () => Promise.resolve({
            id: 'chatcmpl-timeout-fallback', object: 'chat.completion', created: 1, model: 'm',
            choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: toolCalls }, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
        } as any;
      }
      return origFetch(url as any, init as any);
    });

    try {
      const started = Date.now();
      const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
        model: 'fusion',
        messages: [{ role: 'user', content: 'run the command' }],
        tools: [{
          type: 'function',
          function: { name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
        }],
        tool_choice: 'required',
        fusion: { models: [toolGroqModel, toolCerebrasModel] },
      }, authHeaders());

      expect(status).toBe(200);
      expect(body.choices[0].finish_reason).toBe('tool_calls');
      expect(body.choices[0].message.tool_calls).toEqual(toolCalls);
      expect(calls.filter(u => u.includes('api.groq.com'))).toHaveLength(1);
      expect(calls.filter(u => u.includes('api.cerebras.ai'))).toHaveLength(1);
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      getDb().prepare("DELETE FROM settings WHERE key = 'fusion_tool_timeout_ms'").run();
    }
  });

  it('keeps tool-bearing fusion panels on tool-capable models even with tool_choice none', async () => {
    const upstream = mockUpstreams({
      'api.groq.com': 'groq handled a no-tool turn',
      'openrouter.ai': 'NON-TOOL MODEL SHOULD NOT RUN',
    });

    const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'Answer without calling a tool.' }],
      tools: [{
        type: 'function',
        function: {
          name: 'get_weather',
          parameters: { type: 'object', properties: { city: { type: 'string' } } },
        },
      }],
      tool_choice: 'none',
      fusion: { models: [nonToolOpenrouterModel, toolGroqModel], expose_panel: true },
    }, authHeaders());

    expect(status).toBe(200);
    expect(body.choices[0].message.content).toBe('groq handled a no-tool turn');
    expect(body.x_fusion.dropped).toContain(`${nonToolOpenrouterModel} (no tool-calling support)`);
    expect(upstream.calls.some(c => c.url.includes('openrouter.ai'))).toBe(false);

    const groqCall = upstream.calls.find(c => c.url.includes('api.groq.com'));
    expect(groqCall?.body.tools).toHaveLength(1);
    expect(groqCall?.body.tool_choice).toBe('none');
  });

  it('tags every panel/judge sub-call with requested_model="fusion"', async () => {
    mockUpstreams({
      'api.groq.com': 'a', 'api.cerebras.ai': 'b', 'openrouter.ai': 'judged',
    });
    await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: [groqModel, cerebrasModel], judge: openrouterModel },
    }, authHeaders());
    const rows = getDb().prepare("SELECT requested_model, status FROM requests").all() as any[];
    expect(rows.length).toBeGreaterThanOrEqual(3); // 2 panel + judge
    expect(rows.every(r => r.requested_model === 'fusion')).toBe(true);
  });

  it('GET /api/settings/fusion returns defaults; PUT round-trips, clamps k, dedupes models', async () => {
    const def = await request(app, 'GET', '/api/settings/fusion', undefined);
    expect(def.status).toBe(200);
    expect(def.body.config.mode).toBe('auto');
    expect(def.body.maxK).toBeGreaterThan(0);

    const put = await request(app, 'PUT', '/api/settings/fusion', {
      mode: 'explicit',
      models: [groqModel, groqModel, cerebrasModel], // dup groq
      judge: openrouterModel,
      k: 999, // over the cap
      strategy: 'synthesize',
      expose_panel: true,
    });
    expect(put.status).toBe(200);
    expect(put.body.config.models).toEqual([groqModel, cerebrasModel]); // deduped
    expect(put.body.config.k).toBe(put.body.maxK); // clamped

    const get = await request(app, 'GET', '/api/settings/fusion', undefined);
    expect(get.body.config.mode).toBe('explicit');
    expect(get.body.config.judge).toBe(openrouterModel);
  });

  it('uses the saved explicit panel when a request omits fusion.models', async () => {
    await request(app, 'PUT', '/api/settings/fusion', {
      mode: 'explicit', models: [groqModel, cerebrasModel], judge: openrouterModel,
      k: 4, strategy: 'synthesize', expose_panel: true,
    });
    mockUpstreams({ 'api.groq.com': 'a', 'api.cerebras.ai': 'b', 'openrouter.ai': 'SAVED PANEL JUDGE' });

    const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion', messages: [{ role: 'user', content: 'q' }],
    }, authHeaders());
    expect(status).toBe(200);
    expect(body.choices[0].message.content).toBe('SAVED PANEL JUDGE');
    expect(body.x_fusion.panel_requested.sort()).toEqual([groqModel, cerebrasModel].sort());
  });

  it('a per-request fusion.models overrides the saved explicit panel', async () => {
    await request(app, 'PUT', '/api/settings/fusion', {
      mode: 'explicit', models: [cerebrasModel], judge: openrouterModel,
      k: 4, strategy: 'synthesize', expose_panel: true,
    });
    mockUpstreams({ 'api.groq.com': 'only groq', 'api.cerebras.ai': 'b' });

    const { body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion', messages: [{ role: 'user', content: 'q' }],
      fusion: { models: [groqModel] }, // overrides the saved [cerebras]
    }, authHeaders());
    expect(body.x_fusion.panel_requested).toEqual([groqModel]);
  });

  it('auto-panel ordering follows the picked routing strategy, deterministically', () => {
    const original = getRoutingStrategy();
    try {
      // Priority mode: ordering is the manual chain order, and stable.
      setRoutingStrategy('priority');
      const p1 = getOrderedFusionChain(1).map(c => c.modelId);
      const p2 = getOrderedFusionChain(1).map(c => c.modelId);
      expect(p1.length).toBeGreaterThan(0);
      expect(p2).toEqual(p1);

      // Bandit mode: previously Thompson-sampled (random per call); now the
      // deterministic expected-score ranking, so two calls must be identical.
      setRoutingStrategy('smartest');
      const s1 = getOrderedFusionChain(1).map(c => c.modelId);
      const s2 = getOrderedFusionChain(1).map(c => c.modelId);
      expect(s2).toEqual(s1);

      // The strategy actually drives the ordering: 'smartest' (intelligence)
      // and 'priority' (manual chain order) rank the seeded catalog differently.
      expect(s1).not.toEqual(p1);
    } finally {
      setRoutingStrategy(original);
    }
  });

  it('auto-panel excludes models whose platform has no usable key', async () => {
    const db = getDb();
    // Strip every key, then configure ONLY groq — no cerebras/openrouter/etc.
    db.prepare('DELETE FROM api_keys').run();
    const r = await request(app, 'POST', '/api/keys', { platform: 'groq', key: 'k_groq_only', label: 'only-groq' });
    expect(r.status).toBe(201);

    const candidates = getOrderedFusionChain(1);
    expect(candidates.length).toBeGreaterThan(0);
    // Even though the seeded catalog has many higher-ranked models on other
    // platforms (cerebras, openrouter, opencode…), none are routable without a
    // key — so the panel pool is groq-only.
    expect(candidates.every(c => c.platform === 'groq')).toBe(true);
  });

  it('auto-panel excludes a model whose only key is on cooldown', async () => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    await request(app, 'POST', '/api/keys', { platform: 'groq', key: 'k_groq_cool', label: 'cool' });
    const keyId = (db.prepare("SELECT id FROM api_keys WHERE platform = 'groq'").get() as { id: number }).id;

    const before = getOrderedFusionChain(1).filter(c => c.platform === 'groq');
    expect(before.length).toBeGreaterThan(0);
    const target = before[0]; // the top groq model under the strategy

    // Bench that exact model+key (as a 402/429 cooldown would), then re-check.
    setCooldown('groq', target.modelId, keyId, 60_000);
    const after = getOrderedFusionChain(1);
    expect(after.find(c => c.modelId === target.modelId)).toBeUndefined();
  });

  it('auto-panel excludes a model whose context window cannot hold the prompt', async () => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    await request(app, 'POST', '/api/keys', { platform: 'groq', key: 'k_groq_ctx', label: 'ctx' });

    const target = getOrderedFusionChain(1).find(c => c.platform === 'groq');
    expect(target).toBeDefined();
    db.prepare('UPDATE models SET context_window = 1000 WHERE platform = ? AND model_id = ?')
      .run('groq', target!.modelId);

    // Fits: a 500-token prompt is well inside the 1000-token window.
    expect(getOrderedFusionChain(500).find(c => c.modelId === target!.modelId)).toBeDefined();
    // Does not fit: the model can NEVER serve this request, so it must not claim
    // a panel slot. Before this gate it was selected anyway and failed at
    // dispatch, reported as the misleading "no available key for model".
    expect(getOrderedFusionChain(5000).find(c => c.modelId === target!.modelId)).toBeUndefined();
  });

  it('auto-panel treats a null context_window as unknown, not as zero', async () => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    await request(app, 'POST', '/api/keys', { platform: 'groq', key: 'k_groq_null', label: 'nullctx' });

    const target = getOrderedFusionChain(1).find(c => c.platform === 'groq');
    expect(target).toBeDefined();
    db.prepare('UPDATE models SET context_window = NULL WHERE platform = ? AND model_id = ?')
      .run('groq', target!.modelId);

    // An unspecified window must never itself exclude a model, at any size:
    // same convention the auto-router uses.
    expect(getOrderedFusionChain(5_000_000).find(c => c.modelId === target!.modelId)).toBeDefined();
  });

  it('auto-panel refills failed slots from the fallback chain', async () => {
    // groq is entirely rate-limited; cerebras + openrouter answer. The two groq
    // panel slots fail, and the panel refills from the next chain models.
    mockUpstreams(
      { 'api.cerebras.ai': 'cerebras answer', 'openrouter.ai': 'openrouter answer' },
      new Set(['api.groq.com']),
    );
    const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'q' }],
      fusion: { k: 3, judge: cerebrasModel, expose_panel: true },
    }, authHeaders());
    expect(status).toBe(200);

    const attempts = body.x_fusion.panel;
    // More models were tried than the initial 3-model panel → a slot refilled.
    expect(attempts.length).toBeGreaterThan(3);
    const ok = attempts.filter((p: any) => p.status === 'ok');
    expect(ok.length).toBeGreaterThanOrEqual(2);
    // The survivors came from the chain refill, not groq (which was down).
    expect(ok.every((p: any) => p.platform !== 'groq')).toBe(true);
    expect(attempts.some((p: any) => p.platform === 'groq' && p.status === 'failed')).toBe(true);
  });

  it('streams panel + judge trace frames then the final answer when stream:true', async () => {
    // Panel models answer via chatCompletion (JSON); the judge streams (SSE).
    mockUpstreams(
      { 'api.groq.com': 'panel answer A', 'api.cerebras.ai': 'panel answer B' },
      new Set(),
      { 'openrouter.ai': 'STREAMED SYNTHESIS' },
    );
    const { status, text } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      stream: true,
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: [groqModel, cerebrasModel], judge: openrouterModel },
    }, authHeaders());
    expect(status).toBe(200);

    // Parse the SSE frames.
    const frames = text.split('\n')
      .filter(l => l.startsWith('data: ') && l.slice(6).trim() !== '[DONE]')
      .map(l => JSON.parse(l.slice(6)));

    // Additive _fusion frames: one panel frame per member, plus a judge frame.
    const panelFrames = frames.filter(f => f._fusion?.event === 'panel');
    expect(panelFrames).toHaveLength(2);
    expect(panelFrames.every(f => Array.isArray(f.choices) && f.choices[0]?.delta && f.choices[0]?.finish_reason === null)).toBe(true);
    expect(panelFrames.map(f => f._fusion.model).sort()).toEqual([groqModel, cerebrasModel].sort());
    expect(panelFrames.every(f => f._fusion.status === 'ok' && typeof f._fusion.content === 'string')).toBe(true);
    const judgeFrame = frames.find(f => f._fusion?.event === 'judge');
    expect(Array.isArray(judgeFrame.choices)).toBe(true);
    expect(judgeFrame._fusion).toMatchObject({ platform: 'openrouter', model: openrouterModel });

    // The final answer still streams as standard content deltas + terminal stop.
    expect(text).toContain('STREAMED SYNTHESIS');
    expect(text).toContain('"finish_reason":"stop"');
    expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true);
    // _fusion panel frames precede the final content frame.
    expect(text.indexOf('"event":"panel"')).toBeLessThan(text.indexOf('STREAMED SYNTHESIS'));
  });

  it('streams fusion tool_calls as OpenAI chunks with terminal tool_calls finish_reason', async () => {
    const toolCalls = [{
      id: 'call_weather_stream',
      type: 'function',
      function: { name: 'get_weather', arguments: '{"city":"Dublin"}' },
    }];
    mockUpstreams({
      'api.groq.com': { content: null, tool_calls: toolCalls, finish_reason: 'tool_calls' },
      'api.cerebras.ai': 'text answer loses to structured tool call',
      'openrouter.ai': 'JUDGE SHOULD NOT RUN',
    });

    const { status, text } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      stream: true,
      messages: [{ role: 'user', content: 'Weather in Dublin?' }],
      tools: [{
        type: 'function',
        function: {
          name: 'get_weather',
          parameters: {
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
          },
        },
      }],
      tool_choice: 'required',
      fusion: { models: [toolGroqModel, toolCerebrasModel], judge: openrouterModel },
    }, authHeaders());
    expect(status).toBe(200);

    const frames = text.split('\n')
      .filter(l => l.startsWith('data: ') && l.slice(6).trim() !== '[DONE]')
      .map(l => JSON.parse(l.slice(6)));

    const traceFrames = frames.filter(f => f._fusion);
    expect(traceFrames.length).toBeGreaterThan(0);
    expect(traceFrames.every(f => Array.isArray(f.choices))).toBe(true);
    expect(traceFrames.some(f => f._fusion?.tool_calls?.[0]?.id === 'call_weather_stream')).toBe(true);

    const toolFrame = frames.find(f => f.choices?.[0]?.delta?.tool_calls);
    // A streamed tool-call delta carries its `index` (OpenAI chunk schema).
    expect(toolFrame.choices[0].delta.tool_calls).toEqual(toolCalls.map((call, index) => ({ ...call, index })));
    expect(frames.map(f => f.choices?.[0]?.finish_reason).filter(Boolean)).toEqual(['tool_calls']);
    expect(text).not.toContain('JUDGE SHOULD NOT RUN');
    expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true);
  });
});

describe('familyKey', () => {
  it('strips the provider prefix and any tag suffix to a bare family', () => {
    expect(familyKey('qwen/qwen3-coder:free')).toBe('qwen3-coder');
    expect(familyKey('qwen3-coder:480b')).toBe('qwen3-coder');
    expect(familyKey('accounts/fireworks/models/qwen3-coder')).toBe('qwen3-coder');
    expect(familyKey('GLM-4.7')).toBe('glm-4.7');
  });
});

describe('diversifyChain', () => {
  const cand = (platform: string, modelId: string): FusionCandidate => ({
    modelDbId: 0, platform, modelId, displayName: modelId,
    sizeLabel: 'Large', supportsVision: 0, supportsTools: 0,
  });

  it('prefers a fresh-family model over a same-family model on a new provider', () => {
    // Strategy order: same family on two providers, then a different family.
    // Platform-only diversity would panel [or/qwen3-coder, cb/qwen3-coder] —
    // perspective-redundant. Family-aware diversity surfaces deepseek instead.
    const ordered = [
      cand('openrouter', 'qwen3-coder'),
      cand('cerebras', 'qwen3-coder'),
      cand('openrouter', 'deepseek-v3.2'),
    ];
    const out = diversifyChain(ordered).slice(0, 2).map(c => `${c.platform}/${c.modelId}`);
    expect(out).toEqual(['openrouter/qwen3-coder', 'openrouter/deepseek-v3.2']);
  });

  it('keeps strategy order when every candidate is a distinct family', () => {
    const ordered = [
      cand('groq', 'llama-3.3-70b'),
      cand('cerebras', 'qwen3-coder'),
      cand('openrouter', 'deepseek-v3.2'),
    ];
    expect(diversifyChain(ordered).map(c => c.modelId)).toEqual(
      ordered.map(c => c.modelId),
    );
  });

  it('demotes a both-axes-seen duplicate to the back as last-resort refill', () => {
    const ordered = [
      cand('groq', 'llama-3.3-70b'),
      cand('groq', 'llama-3.3-70b'), // same platform AND family → tier 3
      cand('cerebras', 'qwen3-coder'),
    ];
    expect(diversifyChain(ordered).map(c => `${c.platform}/${c.modelId}`)).toEqual([
      'groq/llama-3.3-70b',
      'cerebras/qwen3-coder',
      'groq/llama-3.3-70b',
    ]);
  });
});
