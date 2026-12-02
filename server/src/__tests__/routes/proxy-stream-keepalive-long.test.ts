import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'node:crypto';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey, setSetting } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import * as fallbackLoop from '../../lib/fallback-loop.js';

// #2217 Round 2:
// 1. Fake-timer verification that a stream committing at 1s and running for
//    30s emits ZERO keep-alive frames and is byte-for-byte identical (body +
//    headers) to STREAM_KEEPALIVE_MS=0 across every streaming route.
// 2. Unexpected throw after early header flush writes each protocol's
//    in-stream error frame and ends cleanly instead of letting errorHandler
//    destroy the socket.

const sse = (...payloads: (object | string)[]) =>
  payloads.map(p => `data: ${typeof p === 'string' ? p : JSON.stringify(p)}\n\n`).join('');

const roleChunk = { id: 'c1', object: 'chat.completion.chunk', created: 1700000000, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: null }, finish_reason: null }] };
const textChunk = (s: string) => ({ id: 'c1', object: 'chat.completion.chunk', created: 1700000000, model: 'm', choices: [{ index: 0, delta: { content: s }, finish_reason: null }] });
const finishChunk = { id: 'c1', object: 'chat.completion.chunk', created: 1700000000, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 } };

function seedSingleDeterministicRoute() {
  const db = getDb();
  // Keep a single enabled groq model so consecutive runs pick the exact same
  // route deterministically (no equal-score tie-breaking drift).
  db.prepare("UPDATE models SET enabled = CASE WHEN platform = 'groq' AND model_id = 'llama-3.3-70b-versatile' THEN 1 ELSE 0 END").run();
  const enc = encrypt('gsk_long_stream_test');
  db.prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES ('groq', 'k1', ?, ?, ?, 'healthy', 1)
  `).run(enc.encrypted, enc.iv, enc.authTag);
}

/**
 * Upstream that commits at 1s, sends another chunk at 15s, and completes at
 * 30s (well past the 10s default STREAM_KEEPALIVE_MS). Exposes `entered` so
 * the caller advances fake timers only after the request reaches the route.
 */
function mockLongFastUpstream() {
  const origFetch = global.fetch;
  let resolveEntered!: () => void;
  const entered = new Promise<void>(resolve => { resolveEntered = resolve; });
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (/127\.0\.0\.1|localhost/.test(urlStr)) return origFetch(url as any, init);
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => {
          controller.enqueue(enc.encode(sse(roleChunk, textChunk('part1 '))));
        }, 1000);
        setTimeout(() => {
          controller.enqueue(enc.encode(sse(textChunk('part2 '))));
        }, 15_000);
        setTimeout(() => {
          controller.enqueue(enc.encode(sse(textChunk('part3'), finishChunk, '[DONE]')));
          controller.close();
        }, 30_000);
        resolveEntered();
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  return { entered };
}

async function runLongRequestWithFakeTimers(
  app: Express,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
  entered: Promise<void>,
) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  try {
    const fetchPromise = fetch(`http://127.0.0.1:${addr.port}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + getUnifiedApiKey(),
        ...headers,
      },
      body: JSON.stringify(body),
    }).then(async (res) => ({
      status: res.status,
      contentType: res.headers.get('content-type'),
      routedVia: res.headers.get('x-routed-via'),
      text: await res.text(),
    }));

    // Wait until Express has received the HTTP request, started keepalive,
    // and opened the mocked upstream stream before advancing fake timers.
    await entered;
    await vi.advanceTimersByTimeAsync(1500);
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.advanceTimersByTimeAsync(16_000);
    return await fetchPromise;
  } finally {
    server.close();
  }
}

describe('long fast streams stay byte-identical and keepalive stops at commit (#2217)', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  beforeEach(() => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM requests').run();
    db.prepare('DELETE FROM rate_limit_cooldowns').run();
    db.prepare('DELETE FROM rate_limit_usage').run();
    setSetting('ollama_emulation', 'open-loopback');
    seedSingleDeterministicRoute();
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
    });
    vi.setSystemTime(new Date('2026-12-02T20:00:00.000Z'));
    vi.spyOn(crypto, 'randomBytes').mockImplementation(((size: number) => Buffer.alloc(size, 0xab)) as any);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete process.env.STREAM_KEEPALIVE_MS;
  });

  it.each([
    {
      name: '/v1/chat/completions',
      path: '/v1/chat/completions',
      headers: {},
      body: { stream: true, messages: [{ role: 'user', content: 'long fast stream' }] },
      forbidden: [': keepalive'],
    },
    {
      name: '/v1/completions',
      path: '/v1/completions',
      headers: {},
      body: { stream: true, prompt: 'long fast stream' },
      forbidden: [': keepalive'],
    },
    {
      name: '/v1/messages (Anthropic)',
      path: '/v1/messages',
      headers: { 'anthropic-version': '2023-06-01' },
      body: { model: 'claude-sonnet-4-20250514', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'long fast stream' }] },
      forbidden: ['event: ping', ': keepalive'],
    },
    {
      name: '/v1/responses',
      path: '/v1/responses',
      headers: {},
      body: { model: 'auto', stream: true, input: 'long fast stream' },
      forbidden: [': keepalive'],
    },
    {
      name: '/api/chat (Ollama)',
      path: '/api/chat',
      headers: {},
      body: { model: 'auto', stream: true, messages: [{ role: 'user', content: 'long fast stream' }] },
      forbidden: [': keepalive'],
    },
    {
      name: '/api/generate (Ollama)',
      path: '/api/generate',
      headers: {},
      body: { model: 'auto', stream: true, prompt: 'long fast stream' },
      forbidden: [': keepalive'],
    },
    {
      name: '/v1beta SSE (Gemini)',
      path: '/v1beta/models/auto:streamGenerateContent?alt=sse',
      headers: {},
      body: { contents: [{ role: 'user', parts: [{ text: 'long fast stream' }] }] },
      forbidden: [': keepalive'],
    },
    {
      name: '/v1beta JSON-array (Gemini)',
      path: '/v1beta/models/auto:streamGenerateContent',
      headers: {},
      body: { contents: [{ role: 'user', parts: [{ text: 'long fast stream' }] }] },
      forbidden: [': keepalive'],
    },
  ])('$name: commits at 1s, runs 30s with zero keepalives and byte-identical output vs STREAM_KEEPALIVE_MS=0', async ({ path, headers, body, forbidden }) => {
    // 1. Default keepalive ON (10s)
    delete process.env.STREAM_KEEPALIVE_MS;
    const up1 = mockLongFastUpstream();
    vi.setSystemTime(new Date('2026-12-02T20:00:00.000Z'));
    const withDefault = await runLongRequestWithFakeTimers(app, path, body, headers, up1.entered);

    // 2. Keepalive explicitly OFF (0)
    vi.restoreAllMocks();
    vi.spyOn(crypto, 'randomBytes').mockImplementation(((size: number) => Buffer.alloc(size, 0xab)) as any);
    process.env.STREAM_KEEPALIVE_MS = '0';
    const up2 = mockLongFastUpstream();
    vi.setSystemTime(new Date('2026-12-02T20:00:00.000Z'));
    const withOff = await runLongRequestWithFakeTimers(app, path, body, headers, up2.entered);

    expect(withDefault.status).toBe(200);
    expect(withOff.status).toBe(200);
    expect(withDefault.contentType).toBe(withOff.contentType);
    expect(withDefault.routedVia).toBe('groq/llama-3.3-70b-versatile');
    expect(withDefault.routedVia).toBe(withOff.routedVia);
    for (const marker of forbidden) {
      expect(withDefault.text).not.toContain(marker);
    }
    expect(withDefault.text).toContain('part1 ');
    expect(withDefault.text).toContain('part2 ');
    expect(withDefault.text).toContain('part3');
    // Normalize only non-deterministic nanosecond durations on Ollama.
    const normalize = (s: string) => s.replace(/"(total|prompt_eval|eval)_duration":\d+/g, '"$1_duration":0');
    expect(normalize(withDefault.text)).toBe(normalize(withOff.text));
  });
});

describe('unexpected throw after early flush writes in-stream error cleanly (#2217)', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  beforeEach(() => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM requests').run();
    db.prepare('DELETE FROM rate_limit_cooldowns').run();
    db.prepare('DELETE FROM rate_limit_usage').run();
    setSetting('ollama_emulation', 'open-loopback');
    seedSingleDeterministicRoute();
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete process.env.STREAM_KEEPALIVE_MS;
  });

  it.each([
    {
      name: '/v1/chat/completions',
      path: '/v1/chat/completions',
      headers: {},
      body: { stream: true, messages: [{ role: 'user', content: 'boom' }] },
      check: (text: string) => {
        expect(text).toContain(': keepalive');
        const dataLine = text.split('\n').find(l => l.startsWith('data: ') && l !== 'data: [DONE]')!;
        const frame = JSON.parse(dataLine.slice(6));
        expect(frame.error.message).toContain('unexpected internal boom');
        expect(text).toContain('data: [DONE]');
      },
    },
    {
      name: '/v1/completions',
      path: '/v1/completions',
      headers: {},
      body: { stream: true, prompt: 'boom' },
      check: (text: string) => {
        expect(text).toContain(': keepalive');
        const dataLine = text.split('\n').find(l => l.startsWith('data: ') && l !== 'data: [DONE]')!;
        const frame = JSON.parse(dataLine.slice(6));
        expect(frame.error.message).toContain('unexpected internal boom');
        expect(text).toContain('data: [DONE]');
      },
    },
    {
      name: '/v1/messages (Anthropic)',
      path: '/v1/messages',
      headers: { 'anthropic-version': '2023-06-01' },
      body: { model: 'claude-sonnet-4-20250514', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'boom' }] },
      check: (text: string) => {
        expect(text).toContain('event: ping');
        expect(text).toContain('event: error');
        expect(text).toContain('unexpected internal boom');
      },
    },
    {
      name: '/v1/responses',
      path: '/v1/responses',
      headers: {},
      body: { model: 'auto', stream: true, input: 'boom' },
      check: (text: string) => {
        expect(text).toContain(': keepalive');
        expect(text).toContain('event: response.created');
        expect(text).toContain('event: response.in_progress');
        expect(text).toContain('event: response.failed');
        expect(text).toContain('unexpected internal boom');
      },
    },
    {
      name: '/api/chat (Ollama)',
      path: '/api/chat',
      headers: {},
      body: { model: 'auto', stream: true, messages: [{ role: 'user', content: 'boom' }] },
      check: (text: string) => {
        const frames = text.trim().split('\n').map(l => JSON.parse(l));
        expect(frames).toHaveLength(1);
        expect(frames[0].done).toBe(true);
        expect(frames[0].error).toContain('unexpected internal boom');
      },
    },
    {
      name: '/v1beta SSE (Gemini)',
      path: '/v1beta/models/auto:streamGenerateContent?alt=sse',
      headers: {},
      body: { contents: [{ role: 'user', parts: [{ text: 'boom' }] }] },
      check: (text: string) => {
        expect(text).toContain(': keepalive');
        const dataLine = text.split('\n').find(l => l.startsWith('data: '))!;
        const frame = JSON.parse(dataLine.slice(6));
        expect(frame.error.code).toBe(500);
        expect(frame.error.status).toBe('INTERNAL');
        expect(frame.error.message).toContain('unexpected internal boom');
      },
    },
    {
      name: '/v1beta JSON-array (Gemini)',
      path: '/v1beta/models/auto:streamGenerateContent',
      headers: {},
      body: { contents: [{ role: 'user', parts: [{ text: 'boom' }] }] },
      check: (text: string) => {
        const parsed = JSON.parse(text);
        expect(Array.isArray(parsed)).toBe(true);
        expect(parsed[0].error.code).toBe(500);
        expect(parsed[0].error.status).toBe('INTERNAL');
        expect(parsed[0].error.message).toContain('unexpected internal boom');
      },
    },
  ])('$name writes protocol in-stream error instead of dropping the socket', async ({ path, headers, body, check }) => {
    process.env.STREAM_KEEPALIVE_MS = '1000';
    let resolveEntered!: () => void;
    const entered = new Promise<void>(resolve => { resolveEntered = resolve; });
    vi.spyOn(fallbackLoop, 'runFallbackLoop').mockImplementationOnce(async () => {
      resolveEntered();
      await new Promise<void>(resolve => setTimeout(resolve, 1500));
      throw new Error('unexpected internal boom');
    });

    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const addr = server.address() as { port: number };
    try {
      const fetchPromise = fetch(`http://127.0.0.1:${addr.port}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + getUnifiedApiKey(),
          ...headers,
        },
        body: JSON.stringify(body),
      }).then(async (res) => ({ status: res.status, text: await res.text() }));

      await entered;
      await vi.advanceTimersByTimeAsync(1100);
      await vi.advanceTimersByTimeAsync(1000);
      const result = await fetchPromise;
      expect(result.status).toBe(200);
      check(result.text);
    } finally {
      server.close();
    }
  });
});
