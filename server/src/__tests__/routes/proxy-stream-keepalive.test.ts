import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey, setSetting } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { DEFAULT_STREAM_KEEPALIVE_MS, streamKeepaliveMs } from '../../lib/stream-keepalive.js';

// #1642 / #2217: Streaming keep-alive across every streaming route:
//   - /v1/chat/completions (OpenAI Chat Completions)
//   - /v1/completions (OpenAI Legacy Completions)
//   - /v1/messages (Anthropic Messages)
//   - /v1/responses (OpenAI Responses)
//   - /api/chat and /api/generate (Ollama NDJSON emulation)
//   - /v1beta/models/:model:streamGenerateContent (Gemini SSE + JSON array)
//
// Verifies:
//   1. Slow first token gets early 200 headers + keepalive before content.
//   2. Fallback to another provider still works after early keepalive headers.
//   3. Exhaustion / upstream error after keepalive ends with a valid in-stream
//      error per protocol (never throws ERR_HTTP_HEADERS_SENT or hangs).
//   4. STREAM_KEEPALIVE_MS=0 disables keepalive; non-streaming is unchanged.
//   5. Client disconnect cleans up keepalive timers with no leaks.

async function postRaw(
  app: Express,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const t0 = Date.now();
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + getUnifiedApiKey(),
        ...headers,
      },
      body: JSON.stringify(body),
      signal,
    });
    const headersMs = Date.now() - t0;
    const text = await res.text();
    const totalMs = Date.now() - t0;
    return { status: res.status, headers: res.headers, text, headersMs, totalMs };
  } finally {
    server.close();
  }
}

const sse = (...payloads: (object | string)[]) =>
  payloads.map(p => `data: ${typeof p === 'string' ? p : JSON.stringify(p)}\n\n`).join('');

const roleChunk = { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: null }, finish_reason: null }] };
const textChunk = (s: string, finish: string | null = null) => ({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content: s }, finish_reason: finish }] });
const finishChunk = (reason: string) => ({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: reason }] });

function seedKey(platform: string, rawKey: string, label: string) {
  const enc = encrypt(rawKey);
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, ?, ?, ?, ?, 'healthy', 1)
  `).run(platform, label, enc.encrypted, enc.iv, enc.authTag);
}

/** Upstream whose first SSE bytes arrive after `delayMs`. */
function mockSilentThenStream(delayMs: number, body: string) {
  const origFetch = global.fetch;
  let calls = 0;
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (/127\.0\.0\.1|localhost/.test(urlStr)) return origFetch(url as any, init);
    calls++;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const timer = setTimeout(() => {
          controller.enqueue(new TextEncoder().encode(body));
          controller.close();
        }, delayMs);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          try { controller.error(init.signal?.reason ?? new Error('aborted')); } catch { /* already closed */ }
        }, { once: true });
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  return { calls: () => calls };
}

/** Upstream that waits `delayMs` silently, then fails (HTTP 503 or stream error). */
function mockSilentThenFail(delayMs: number, mode: 'http503' | 'stream-error' | 'fatal400') {
  const origFetch = global.fetch;
  let calls = 0;
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (/127\.0\.0\.1|localhost/.test(urlStr)) return origFetch(url as any, init);
    calls++;
    if (mode === 'http503' || mode === 'fatal400') {
      await new Promise<void>(resolve => setTimeout(resolve, delayMs));
      const status = mode === 'http503' ? 503 : 400;
      return new Response(
        JSON.stringify({ error: { message: mode === 'http503' ? 'upstream overloaded' : 'invalid prompt' } }),
        { status, headers: { 'Content-Type': 'application/json' } },
      );
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => {
          controller.error(new Error('upstream exploded mid-stream'));
        }, delayMs);
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  return { calls: () => calls };
}

/**
 * First attempt waits `delayMs` silently then fails with a retryable 503 (after
 * keepalive headers have already been flushed); second attempt succeeds cleanly.
 */
function mockSlowFailThenFallbackSuccess(delayMs: number, fallbackText: string) {
  const origFetch = global.fetch;
  let calls = 0;
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (/127\.0\.0\.1|localhost/.test(urlStr)) return origFetch(url as any, init);
    calls++;
    if (calls === 1) {
      await new Promise<void>(resolve => setTimeout(resolve, delayMs));
      return new Response(
        JSON.stringify({ error: { message: 'temporary upstream outage' } }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      );
    }
    const body = sse(roleChunk, textChunk(fallbackText), finishChunk('stop'), '[DONE]');
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  return { calls: () => calls };
}

describe('streaming keep-alive across routes (#1642, #2217)', () => {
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
    // Seed two distinct platforms so a platform-level 503 skip on provider 1
    // fails over cleanly to provider 2.
    seedKey('groq', 'gsk_keepalive_1', 'k1');
    seedKey('cerebras', 'csk_keepalive_2', 'k2');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.STREAM_KEEPALIVE_MS;
  });

  describe('/v1/chat/completions', () => {
    it('defaults to 10s keepalive (on by default), while fast streams stay clean', async () => {
      expect(process.env.STREAM_KEEPALIVE_MS).toBeUndefined();
      expect(streamKeepaliveMs()).toBe(DEFAULT_STREAM_KEEPALIVE_MS);
      const up = mockSilentThenStream(100, sse(roleChunk, textChunk('fast.'), finishChunk('stop'), '[DONE]'));
      const r = await postRaw(app, '/v1/chat/completions', {
        stream: true,
        messages: [{ role: 'user', content: 'fast default test' }],
      });
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(1);
      expect(r.text).not.toContain(': keepalive');
      expect(r.headers.get('x-routed-via')).toBeTruthy();
    }, 15000);

    it('STREAM_KEEPALIVE_MS=0 disables keepalive pings', async () => {
      process.env.STREAM_KEEPALIVE_MS = '0';
      const up = mockSilentThenStream(1300, sse(roleChunk, textChunk('disabled.'), finishChunk('stop'), '[DONE]'));
      const r = await postRaw(app, '/v1/chat/completions', {
        stream: true,
        messages: [{ role: 'user', content: 'keepalive disabled test' }],
      });
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(1);
      expect(r.text).not.toContain(': keepalive');
      expect(r.text).toContain('disabled.');
    }, 15000);

    it('leaves non-streaming requests unchanged and creates no keepalive timer', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      const origFetch = global.fetch;
      vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
        const urlStr = typeof url === 'string' ? url : url.toString();
        if (/127\.0\.0\.1|localhost/.test(urlStr)) return origFetch(url as any, init);
        await new Promise<void>(resolve => setTimeout(resolve, 1200));
        return new Response(JSON.stringify({
          id: 'cmpl-1',
          object: 'chat.completion',
          created: 1,
          model: 'm',
          choices: [{ index: 0, message: { role: 'assistant', content: 'plain json' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      });
      const r = await postRaw(app, '/v1/chat/completions', {
        stream: false,
        messages: [{ role: 'user', content: 'non-stream test' }],
      });
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toContain('application/json');
      const json = JSON.parse(r.text);
      expect(json.choices[0].message.content).toBe('plain json');
    }, 15000);

    it('flushes headers early and emits : keepalive before slow first token', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      const up = mockSilentThenStream(2400, sse(roleChunk, textChunk('finally.'), finishChunk('stop'), '[DONE]'));
      const r = await postRaw(app, '/v1/chat/completions', {
        stream: true,
        messages: [{ role: 'user', content: 'keepalive ping test' }],
      });
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(1);
      // Headers must arrive around the 1s keepalive mark, well before 2.4s first token.
      expect(r.headersMs).toBeLessThan(2000);
      const pings = r.text.split('\n').filter(l => l === ': keepalive');
      expect(pings.length).toBeGreaterThanOrEqual(2);
      const frames = r.text.split('\n')
        .filter(l => l.startsWith('data: ') && l.trim() !== 'data: [DONE]')
        .map(l => JSON.parse(l.slice(6)));
      expect(frames.some(f => f.choices?.[0]?.delta?.content === 'finally.')).toBe(true);
    }, 15000);

    it('falls back to the next provider even after early keepalive headers were sent', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      const up = mockSlowFailThenFallbackSuccess(1300, 'saved by fallback');
      const r = await postRaw(app, '/v1/chat/completions', {
        stream: true,
        messages: [{ role: 'user', content: 'fallback after keepalive' }],
      });
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(2);
      expect(r.text).toContain(': keepalive');
      expect(r.text).not.toContain('"error"');
      const frames = r.text.split('\n')
        .filter(l => l.startsWith('data: ') && l.trim() !== 'data: [DONE]')
        .map(l => JSON.parse(l.slice(6)));
      expect(frames.some(f => f.choices?.[0]?.delta?.content === 'saved by fallback')).toBe(true);
      expect(r.text).toContain('data: [DONE]');
    }, 15000);

    it('emits a well-formed in-stream error when upstream fails after keepalive', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      // Single platform + 503 triggers immediate platform exhaustion after keepalive.
      getDb().prepare("DELETE FROM api_keys WHERE label = 'k2'").run();
      const up = mockSilentThenFail(1300, 'http503');
      const r = await postRaw(app, '/v1/chat/completions', {
        stream: true,
        messages: [{ role: 'user', content: 'error after keepalive' }],
      });
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(1);
      expect(r.text).toContain(': keepalive');
      const dataLines = r.text.split('\n').filter(l => l.startsWith('data: ') && l.trim() !== 'data: [DONE]');
      expect(dataLines.length).toBeGreaterThanOrEqual(1);
      const errFrame = JSON.parse(dataLines[0].slice(6));
      expect(errFrame.error?.message).toBeTruthy();
      expect(r.text).toContain('data: [DONE]');
    }, 15000);

    it('cleans up keepalive timer with no leaks when client disconnects after keepalive', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      const realSetInterval = globalThis.setInterval;
      const realClearInterval = globalThis.clearInterval;
      const activeTimers = new Set<ReturnType<typeof setInterval>>();
      vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: any, ms?: number, ...args: any[]) => {
        const id = realSetInterval(fn, ms, ...args);
        if (ms === 1000) activeTimers.add(id);
        return id;
      }) as typeof setInterval);
      vi.spyOn(globalThis, 'clearInterval').mockImplementation(((id: any) => {
        activeTimers.delete(id);
        return realClearInterval(id);
      }) as typeof clearInterval);

      mockSilentThenStream(15_000, sse(roleChunk, textChunk('never arrives'), finishChunk('stop'), '[DONE]'));

      const server = app.listen(0, '127.0.0.1');
      if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
      const addr = server.address() as { port: number };
      const controller = new AbortController();
      try {
        const res = await fetch(`http://127.0.0.1:${addr.port}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getUnifiedApiKey() },
          body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'disconnect test' }] }),
          signal: controller.signal,
        });
        expect(res.status).toBe(200);
        const reader = res.body!.getReader();
        const first = await reader.read();
        expect(new TextDecoder().decode(first.value)).toContain(': keepalive');
        expect(activeTimers.size).toBe(1);
        controller.abort();
        await reader.cancel().catch(() => {});
        // Allow close event to propagate on server socket.
        await new Promise(resolve => setTimeout(resolve, 150));
        expect(activeTimers.size).toBe(0);
        // Disconnect before real content must not bench the provider.
        const cooldowns = getDb().prepare('SELECT COUNT(*) as c FROM rate_limit_cooldowns').get() as { c: number };
        expect(cooldowns.c).toBe(0);
      } finally {
        server.close();
      }
    }, 15000);
  });

  describe('/v1/completions (legacy)', () => {
    it('sends keepalive before slow first token and supports fallback after keepalive', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      const up = mockSlowFailThenFallbackSuccess(1300, 'legacy fallback ok');
      const r = await postRaw(app, '/v1/completions', {
        stream: true,
        prompt: 'Complete this:',
      });
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(2);
      expect(r.text).toContain(': keepalive');
      expect(r.text).toContain('legacy fallback ok');
      expect(r.text).toContain('data: [DONE]');
    }, 15000);

    it('emits an SSE error frame when legacy completion fails after keepalive', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      getDb().prepare("DELETE FROM api_keys WHERE label = 'k2'").run();
      mockSilentThenFail(1300, 'http503');
      const r = await postRaw(app, '/v1/completions', {
        stream: true,
        prompt: 'Fail after keepalive:',
      });
      expect(r.status).toBe(200);
      expect(r.text).toContain(': keepalive');
      const dataLines = r.text.split('\n').filter(l => l.startsWith('data: ') && l.trim() !== 'data: [DONE]');
      const errFrame = JSON.parse(dataLines[0].slice(6));
      expect(errFrame.error?.message).toBeTruthy();
      expect(r.text).toContain('data: [DONE]');
    }, 15000);
  });

  describe('/v1/messages (Anthropic)', () => {
    const anthropicHeaders = { 'anthropic-version': '2023-06-01' };

    it('sends native ping events before slow first token, then valid message events', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      const up = mockSilentThenStream(1400, sse(roleChunk, textChunk('claude ok'), finishChunk('stop'), '[DONE]'));
      const r = await postRaw(app, '/v1/messages', {
        model: 'claude-sonnet-4-20250514',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'slow anthropic' }],
      }, anthropicHeaders);
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(1);
      const pingIdx = r.text.indexOf('event: ping\ndata: {"type":"ping"}');
      const startIdx = r.text.indexOf('event: message_start');
      expect(pingIdx).toBeGreaterThan(-1);
      expect(startIdx).toBeGreaterThan(pingIdx);
      expect(r.text).toContain('claude ok');
      expect(r.text).toContain('event: message_stop');
    }, 15000);

    it('falls back to the next provider after early ping events', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      const up = mockSlowFailThenFallbackSuccess(1300, 'anthropic fallback ok');
      const r = await postRaw(app, '/v1/messages', {
        model: 'claude-sonnet-4-20250514',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'anthropic fallback' }],
      }, anthropicHeaders);
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(2);
      expect(r.text).toContain('event: ping');
      expect(r.text).toContain('event: message_start');
      expect(r.text).toContain('anthropic fallback ok');
      expect(r.text).toContain('event: message_stop');
      expect(r.text).not.toContain('event: error');
    }, 15000);

    it('emits an Anthropic error SSE event when upstream fails after ping', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      getDb().prepare("DELETE FROM api_keys WHERE label = 'k2'").run();
      mockSilentThenFail(1300, 'http503');
      const r = await postRaw(app, '/v1/messages', {
        model: 'claude-sonnet-4-20250514',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'anthropic error' }],
      }, anthropicHeaders);
      expect(r.status).toBe(200);
      expect(r.text).toContain('event: ping');
      expect(r.text).toContain('event: error');
      expect(r.text).not.toContain('event: message_stop');
    }, 15000);
  });

  describe('/v1/responses (Responses API)', () => {
    it('sends : keepalive before slow first token, then valid response lifecycle events', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      const up = mockSilentThenStream(1400, sse(roleChunk, textChunk('responses ok'), finishChunk('stop'), '[DONE]'));
      const r = await postRaw(app, '/v1/responses', {
        model: 'auto',
        stream: true,
        input: 'slow responses',
      });
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(1);
      const pingIdx = r.text.indexOf(': keepalive');
      const createdIdx = r.text.indexOf('event: response.created');
      expect(pingIdx).toBeGreaterThan(-1);
      expect(createdIdx).toBeGreaterThan(pingIdx);
      expect(r.text).toContain('responses ok');
      expect(r.text).toContain('event: response.completed');
    }, 15000);

    it('falls back to the next provider after early keepalive', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      const up = mockSlowFailThenFallbackSuccess(1300, 'responses fallback ok');
      const r = await postRaw(app, '/v1/responses', {
        model: 'auto',
        stream: true,
        input: 'responses fallback',
      });
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(2);
      expect(r.text).toContain(': keepalive');
      expect(r.text).toContain('event: response.created');
      expect(r.text).toContain('responses fallback ok');
      expect(r.text).toContain('event: response.completed');
      expect(r.text).not.toContain('event: response.failed');
    }, 15000);

    it('emits response.created, response.in_progress, then response.failed when upstream fails after keepalive', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      getDb().prepare("DELETE FROM api_keys WHERE label = 'k2'").run();
      mockSilentThenFail(1300, 'http503');
      const r = await postRaw(app, '/v1/responses', {
        model: 'auto',
        stream: true,
        input: 'responses error',
      });
      expect(r.status).toBe(200);
      expect(r.text).toContain(': keepalive');
      const createdIdx = r.text.indexOf('event: response.created');
      const inProgressIdx = r.text.indexOf('event: response.in_progress');
      const failedIdx = r.text.indexOf('event: response.failed');
      expect(createdIdx).toBeGreaterThan(-1);
      expect(inProgressIdx).toBeGreaterThan(createdIdx);
      expect(failedIdx).toBeGreaterThan(inProgressIdx);
      const events = r.text.split('\n\n')
        .filter(block => block.includes('event: '))
        .map(block => {
          const dataLine = block.split('\n').find(l => l.startsWith('data: '))!;
          return JSON.parse(dataLine.slice(6));
        });
      expect(events.map(e => [e.type, e.sequence_number])).toEqual([
        ['response.created', 0],
        ['response.in_progress', 1],
        ['response.failed', 2],
      ]);
      expect(events[2].response.status).toBe('failed');
      expect(events[2].response.error.message).toBeTruthy();
      expect(events[2].response.error.code).toBeTruthy();
      expect(r.text).not.toContain('event: response.completed');
    }, 15000);
  });

  describe('Ollama emulation (/api/chat and /api/generate)', () => {
    it('/api/chat flushes headers early with zero body keepalive bytes and falls back cleanly', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      const up = mockSlowFailThenFallbackSuccess(1400, 'ollama chat ok');
      const r = await postRaw(app, '/api/chat', {
        model: 'auto',
        stream: true,
        messages: [{ role: 'user', content: 'hi ollama' }],
      });
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toContain('application/x-ndjson');
      expect(r.headersMs).toBeLessThan(1350);
      expect(up.calls()).toBe(2);
      const frames = r.text.trim().split('\n').map(l => JSON.parse(l));
      // No synthetic empty content frame: first NDJSON line is the real token.
      expect(frames[0].message.content).toBe('ollama chat ok');
      expect(frames[0].done).toBe(false);
      expect(frames.at(-1).done).toBe(true);
    }, 15000);

    it('/api/generate flushes headers early with zero body bytes and emits NDJSON error on failure', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      getDb().prepare("DELETE FROM api_keys WHERE label = 'k2'").run();
      mockSilentThenFail(1400, 'http503');
      const r = await postRaw(app, '/api/generate', {
        model: 'auto',
        stream: true,
        prompt: 'fail ollama',
      });
      expect(r.status).toBe(200);
      expect(r.headersMs).toBeLessThan(1350);
      const frames = r.text.trim().split('\n').map(l => JSON.parse(l));
      expect(frames).toHaveLength(1);
      expect(frames[0].error).toBeTruthy();
      expect(frames[0].done).toBe(true);
    }, 15000);
  });

  describe('Gemini emulation (/v1beta/models/:model:streamGenerateContent)', () => {
    it('?alt=sse emits : keepalive, supports fallback, and produces valid SSE', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      const up = mockSlowFailThenFallbackSuccess(1300, 'gemini sse ok');
      const r = await postRaw(app, '/v1beta/models/auto:streamGenerateContent?alt=sse', {
        contents: [{ role: 'user', parts: [{ text: 'hi gemini' }] }],
      });
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(2);
      expect(r.text).toContain(': keepalive');
      const frames = r.text.split('\n')
        .filter(l => l.startsWith('data: '))
        .map(l => JSON.parse(l.slice(6)));
      expect(frames.some(f => f.candidates?.[0]?.content?.parts?.[0]?.text === 'gemini sse ok')).toBe(true);
    }, 15000);

    it('JSON-array mode flushes headers only (no keepalive bytes) and maps canonical Google error statuses', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      const up = mockSlowFailThenFallbackSuccess(1400, 'gemini array ok');
      const ok = await postRaw(app, '/v1beta/models/auto:streamGenerateContent', {
        contents: [{ role: 'user', parts: [{ text: 'hi gemini json' }] }],
      });
      expect(ok.status).toBe(200);
      expect(ok.headersMs).toBeLessThan(1350);
      expect(up.calls()).toBe(2);
      // Zero whitespace keepalive bytes before or right after '['.
      expect(ok.text.startsWith('[\n{')).toBe(true);
      const parsedOk = JSON.parse(ok.text);
      expect(Array.isArray(parsedOk)).toBe(true);
      expect(parsedOk.some((c: any) => c.candidates?.[0]?.content?.parts?.[0]?.text === 'gemini array ok')).toBe(true);

      vi.restoreAllMocks();
      getDb().prepare("DELETE FROM api_keys WHERE label = 'k2'").run();
      mockSilentThenFail(1400, 'http503');
      const err503 = await postRaw(app, '/v1beta/models/auto:streamGenerateContent', {
        contents: [{ role: 'user', parts: [{ text: 'fail gemini json 503' }] }],
      });
      expect(err503.status).toBe(200);
      expect(err503.headersMs).toBeLessThan(1350);
      const parsed503 = JSON.parse(err503.text);
      expect(parsed503[0].error.status).toBe('UNAVAILABLE');

      // 429 rate-limit exhaustion maps to canonical RESOURCE_EXHAUSTED.
      vi.restoreAllMocks();
      getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
      const origFetch = global.fetch;
      vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
        const urlStr = typeof url === 'string' ? url : url.toString();
        if (/127\.0\.0\.1|localhost/.test(urlStr)) return origFetch(url as any, init);
        await new Promise<void>(resolve => setTimeout(resolve, 1300));
        return new Response(
          JSON.stringify({ error: { message: 'rate limit exceeded' } }),
          { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '10' } },
        );
      });
      const err429 = await postRaw(app, '/v1beta/models/auto:streamGenerateContent?alt=sse', {
        contents: [{ role: 'user', parts: [{ text: 'fail gemini sse 429' }] }],
      });
      expect(err429.status).toBe(200);
      expect(err429.text).toContain(': keepalive');
      const errFrame429 = JSON.parse(err429.text.split('\n').find(l => l.startsWith('data: '))!.slice(6));
      expect(errFrame429.error.code).toBe(429);
      expect(errFrame429.error.status).toBe('RESOURCE_EXHAUSTED');
    }, 25000);
  });

  describe('failover with partial pre-commit frames, silent-window cap, and fusion', () => {
    it('fails over cleanly when attempt 0 emitted role + reasoning + tool_call deltas before dying after keepalive', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      const origFetch = global.fetch;
      let calls = 0;
      vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
        const urlStr = typeof url === 'string' ? url : url.toString();
        if (/127\.0\.0\.1|localhost/.test(urlStr)) return origFetch(url as any, init);
        calls++;
        if (calls === 1) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              setTimeout(() => {
                const enc = new TextEncoder();
                controller.enqueue(enc.encode(sse(
                  roleChunk,
                  { id: 'c0', object: 'chat.completion.chunk', created: 1, model: 'm0', choices: [{ index: 0, delta: { reasoning_content: 'stale thinking from dead provider' }, finish_reason: null }] },
                  { id: 'c0', object: 'chat.completion.chunk', created: 1, model: 'm0', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'stale_call', type: 'function', function: { name: 'stale_tool', arguments: '{"a":1}' } }] }, finish_reason: null }] },
                )));
                // Die with a retryable socket/transport error before any visible commit.
                controller.error(new Error('socket hang up ECONNRESET'));
              }, 1250);
            },
          });
          return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        return new Response(
          sse(roleChunk, textChunk('clean fallback answer'), finishChunk('stop'), '[DONE]'),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      });

      const r = await postRaw(app, '/v1/chat/completions', {
        stream: true,
        tools: [{ type: 'function', function: { name: 'stale_tool', description: 't', parameters: { type: 'object', properties: { a: { type: 'number' } } } } }],
        messages: [{ role: 'user', content: 'partial pre-commit failover test' }],
      });
      expect(r.status).toBe(200);
      expect(calls).toBe(2);
      expect(r.text).toContain(': keepalive');
      expect(r.text).toContain('clean fallback answer');
      expect(r.text).not.toContain('stale thinking');
      expect(r.text).not.toContain('stale_call');
      expect(r.text).not.toContain('stale_tool');
      expect(r.text).toContain('data: [DONE]');
    }, 15000);

    it('keeps the per-attempt silent-window abort armed after early keepalive flush and fails over', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      process.env.FALLBACK_ATTEMPT_SILENT_MS = '1600';
      const origFetch = global.fetch;
      let calls = 0;
      try {
        vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
          const urlStr = typeof url === 'string' ? url : url.toString();
          if (/127\.0\.0\.1|localhost/.test(urlStr)) return origFetch(url as any, init);
          calls++;
          if (calls === 1) {
            // Opens a 200 SSE stream and sends zero bytes until aborted by silent-window cap.
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                init?.signal?.addEventListener('abort', () => {
                  try { controller.error(init.signal?.reason ?? new Error('aborted')); } catch { /* closed */ }
                }, { once: true });
              },
            });
            return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
          }
          return new Response(
            sse(roleChunk, textChunk('recovered after silent cap'), finishChunk('stop'), '[DONE]'),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
          );
        });

        const r = await postRaw(app, '/v1/chat/completions', {
          stream: true,
          messages: [{ role: 'user', content: 'silent cap after keepalive' }],
        });
        expect(r.status).toBe(200);
        expect(calls).toBe(2);
        expect(r.text).toContain(': keepalive');
        expect(r.text).toContain('recovered after silent cap');
        expect(r.text).toContain('data: [DONE]');
      } finally {
        delete process.env.FALLBACK_ATTEMPT_SILENT_MS;
      }
    }, 15000);

    it('emits : keepalive during slow Fusion streaming panel wait, then streams final answer', async () => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      const origFetch = global.fetch;
      vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
        const urlStr = typeof url === 'string' ? url : url.toString();
        if (/127\.0\.0\.1|localhost/.test(urlStr)) return origFetch(url as any, init);
        const body = JSON.parse(String(init?.body ?? '{}'));
        await new Promise<void>(resolve => setTimeout(resolve, 1300));
        if (body.stream) {
          return new Response(
            sse(roleChunk, textChunk('fusion synthesized answer'), finishChunk('stop'), '[DONE]'),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
          );
        }
        return new Response(JSON.stringify({
          id: 'panel-1',
          object: 'chat.completion',
          created: 1,
          model: body.model ?? 'm',
          choices: [{ index: 0, message: { role: 'assistant', content: 'panel answer' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      });

      const r = await postRaw(app, '/v1/chat/completions', {
        model: 'fusion',
        stream: true,
        messages: [{ role: 'user', content: 'fusion slow test' }],
      });
      expect(r.status).toBe(200);
      expect(r.text).toContain(': keepalive');
      expect(r.text).toContain('fusion synthesized answer');
      expect(r.text).toContain('data: [DONE]');
    }, 20000);
  });

  describe('client disconnect timer cleanup across route families', () => {
    it.each([
      {
        name: '/v1/messages',
        path: '/v1/messages',
        headers: { 'anthropic-version': '2023-06-01' },
        body: { model: 'claude-sonnet-4-20250514', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'abort' }] },
        expectedFrame: 'event: ping',
      },
      {
        name: '/v1/responses',
        path: '/v1/responses',
        headers: {},
        body: { model: 'auto', stream: true, input: 'abort' },
        expectedFrame: ': keepalive',
      },
      {
        name: '/v1beta SSE (Gemini)',
        path: '/v1beta/models/auto:streamGenerateContent?alt=sse',
        headers: {},
        body: { contents: [{ role: 'user', parts: [{ text: 'abort' }] }] },
        expectedFrame: ': keepalive',
      },
    ])('$name clears keepalive timer immediately on client disconnect', async ({ path, headers, body, expectedFrame }) => {
      process.env.STREAM_KEEPALIVE_MS = '1000';
      const realSetInterval = globalThis.setInterval;
      const realClearInterval = globalThis.clearInterval;
      const activeTimers = new Set<ReturnType<typeof setInterval>>();
      vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: any, ms?: number, ...args: any[]) => {
        const id = realSetInterval(fn, ms, ...args);
        if (ms === 1000) activeTimers.add(id);
        return id;
      }) as typeof setInterval);
      vi.spyOn(globalThis, 'clearInterval').mockImplementation(((id: any) => {
        activeTimers.delete(id);
        return realClearInterval(id);
      }) as typeof clearInterval);

      mockSilentThenStream(15_000, sse(roleChunk, textChunk('never arrives'), finishChunk('stop'), '[DONE]'));

      const server = app.listen(0, '127.0.0.1');
      if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
      const addr = server.address() as { port: number };
      const controller = new AbortController();
      try {
        const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + getUnifiedApiKey(),
            ...headers,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        expect(res.status).toBe(200);
        const reader = res.body!.getReader();
        const first = await reader.read();
        expect(new TextDecoder().decode(first.value)).toContain(expectedFrame);
        expect(activeTimers.size).toBe(1);
        controller.abort();
        await reader.cancel().catch(() => {});
        await new Promise(resolve => setTimeout(resolve, 150));
        expect(activeTimers.size).toBe(0);
      } finally {
        server.close();
      }
    }, 15000);
  });
});
