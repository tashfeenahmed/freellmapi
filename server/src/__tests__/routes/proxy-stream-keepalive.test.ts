import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';

// #1642: SSE keep-alive pings through the real proxy route. Upstreams here
// go quiet before the first token (the reasoning-window shape that made
// Claude Code abort live); with STREAM_KEEPALIVE_MS set the response must
// carry comment-line pings during that silence, and with it unset (default)
// the byte stream must be byte-for-byte what it was before.

async function streamRequest(app: Express, body: any, signal?: AbortSignal, path = '/v1/chat/completions') {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getUnifiedApiKey(), 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body),
    signal,
  });
  const text = await res.text();
  server.close();
  return { status: res.status, headers: res.headers, text };
}

const sse = (...payloads: (object | string)[]) =>
  payloads.map(p => `data: ${typeof p === 'string' ? p : JSON.stringify(p)}\n\n`).join('');

const roleChunk = { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: null }, finish_reason: null }] };
const textChunk = (s: string, finish: string | null = null) => ({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content: s }, finish_reason: finish }] });
const finishChunk = (reason: string) => ({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: reason }] });

/** Upstream whose first SSE bytes arrive `delayMs` after the request. */
function mockSilentThenStream(delayMs: number, body: string) {
  const origFetch = global.fetch;
  let calls = 0;
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    // Only intercept provider upstreams; the test's own localhost request
    // goes through.
    if (/127\.0\.0\.1|localhost/.test(urlStr)) return origFetch(url as any, init);
    calls++;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => {
          controller.enqueue(new TextEncoder().encode(body));
          controller.close();
        }, delayMs);
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  return { calls: () => calls };
}

/**
 * Bug 6: the first upstream call stays silent for `delayMs` (long enough for a
 * ping) and then ends without a finish_reason (a truncated stream). Later
 * calls answer `later` at once: a stream body, or an HTTP status to fail with.
 */
function mockFirstSilentThenTruncated(delayMs: number, later: string | number) {
  const origFetch = global.fetch;
  let calls = 0;
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (/127\.0\.0\.1|localhost/.test(urlStr)) return origFetch(url as any, init);
    calls++;
    if (calls > 1) {
      if (typeof later === 'number') return new Response(JSON.stringify({ error: { message: 'upstream down' } }), { status: later, headers: { 'Content-Type': 'application/json' } });
      return new Response(later, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => controller.close(), delayMs);
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  return { calls: () => calls };
}

/** Bug 6: an upstream that never sends a byte. On abort it errors the body
 *  with the signal's reason, as undici does. */
function mockStalled() {
  const origFetch = global.fetch;
  let calls = 0;
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init: any) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (/127\.0\.0\.1|localhost/.test(urlStr)) return origFetch(url as any, init);
    calls++;
    const signal: AbortSignal | undefined = init?.signal;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        signal?.addEventListener('abort', () => {
          try { controller.error(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')); } catch { /* closed */ }
        }, { once: true });
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  return { calls: () => calls };
}

describe('proxy SSE keep-alive (#1642)', () => {
  let app: Express;
  let dashToken = '';

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  beforeEach(async () => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM requests').run();
    db.prepare('DELETE FROM rate_limit_cooldowns').run();
    db.prepare('DELETE FROM rate_limit_usage').run();
    const { status } = await restKey();
    expect(status).toBe(201);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.STREAM_KEEPALIVE_MS;
    delete process.env.FALLBACK_FIRST_BYTE_DEADLINE_MS;
  });

  async function restKey(platform = 'groq', key = 'gsk_keepalive') {
    // mint a groq key through the dashboard API (same shape as the other
    // stream-integrity suites)
    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const addr = server.address() as any;
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + dashToken },
      body: JSON.stringify({ platform, key, label: 't' }),
    });
    const status = res.status;
    await res.json().catch(() => null);
    server.close();
    return { status };
  }

  it('emits comment-line pings during a silent reasoning window when enabled', async () => {
    process.env.STREAM_KEEPALIVE_MS = '1000'; // 1s is the helper's floor
    // 2.6s of silence upstream ≈ 2 scheduled pings (1000ms floor).
    const up = mockSilentThenStream(2600, sse(roleChunk, textChunk('finally.'), finishChunk('stop'), '[DONE]'));
    const r = await streamRequest(app, { stream: true, messages: [{ role: 'user', content: 'keepalive ping test' }] });
    expect(r.status).toBe(200);
    expect(up.calls()).toBe(1);
    const pings = r.text.split('\n').filter(l => l === ': keepalive');
    expect(pings.length).toBeGreaterThanOrEqual(2);
    // Every ping is a bare SSE comment: a spec parser drops it, so the JSON
    // frames the client sees are unchanged.
    const frames = r.text.split('\n')
      .filter(l => l.startsWith('data: ') && l.trim() !== 'data: [DONE]')
      .map(l => JSON.parse(l.slice(6)));
    expect(frames.some(f => f.choices?.[0]?.delta?.content === 'finally.')).toBe(true);
  }, 15000);

  it('default (unset, 15s): a short silent window streams no ping', async () => {
    expect(process.env.STREAM_KEEPALIVE_MS).toBeUndefined();
    const up = mockSilentThenStream(500, sse(roleChunk, textChunk('no heartbeat here.'), finishChunk('stop'), '[DONE]'));
    const r = await streamRequest(app, { stream: true, messages: [{ role: 'user', content: 'keepalive default-off test' }] });
    expect(r.status).toBe(200);
    expect(up.calls()).toBe(1);
    expect(r.text).not.toContain(': keepalive');
  }, 15000);

  // Bug 6: a ping carries no content, so it no longer gives up failover.
  it('a stream that dies after a ping fails over: the next attempt answers on the same SSE stream', async () => {
    process.env.STREAM_KEEPALIVE_MS = '1000'; // 1s is the helper's floor
    expect((await restKey('cerebras', 'csk_keepalive')).status).toBe(201);
    const up = mockFirstSilentThenTruncated(1500, sse(roleChunk, textChunk('second attempt answers.'), finishChunk('stop'), '[DONE]'));
    const r = await streamRequest(app, { stream: true, messages: [{ role: 'user', content: 'keepalive failover test' }] });
    expect(r.status).toBe(200);
    expect(up.calls()).toBe(2);
    expect(r.text).toContain(': keepalive');
    expect(r.text).not.toContain('"stream_error"');
    const frames = r.text.split('\n')
      .filter(l => l.startsWith('data: ') && l.trim() !== 'data: [DONE]')
      .map(l => JSON.parse(l.slice(6)));
    expect(frames.some(f => f.choices?.[0]?.delta?.content === 'second attempt answers.')).toBe(true);
  }, 15000);

  it('/v1/messages: a stream that dies after a ping fails over too', async () => {
    process.env.STREAM_KEEPALIVE_MS = '1000';
    expect((await restKey('cerebras', 'csk_keepalive')).status).toBe(201);
    const up = mockFirstSilentThenTruncated(1500, sse(roleChunk, textChunk('claude code gets this.'), finishChunk('stop'), '[DONE]'));
    const r = await streamRequest(app, { model: 'auto', max_tokens: 256, stream: true, messages: [{ role: 'user', content: 'messages keepalive failover test' }] }, undefined, '/v1/messages');
    expect(r.status).toBe(200);
    expect(up.calls()).toBe(2);
    expect(r.text).toContain('event: ping');
    expect(r.text).toContain('claude code gets this.');
    expect(r.text).toContain('"stop_reason":"end_turn"');
    expect(r.text).not.toContain('event: error');
  }, 15000);

  it('when every attempt fails after a ping, the error goes out as an SSE frame', async () => {
    process.env.STREAM_KEEPALIVE_MS = '1000';
    expect((await restKey('cerebras', 'csk_keepalive')).status).toBe(201);
    const up = mockFirstSilentThenTruncated(1500, 500);
    const r = await streamRequest(app, { stream: true, messages: [{ role: 'user', content: 'keepalive exhaustion test' }] });
    expect(r.status).toBe(200);
    expect(up.calls()).toBeGreaterThanOrEqual(2);
    expect(r.text).toContain(': keepalive');
    const errorFrame = r.text.split('\n').find(l => l.startsWith('data: {') && l.includes('"error"'));
    expect(errorFrame).toBeDefined();
    expect(r.text.trimEnd().endsWith('data: [DONE]')).toBe(true);
  }, 15000);

  it('the first-byte deadline covers the first attempt too', async () => {
    process.env.FALLBACK_FIRST_BYTE_DEADLINE_MS = '600';
    const up = mockStalled();
    const started = Date.now();
    const r = await streamRequest(app, { stream: true, messages: [{ role: 'user', content: 'deadline test' }] });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(up.calls()).toBe(1);
    expect(r.status).not.toBe(200);
    expect(r.text).toContain('no first byte within');
  }, 15000);
});
