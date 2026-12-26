// Fusion judge fallback: a slow or dead judge must never fail the request.
// Before this, a pinned judge only ever retried keys of its one model, every
// attempt waited the provider's full timeout (60-90s+), and the client heard
// nothing meanwhile, so it timed out before the best-of fallback ran.
// The judge time limits are set tiny here so the tests run in milliseconds.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey, setSetting } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';

let dashToken = '';

async function request(app: Express, method: string, path: string, body?: any, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const startedAt = Date.now();
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(isGatedApiPath(path) && !('Authorization' in headers) ? { Authorization: `Bearer ${dashToken}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const elapsedMs = Date.now() - startedAt;
  server.close();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* SSE */ }
  return { status: res.status, body: json, text, elapsedMs };
}

const openAiHeaders = () => ({ Authorization: `Bearer ${getUnifiedApiKey()}` });
const anthropicHeaders = () => ({ 'x-api-key': getUnifiedApiKey(), 'anthropic-version': '2023-06-01' });

function sseBody(content: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const frames = [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n',
  ];
  return new ReadableStream({ start(c) { for (const f of frames) c.enqueue(enc.encode(f)); c.close(); } });
}

// An upstream that opened its stream and then never sends a byte.
function stalledSseBody(): ReadableStream<Uint8Array> {
  return new ReadableStream({ start() { /* never enqueues */ } });
}

// An upstream that streams some text, then goes quiet without finishing.
function partialThenStalledSseBody(content: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({ start(c) { c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`)); } });
}

// A buffered call that never answers and ignores its abort signal: the judge
// watchdog itself must stop waiting.
const hang = () => new Promise<never>(() => {});

function jsonAnswer(content: string) {
  return {
    ok: true, status: 200, headers: new Headers(),
    json: () => Promise.resolve({
      id: 'chatcmpl-x', object: 'chat.completion', created: 1, model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    }),
  } as any;
}

interface JudgeCall { url: string; model: string; stream: boolean; n: number }
// 'hang' never answers; 'partial:<text>' streams <text> and then stalls.
type JudgeBehavior = (call: JudgeCall) => 'hang' | string;

const PANEL_SHORT = 'short panel answer';
const PANEL_LONG = 'the longer panel answer, which best-of must pick';

// Panel calls answer by host; judge calls (the judge system prompt leads the
// messages) are decided by `judge`, which sees the model and the call number.
function mockUpstreams(judge: JudgeBehavior) {
  const origFetch = global.fetch;
  const judgeCalls: JudgeCall[] = [];
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const u = typeof url === 'string' ? url : url.toString();
    if (!/groq\.com|cerebras\.ai|openrouter\.ai/.test(u)) return origFetch(url as any, init as any);
    const body = typeof (init as any)?.body === 'string' ? JSON.parse((init as any).body) : {};
    const first = body?.messages?.[0];
    const isJudge = first?.role === 'system' && String(first.content).startsWith('You are the final author');
    if (!isJudge) {
      if (u.includes('groq.com')) return jsonAnswer(PANEL_SHORT);
      if (u.includes('cerebras.ai')) return jsonAnswer(PANEL_LONG);
      return jsonAnswer('unexpected panel host');
    }
    const call: JudgeCall = { url: u, model: body.model, stream: body.stream === true, n: judgeCalls.length };
    judgeCalls.push(call);
    const outcome = judge(call);
    if (call.stream) {
      const sse = outcome === 'hang'
        ? stalledSseBody()
        : outcome.startsWith('partial:') ? partialThenStalledSseBody(outcome.slice('partial:'.length)) : sseBody(outcome);
      return { ok: true, status: 200, headers: new Headers(), body: sse } as any;
    }
    return outcome === 'hang' ? hang() : jsonAnswer(outcome);
  });
  return { judgeCalls };
}

function chatFrames(text: string): any[] {
  return text.split('\n')
    .filter(l => l.startsWith('data: ') && l.slice(6).trim() !== '[DONE]')
    .map(l => JSON.parse(l.slice(6)));
}

function chatStreamContent(text: string): string {
  return chatFrames(text).map(f => f.choices?.[0]?.delta?.content ?? '').join('');
}

function namedSseEvents(text: string): Array<{ event: string; data: any }> {
  const out: Array<{ event: string; data: any }> = [];
  for (const chunk of text.split('\n\n')) {
    const event = chunk.split('\n').find(l => l.startsWith('event: '))?.slice(7);
    const data = chunk.split('\n').find(l => l.startsWith('data: '))?.slice(6);
    if (event && data) out.push({ event, data: JSON.parse(data) });
  }
  return out;
}

const JUDGE_SETTINGS = ['fusion_judge_first_token_ms', 'fusion_judge_attempt_ms', 'fusion_judge_budget_ms'];

describe('fusion judge fallback (slow or failed judge)', () => {
  let app: Express;
  let groqModel: string;
  let cerebrasModel: string;
  let openrouterModel: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
    const db = getDb();
    const pick = (platform: string) => (db.prepare(
      'SELECT m.model_id FROM models m WHERE m.platform = ? AND m.enabled = 1 ORDER BY m.intelligence_rank LIMIT 1',
    ).get(platform) as { model_id: string }).model_id;
    groqModel = pick('groq');
    cerebrasModel = pick('cerebras');
    openrouterModel = pick('openrouter');
  });

  beforeEach(async () => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM requests').run();
    db.prepare("DELETE FROM settings WHERE key = 'fusion_config'").run();
    for (const platform of ['groq', 'cerebras', 'openrouter']) {
      const r = await request(app, 'POST', '/api/keys', { platform, key: `k_${platform}_judgefb`, label: 'judge-fallback-test' });
      expect(r.status).toBe(201);
    }
    // Tiny judge windows: one judge attempt may wait 150 ms, the judge phase 3 s.
    setSetting('fusion_judge_first_token_ms', '150');
    setSetting('fusion_judge_attempt_ms', '150');
    setSetting('fusion_judge_budget_ms', '3000');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    const del = getDb().prepare('DELETE FROM settings WHERE key = ?');
    for (const key of JUDGE_SETTINGS) del.run(key);
  });

  const panel = () => [groqModel, cerebrasModel];

  it('pinned judge times out (buffered) -> the fallback chain judge answers', async () => {
    const { judgeCalls } = mockUpstreams(call => (call.model === openrouterModel ? 'hang' : 'CHAIN JUDGE ANSWER'));
    const { status, body, elapsedMs } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: panel(), judge: openrouterModel, expose_panel: true },
    }, openAiHeaders());

    expect(status).toBe(200);
    expect(body.choices[0].message.content).toBe('CHAIN JUDGE ANSWER');
    expect(body._fusion.synthesized).toBe(true);
    expect(body._fusion.judge.model).not.toBe(openrouterModel);
    // The pinned judge went first, exactly once; the chain judge came next.
    expect(judgeCalls[0].model).toBe(openrouterModel);
    expect(judgeCalls.filter(c => c.model === openrouterModel)).toHaveLength(1);
    expect(judgeCalls).toHaveLength(2);
    expect(elapsedMs).toBeLessThan(2500);
    const timeoutRow = getDb().prepare("SELECT error FROM requests WHERE status = 'error' AND error LIKE '%judge timeout%'").get() as { error: string } | undefined;
    expect(timeoutRow?.error).toContain('no answer within 150ms');
  });

  it('pinned judge stalls (streaming) -> the fallback chain judge streams the answer', async () => {
    mockUpstreams(call => (call.model === openrouterModel ? 'hang' : 'CHAIN STREAMED ANSWER'));
    const { status, text, elapsedMs } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      stream: true,
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: panel(), judge: openrouterModel },
    }, openAiHeaders());

    expect(status).toBe(200);
    const frames = chatFrames(text);
    expect(frames.some(f => f.error)).toBe(false);
    expect(chatStreamContent(text)).toBe('CHAIN STREAMED ANSWER');
    const judgeFrame = frames.find(f => f._fusion?.event === 'judge');
    expect(judgeFrame._fusion.model).not.toBe(openrouterModel);
    expect(elapsedMs).toBeLessThan(2500);
  });

  it('auto judge: first model stalls before its first token -> the second answers within bounded time', async () => {
    const { judgeCalls } = mockUpstreams(call => (call.n === 0 ? 'hang' : 'SECOND JUDGE ANSWER'));
    const { status, text, elapsedMs } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      stream: true,
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: panel() },
    }, openAiHeaders());

    expect(status).toBe(200);
    expect(chatStreamContent(text)).toBe('SECOND JUDGE ANSWER');
    expect(judgeCalls).toHaveLength(2);
    // The stalled model is ruled out for this request: the retry is a different model.
    expect(judgeCalls[1].model).not.toBe(judgeCalls[0].model);
    const judgeFrame = chatFrames(text).find(f => f._fusion?.event === 'judge');
    expect(judgeFrame._fusion.model).toBe(judgeCalls[1].model);
    // One 150 ms first-token window, not the provider's 90 s stall budget.
    expect(elapsedMs).toBeLessThan(2500);
    const timeoutRow = getDb().prepare("SELECT error FROM requests WHERE status = 'error' AND error LIKE '%judge timeout%'").get() as { error: string } | undefined;
    expect(timeoutRow?.error).toContain('no first token within');
  });

  it('a judge that stalls after streaming text keeps the partial answer (no failover, no duplicate text)', async () => {
    const { judgeCalls } = mockUpstreams(() => 'partial:PARTIAL JUDGE TEXT');
    const { status, text, elapsedMs } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      stream: true,
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: panel() },
    }, openAiHeaders());

    expect(status).toBe(200);
    expect(chatStreamContent(text)).toBe('PARTIAL JUDGE TEXT');
    expect(judgeCalls).toHaveLength(1);
    expect(chatFrames(text).some(f => f.choices?.[0]?.finish_reason === 'stop')).toBe(true);
    expect(elapsedMs).toBeLessThan(2500);
  });

  it('auto judge (buffered): first model hangs -> the second answers', async () => {
    const { judgeCalls } = mockUpstreams(call => (call.n === 0 ? 'hang' : 'SECOND BUFFERED JUDGE'));
    const { status, body, elapsedMs } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: panel() },
    }, openAiHeaders());

    expect(status).toBe(200);
    expect(body.choices[0].message.content).toBe('SECOND BUFFERED JUDGE');
    expect(judgeCalls[1].model).not.toBe(judgeCalls[0].model);
    expect(elapsedMs).toBeLessThan(2500);
  });

  describe('every judge attempt fails -> best-of answer with 200 on every surface', () => {
    beforeEach(() => {
      // Judge phase budget of 400 ms: at most a few 150 ms attempts.
      setSetting('fusion_judge_budget_ms', '400');
    });

    const fusion = () => ({ models: panel(), judge: openrouterModel, expose_panel: true });

    it('/v1/chat/completions non-stream', async () => {
      const { judgeCalls } = mockUpstreams(() => 'hang');
      const { status, body, elapsedMs } = await request(app, 'POST', '/v1/chat/completions', {
        model: 'fusion', messages: [{ role: 'user', content: 'q' }], fusion: fusion(),
      }, openAiHeaders());
      expect(status).toBe(200);
      expect(body.choices[0].message.content).toBe(PANEL_LONG);
      expect(body.x_fusion.synthesized).toBe(false);
      expect(body.x_fusion.judge_error).toContain('judge timeout');
      // The pinned judge and at least one chain judge were tried.
      expect(judgeCalls.length).toBeGreaterThanOrEqual(2);
      expect(elapsedMs).toBeLessThan(2500);
    });

    it('/v1/chat/completions stream', async () => {
      mockUpstreams(() => 'hang');
      const { status, text } = await request(app, 'POST', '/v1/chat/completions', {
        model: 'fusion', stream: true, messages: [{ role: 'user', content: 'q' }], fusion: fusion(),
      }, openAiHeaders());
      expect(status).toBe(200);
      const frames = chatFrames(text);
      expect(frames.some(f => f.error)).toBe(false);
      expect(chatStreamContent(text)).toBe(PANEL_LONG);
      expect(frames.some(f => f.choices?.[0]?.finish_reason === 'stop')).toBe(true);
      expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true);
    });

    it('/v1/messages non-stream', async () => {
      mockUpstreams(() => 'hang');
      const { status, body } = await request(app, 'POST', '/v1/messages', {
        model: 'fusion', max_tokens: 64, messages: [{ role: 'user', content: 'q' }], fusion: fusion(),
      }, anthropicHeaders());
      expect(status).toBe(200);
      expect(body.type).toBe('message');
      expect(body.content).toEqual([{ type: 'text', text: PANEL_LONG }]);
    });

    it('/v1/messages stream', async () => {
      mockUpstreams(() => 'hang');
      const { status, text } = await request(app, 'POST', '/v1/messages', {
        model: 'fusion', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'q' }], fusion: fusion(),
      }, anthropicHeaders());
      expect(status).toBe(200);
      const events = namedSseEvents(text);
      expect(events.some(e => e.event === 'error')).toBe(false);
      const streamed = events
        .filter(e => e.event === 'content_block_delta')
        .map(e => e.data.delta.text ?? '')
        .join('');
      expect(streamed).toBe(PANEL_LONG);
      expect(events.at(-1)?.event).toBe('message_stop');
    });

    it('/v1/responses non-stream', async () => {
      mockUpstreams(() => 'hang');
      const { status, body } = await request(app, 'POST', '/v1/responses', {
        model: 'fusion', input: 'q', fusion: fusion(),
      }, openAiHeaders());
      expect(status).toBe(200);
      expect(body.status).toBe('completed');
      expect(body.output_text).toBe(PANEL_LONG);
    });

    it('/v1/responses stream', async () => {
      mockUpstreams(() => 'hang');
      const { status, text } = await request(app, 'POST', '/v1/responses', {
        model: 'fusion', stream: true, input: 'q', fusion: fusion(),
      }, openAiHeaders());
      expect(status).toBe(200);
      const events = namedSseEvents(text);
      expect(events.some(e => e.event === 'response.failed')).toBe(false);
      const completed = events.find(e => e.event === 'response.completed');
      expect(completed?.data.response.output_text).toBe(PANEL_LONG);
    });
  });
});
