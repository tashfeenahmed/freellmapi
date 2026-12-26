import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey, setSetting } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { RECOMMENDED_STREAM_KEEPALIVE_MS, streamKeepaliveMs } from '../../lib/stream-keepalive.js';

// #1642 / #2217: Streaming keep-alive across every streaming route:
//   - /v1/chat/completions (OpenAI Chat Completions + Fusion)
//   - /v1/completions (OpenAI Legacy Completions)
//   - /v1/messages (Anthropic Messages)
//   - /v1/responses (OpenAI Responses)
//   - /api/chat and /api/generate (Ollama NDJSON emulation)
//   - /v1beta/models/:model:streamGenerateContent (Gemini SSE + JSON array)
//
// Verifies:
//   1. Off by default (unset): no early headers, no keepalive frames, slow
//      first tokens and slow failures behave identically to main.
//   2. Opt-in with STREAM_KEEPALIVE_MS=10000: slow first token gets early 200
//      headers (and SSE keepalive frames; header-only flush for non-SSE).
//   3. Fallback to another provider still works after early keepalive headers
//      (including after partial role/reasoning/tool-call frames and after the
//      per-attempt silent-window abort).
//   4. Exhaustion / upstream error after keepalive ends with a valid in-stream
//      error per protocol (including Responses created/in_progress skeleton
//      and canonical Gemini status names).
//   5. Non-streaming requests are unchanged; client disconnect cleans up
//      keepalive timers with zero leaks and no provider benching.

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

/**
 * Starts a POST request against the Express app using fake timers and lets the
 * caller drive clock advancement via `onStarted(headersArrived)` before the
 * response body finishes.
 */
const flushIo = () => new Promise<void>(resolve => setImmediate(resolve));

async function postWithClock(
  app: Express,
  path: string,
  body: unknown,
  opts: {
    headers?: Record<string, string>;
    entered: Promise<void>;
    drive: (state: { headersResolved: () => boolean }) => Promise<void>;
  },
) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  let headersResolved = false;
  try {
    const reqPromise = fetch(`http://127.0.0.1:${addr.port}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + getUnifiedApiKey(),
        ...opts.headers,
      },
      body: JSON.stringify(body),
    }).then(async (res) => {
      headersResolved = true;
      const text = await res.text();
      return { status: res.status, headers: res.headers, text };
    });

    // If the router rejects before dispatch, fail on that HTTP response. Waiting
    // only for the mock would strand the test with an undriven fake clock.
    await Promise.race([opts.entered, reqPromise.then(res => {
      throw new Error(`Request ended before reaching the fixture upstream (HTTP ${res.status}): ${res.text.slice(0, 300)}`);
    })]);
    await opts.drive({ headersResolved: () => headersResolved });
    return await reqPromise;
  } finally {
    server.close();
  }
}

/** Upstream whose first SSE bytes arrive after `delayMs`. */
function mockSilentThenStream(delayMs: number, body: string) {
  const origFetch = global.fetch;
  let calls = 0;
  let resolveEntered!: () => void;
  const entered = new Promise<void>(resolve => { resolveEntered = resolve; });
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
        resolveEntered();
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  return { calls: () => calls, entered };
}

/** Upstream that waits `delayMs` silently, then returns HTTP 503 / 429 / stream error. */
function mockSilentThenFail(delayMs: number, mode: 'http503' | 'http429' | 'stream-error') {
  const origFetch = global.fetch;
  let calls = 0;
  let resolveEntered!: () => void;
  const entered = new Promise<void>(resolve => { resolveEntered = resolve; });
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (/127\.0\.0\.1|localhost/.test(urlStr)) return origFetch(url as any, init);
    calls++;
    if (calls === 1) resolveEntered();
    if (mode === 'http503' || mode === 'http429') {
      await new Promise<void>(resolve => setTimeout(resolve, delayMs));
      const status = mode === 'http503' ? 503 : 429;
      return new Response(
        JSON.stringify({ error: { message: mode === 'http503' ? 'upstream overloaded' : 'rate limit exceeded' } }),
        { status, headers: { 'Content-Type': 'application/json', ...(status === 429 ? { 'Retry-After': '10' } : {}) } },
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
  return { calls: () => calls, entered };
}

/**
 * First attempt waits `delayMs` silently then fails with a retryable 503 (after
 * keepalive headers have already been flushed); second attempt succeeds cleanly.
 */
function mockSlowFailThenFallbackSuccess(delayMs: number, fallbackText: string) {
  const origFetch = global.fetch;
  let calls = 0;
  let resolveEntered!: () => void;
  const entered = new Promise<void>(resolve => { resolveEntered = resolve; });
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (/127\.0\.0\.1|localhost/.test(urlStr)) return origFetch(url as any, init);
    calls++;
    if (calls === 1) {
      resolveEntered();
      await new Promise<void>(resolve => setTimeout(resolve, delayMs));
      return new Response(
        JSON.stringify({ error: { message: 'temporary upstream outage' } }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      );
    }
    const body = sse(roleChunk, textChunk(fallbackText), finishChunk('stop'), '[DONE]');
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  return { calls: () => calls, entered };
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
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete process.env.STREAM_KEEPALIVE_MS;
  });

  describe('default-off behavior (STREAM_KEEPALIVE_MS unset)', () => {
    it('holds headers until first token at 20s and emits zero keepalive frames', async () => {
      expect(process.env.STREAM_KEEPALIVE_MS).toBeUndefined();
      expect(streamKeepaliveMs()).toBe(0);
      expect(RECOMMENDED_STREAM_KEEPALIVE_MS).toBe(10_000);

      const up = mockSilentThenStream(20_000, sse(roleChunk, textChunk('after 20s.'), finishChunk('stop'), '[DONE]'));
      let headersAt15s = false;
      const r = await postWithClock(app, '/v1/chat/completions', {
        stream: true,
        messages: [{ role: 'user', content: 'default off slow stream' }],
      }, {
        entered: up.entered,
        drive: async ({ headersResolved }) => {
          await vi.advanceTimersByTimeAsync(15_000);
          headersAt15s = headersResolved();
          await vi.advanceTimersByTimeAsync(6_000);
        },
      });
      expect(headersAt15s).toBe(false);
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(1);
      expect(r.headers.get('x-routed-via')).toBeTruthy();
      expect(r.text).not.toContain(': keepalive');
      expect(r.text).toContain('after 20s.');
    });

    it('preserves non-200 HTTP status and Retry-After on slow failure when unset', async () => {
      expect(process.env.STREAM_KEEPALIVE_MS).toBeUndefined();
      getDb().prepare("DELETE FROM api_keys WHERE label = 'k2'").run();
      // Keep one groq model enabled so 429 exhausts cleanly on attempt 0.
      getDb().prepare("UPDATE models SET enabled = CASE WHEN platform = 'groq' AND model_id = 'llama-3.3-70b-versatile' THEN 1 ELSE 0 END").run();
      try {
        const up = mockSilentThenFail(15_000, 'http429');
        const r = await postWithClock(app, '/v1/chat/completions', {
          stream: true,
          messages: [{ role: 'user', content: 'default off slow 429' }],
        }, {
          entered: up.entered,
          drive: async () => {
            await vi.advanceTimersByTimeAsync(16_000);
          },
        });
        expect(r.status).toBe(429);
        expect(r.headers.get('content-type')).toContain('application/json');
        expect(r.headers.get('retry-after')).toBeTruthy();
        expect(r.text).not.toContain(': keepalive');
      } finally {
        getDb().prepare('UPDATE models SET enabled = 1').run();
      }
    });
  });

  describe('/v1/chat/completions (STREAM_KEEPALIVE_MS=10000)', () => {
    it('STREAM_KEEPALIVE_MS=0 explicitly disables keepalive pings', async () => {
      process.env.STREAM_KEEPALIVE_MS = '0';
      const up = mockSilentThenStream(15_000, sse(roleChunk, textChunk('disabled.'), finishChunk('stop'), '[DONE]'));
      let headersAt12s = false;
      const r = await postWithClock(app, '/v1/chat/completions', {
        stream: true,
        messages: [{ role: 'user', content: 'keepalive disabled test' }],
      }, {
        entered: up.entered,
        drive: async ({ headersResolved }) => {
          await vi.advanceTimersByTimeAsync(12_000);
          headersAt12s = headersResolved();
          await vi.advanceTimersByTimeAsync(4_000);
        },
      });
      expect(headersAt12s).toBe(false);
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(1);
      expect(r.text).not.toContain(': keepalive');
      expect(r.text).toContain('disabled.');
    });

    it('leaves non-streaming requests unchanged even with STREAM_KEEPALIVE_MS=10000', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      const origFetch = global.fetch;
      let resolveEntered!: () => void;
      const entered = new Promise<void>(resolve => { resolveEntered = resolve; });
      vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
        const urlStr = typeof url === 'string' ? url : url.toString();
        if (/127\.0\.0\.1|localhost/.test(urlStr)) return origFetch(url as any, init);
        resolveEntered();
        await new Promise<void>(resolve => setTimeout(resolve, 15_000));
        return new Response(JSON.stringify({
          id: 'cmpl-1',
          object: 'chat.completion',
          created: 1,
          model: 'm',
          choices: [{ index: 0, message: { role: 'assistant', content: 'plain json' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      });
      const r = await postWithClock(app, '/v1/chat/completions', {
        stream: false,
        messages: [{ role: 'user', content: 'non-stream test' }],
      }, {
        entered,
        drive: async () => {
          await vi.advanceTimersByTimeAsync(16_000);
        },
      });
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toContain('application/json');
      const json = JSON.parse(r.text);
      expect(json.choices[0].message.content).toBe('plain json');
    });

    it('flushes headers early at 10s and emits : keepalive before slow 25s first token', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      const up = mockSilentThenStream(25_000, sse(roleChunk, textChunk('finally.'), finishChunk('stop'), '[DONE]'));
      let headersAt11s = false;
      const r = await postWithClock(app, '/v1/chat/completions', {
        stream: true,
        messages: [{ role: 'user', content: 'keepalive ping test' }],
      }, {
        entered: up.entered,
        drive: async ({ headersResolved }) => {
          await vi.advanceTimersByTimeAsync(11_000);
          for (let i = 0; i < 10 && !headersResolved(); i++) await flushIo();
          headersAt11s = headersResolved();
          await vi.advanceTimersByTimeAsync(15_000);
        },
      });
      expect(headersAt11s).toBe(true);
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(1);
      const pings = r.text.split('\n').filter(l => l === ': keepalive');
      expect(pings.length).toBe(2);
      const frames = r.text.split('\n')
        .filter(l => l.startsWith('data: ') && l.trim() !== 'data: [DONE]')
        .map(l => JSON.parse(l.slice(6)));
      expect(frames.some(f => f.choices?.[0]?.delta?.content === 'finally.')).toBe(true);
    });

    it('falls back to the next provider even after early keepalive headers were sent', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      const up = mockSlowFailThenFallbackSuccess(13_000, 'saved by fallback');
      const r = await postWithClock(app, '/v1/chat/completions', {
        stream: true,
        messages: [{ role: 'user', content: 'fallback after keepalive' }],
      }, {
        entered: up.entered,
        drive: async () => {
          await vi.advanceTimersByTimeAsync(10_500);
          await vi.advanceTimersByTimeAsync(3_500);
        },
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
    });

    it('emits a well-formed in-stream error when upstream fails after keepalive', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      getDb().prepare("DELETE FROM api_keys WHERE label = 'k2'").run();
      const up = mockSilentThenFail(13_000, 'http503');
      const r = await postWithClock(app, '/v1/chat/completions', {
        stream: true,
        messages: [{ role: 'user', content: 'error after keepalive' }],
      }, {
        entered: up.entered,
        drive: async () => {
          await vi.advanceTimersByTimeAsync(10_500);
          await vi.advanceTimersByTimeAsync(3_500);
        },
      });
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(1);
      expect(r.text).toContain(': keepalive');
      const dataLines = r.text.split('\n').filter(l => l.startsWith('data: ') && l.trim() !== 'data: [DONE]');
      expect(dataLines.length).toBeGreaterThanOrEqual(1);
      const errFrame = JSON.parse(dataLines[0].slice(6));
      expect(errFrame.error?.message).toBeTruthy();
      expect(r.text).toContain('data: [DONE]');
    });

    it('cleans up keepalive timer with no leaks when client disconnects after keepalive', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      const origSetInterval = globalThis.setInterval;
      const origClearInterval = globalThis.clearInterval;
      const activeTimers = new Set<ReturnType<typeof setInterval>>();
      vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: any, ms?: number, ...args: any[]) => {
        const id = origSetInterval(fn, ms, ...args);
        if (ms === 10_000) activeTimers.add(id);
        return id;
      }) as typeof setInterval);
      vi.spyOn(globalThis, 'clearInterval').mockImplementation(((id: any) => {
        activeTimers.delete(id);
        return origClearInterval(id);
      }) as typeof clearInterval);

      const up = mockSilentThenStream(60_000, sse(roleChunk, textChunk('never arrives'), finishChunk('stop'), '[DONE]'));

      const server = app.listen(0, '127.0.0.1');
      if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
      const addr = server.address() as { port: number };
      const controller = new AbortController();
      try {
        const resPromise = fetch(`http://127.0.0.1:${addr.port}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getUnifiedApiKey() },
          body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'disconnect test' }] }),
          signal: controller.signal,
        });
        await up.entered;
        await vi.advanceTimersByTimeAsync(10_500);
        const res = await resPromise;
        expect(res.status).toBe(200);
        const reader = res.body!.getReader();
        const first = await reader.read();
        expect(new TextDecoder().decode(first.value)).toContain(': keepalive');
        expect(activeTimers.size).toBe(1);
        controller.abort();
        await reader.cancel().catch(() => {});
        // Keep fake timers + clearInterval spy active while socket close propagates via I/O ticks.
        for (let i = 0; i < 20 && activeTimers.size > 0; i++) await flushIo();
        expect(activeTimers.size).toBe(0);
        const cooldowns = getDb().prepare('SELECT COUNT(*) as c FROM rate_limit_cooldowns').get() as { c: number };
        expect(cooldowns.c).toBe(0);
      } finally {
        server.close();
      }
    });
  });

  describe('/v1/completions (legacy, STREAM_KEEPALIVE_MS=10000)', () => {
    it('sends keepalive before slow first token and supports fallback after keepalive', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      const up = mockSlowFailThenFallbackSuccess(13_000, 'legacy fallback ok');
      const r = await postWithClock(app, '/v1/completions', {
        stream: true,
        prompt: 'Complete this:',
      }, {
        entered: up.entered,
        drive: async () => {
          await vi.advanceTimersByTimeAsync(10_500);
          await vi.advanceTimersByTimeAsync(3_500);
        },
      });
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(2);
      expect(r.text).toContain(': keepalive');
      expect(r.text).toContain('legacy fallback ok');
      expect(r.text).toContain('data: [DONE]');
    });

    it('emits an SSE error frame when legacy completion fails after keepalive', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      getDb().prepare("DELETE FROM api_keys WHERE label = 'k2'").run();
      const up = mockSilentThenFail(13_000, 'http503');
      const r = await postWithClock(app, '/v1/completions', {
        stream: true,
        prompt: 'Fail after keepalive:',
      }, {
        entered: up.entered,
        drive: async () => {
          await vi.advanceTimersByTimeAsync(10_500);
          await vi.advanceTimersByTimeAsync(3_500);
        },
      });
      expect(r.status).toBe(200);
      expect(r.text).toContain(': keepalive');
      const dataLines = r.text.split('\n').filter(l => l.startsWith('data: ') && l.trim() !== 'data: [DONE]');
      const errFrame = JSON.parse(dataLines[0].slice(6));
      expect(errFrame.error?.message).toBeTruthy();
      expect(r.text).toContain('data: [DONE]');
    });
  });

  describe('/v1/messages (Anthropic, STREAM_KEEPALIVE_MS=10000)', () => {
    const anthropicHeaders = { 'anthropic-version': '2023-06-01' };

    it('sends native ping events before slow first token, then valid message events', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      const up = mockSilentThenStream(14_000, sse(roleChunk, textChunk('claude ok'), finishChunk('stop'), '[DONE]'));
      const r = await postWithClock(app, '/v1/messages', {
        model: 'claude-sonnet-4-20250514',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'slow anthropic' }],
      }, {
        headers: anthropicHeaders,
        entered: up.entered,
        drive: async () => {
          await vi.advanceTimersByTimeAsync(10_500);
          await vi.advanceTimersByTimeAsync(4_500);
        },
      });
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(1);
      const pingIdx = r.text.indexOf('event: ping\ndata: {"type":"ping"}');
      const startIdx = r.text.indexOf('event: message_start');
      expect(pingIdx).toBeGreaterThan(-1);
      expect(startIdx).toBeGreaterThan(pingIdx);
      expect(r.text).toContain('claude ok');
      expect(r.text).toContain('event: message_stop');
    });

    it('falls back to the next provider after early ping events', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      const up = mockSlowFailThenFallbackSuccess(13_000, 'anthropic fallback ok');
      const r = await postWithClock(app, '/v1/messages', {
        model: 'claude-sonnet-4-20250514',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'anthropic fallback' }],
      }, {
        headers: anthropicHeaders,
        entered: up.entered,
        drive: async () => {
          await vi.advanceTimersByTimeAsync(10_500);
          await vi.advanceTimersByTimeAsync(3_500);
        },
      });
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(2);
      expect(r.text).toContain('event: ping');
      expect(r.text).toContain('event: message_start');
      expect(r.text).toContain('anthropic fallback ok');
      expect(r.text).toContain('event: message_stop');
      expect(r.text).not.toContain('event: error');
    });

    it('emits an Anthropic error SSE event when upstream fails after ping', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      getDb().prepare("DELETE FROM api_keys WHERE label = 'k2'").run();
      const up = mockSilentThenFail(13_000, 'http503');
      const r = await postWithClock(app, '/v1/messages', {
        model: 'claude-sonnet-4-20250514',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'anthropic error' }],
      }, {
        headers: anthropicHeaders,
        entered: up.entered,
        drive: async () => {
          await vi.advanceTimersByTimeAsync(10_500);
          await vi.advanceTimersByTimeAsync(3_500);
        },
      });
      expect(r.status).toBe(200);
      expect(r.text).toContain('event: ping');
      expect(r.text).toContain('event: error');
      expect(r.text).not.toContain('event: message_stop');
    });
  });

  describe('/v1/responses (Responses API, STREAM_KEEPALIVE_MS=10000)', () => {
    it('sends : keepalive before slow first token, then valid response lifecycle events', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      const up = mockSilentThenStream(14_000, sse(roleChunk, textChunk('responses ok'), finishChunk('stop'), '[DONE]'));
      const r = await postWithClock(app, '/v1/responses', {
        model: 'auto',
        stream: true,
        input: 'slow responses',
      }, {
        entered: up.entered,
        drive: async () => {
          await vi.advanceTimersByTimeAsync(10_500);
          await vi.advanceTimersByTimeAsync(4_500);
        },
      });
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(1);
      const pingIdx = r.text.indexOf(': keepalive');
      const createdIdx = r.text.indexOf('event: response.created');
      expect(pingIdx).toBeGreaterThan(-1);
      expect(createdIdx).toBeGreaterThan(pingIdx);
      expect(r.text).toContain('responses ok');
      expect(r.text).toContain('event: response.completed');
    });

    it('falls back to the next provider after early keepalive', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      const up = mockSlowFailThenFallbackSuccess(13_000, 'responses fallback ok');
      const r = await postWithClock(app, '/v1/responses', {
        model: 'auto',
        stream: true,
        input: 'responses fallback',
      }, {
        entered: up.entered,
        drive: async () => {
          await vi.advanceTimersByTimeAsync(10_500);
          await vi.advanceTimersByTimeAsync(3_500);
        },
      });
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(2);
      expect(r.text).toContain(': keepalive');
      expect(r.text).toContain('event: response.created');
      expect(r.text).toContain('responses fallback ok');
      expect(r.text).toContain('event: response.completed');
      expect(r.text).not.toContain('event: response.failed');
    });

    it('emits response.created, response.in_progress, then response.failed when upstream fails after keepalive', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      getDb().prepare("DELETE FROM api_keys WHERE label = 'k2'").run();
      const up = mockSilentThenFail(13_000, 'http503');
      const r = await postWithClock(app, '/v1/responses', {
        model: 'auto',
        stream: true,
        input: 'responses error',
      }, {
        entered: up.entered,
        drive: async () => {
          await vi.advanceTimersByTimeAsync(10_500);
          await vi.advanceTimersByTimeAsync(3_500);
        },
      });
      expect(r.status).toBe(200);
      expect(r.text).toContain(': keepalive');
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
    });
  });

  describe('Ollama emulation (/api/chat and /api/generate, STREAM_KEEPALIVE_MS=10000)', () => {
    it('/api/chat flushes headers early with zero body keepalive bytes and falls back cleanly', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      const up = mockSlowFailThenFallbackSuccess(14_000, 'ollama chat ok');
      let headersAt11s = false;
      const r = await postWithClock(app, '/api/chat', {
        model: 'auto',
        stream: true,
        messages: [{ role: 'user', content: 'hi ollama' }],
      }, {
        entered: up.entered,
        drive: async ({ headersResolved }) => {
          await vi.advanceTimersByTimeAsync(11_000);
          for (let i = 0; i < 10 && !headersResolved(); i++) await flushIo();
          headersAt11s = headersResolved();
          await vi.advanceTimersByTimeAsync(4_000);
        },
      });
      expect(headersAt11s).toBe(true);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toContain('application/x-ndjson');
      expect(up.calls()).toBe(2);
      const frames = r.text.trim().split('\n').map(l => JSON.parse(l));
      expect(frames[0].message.content).toBe('ollama chat ok');
      expect(frames[0].done).toBe(false);
      expect(frames.at(-1).done).toBe(true);
    });

    it('/api/generate flushes headers early with zero body bytes and emits NDJSON error on failure', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      getDb().prepare("DELETE FROM api_keys WHERE label = 'k2'").run();
      const up = mockSilentThenFail(14_000, 'http503');
      let headersAt11s = false;
      const r = await postWithClock(app, '/api/generate', {
        model: 'auto',
        stream: true,
        prompt: 'fail ollama',
      }, {
        entered: up.entered,
        drive: async ({ headersResolved }) => {
          await vi.advanceTimersByTimeAsync(11_000);
          for (let i = 0; i < 10 && !headersResolved(); i++) await flushIo();
          headersAt11s = headersResolved();
          await vi.advanceTimersByTimeAsync(4_000);
        },
      });
      expect(headersAt11s).toBe(true);
      expect(r.status).toBe(200);
      const frames = r.text.trim().split('\n').map(l => JSON.parse(l));
      expect(frames).toHaveLength(1);
      expect(frames[0].error).toBeTruthy();
      expect(frames[0].done).toBe(true);
    });
  });

  describe('Gemini emulation (/v1beta/models/:model:streamGenerateContent, STREAM_KEEPALIVE_MS=10000)', () => {
    it('?alt=sse emits : keepalive, supports fallback, and produces valid SSE', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      const up = mockSlowFailThenFallbackSuccess(13_000, 'gemini sse ok');
      const r = await postWithClock(app, '/v1beta/models/auto:streamGenerateContent?alt=sse', {
        contents: [{ role: 'user', parts: [{ text: 'hi gemini' }] }],
      }, {
        entered: up.entered,
        drive: async () => {
          await vi.advanceTimersByTimeAsync(10_500);
          await vi.advanceTimersByTimeAsync(3_500);
        },
      });
      expect(r.status).toBe(200);
      expect(up.calls()).toBe(2);
      expect(r.text).toContain(': keepalive');
      const frames = r.text.split('\n')
        .filter(l => l.startsWith('data: '))
        .map(l => JSON.parse(l.slice(6)));
      expect(frames.some(f => f.candidates?.[0]?.content?.parts?.[0]?.text === 'gemini sse ok')).toBe(true);
    });

    it('JSON-array mode flushes headers only and preserves a successful fallback', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      const up1 = mockSlowFailThenFallbackSuccess(14_000, 'gemini array ok');
      let headersAt11s = false;
      const ok = await postWithClock(app, '/v1beta/models/auto:streamGenerateContent', {
        contents: [{ role: 'user', parts: [{ text: 'hi gemini json' }] }],
      }, {
        entered: up1.entered,
        drive: async ({ headersResolved }) => {
          await vi.advanceTimersByTimeAsync(11_000);
          for (let i = 0; i < 10 && !headersResolved(); i++) await flushIo();
          headersAt11s = headersResolved();
          await vi.advanceTimersByTimeAsync(4_000);
        },
      });
      expect(headersAt11s).toBe(true);
      expect(ok.status).toBe(200);
      expect(up1.calls()).toBe(2);
      expect(ok.text.startsWith('[\n{')).toBe(true);
      const parsedOk = JSON.parse(ok.text);
      expect(Array.isArray(parsedOk)).toBe(true);
      expect(parsedOk.some((c: any) => c.candidates?.[0]?.content?.parts?.[0]?.text === 'gemini array ok')).toBe(true);

    });

    it('maps a single-provider JSON-array failure to UNAVAILABLE', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      getDb().prepare("DELETE FROM api_keys WHERE label = 'k2'").run();
      const up503 = mockSilentThenFail(14_000, 'http503');
      const err503 = await postWithClock(app, '/v1beta/models/auto:streamGenerateContent', {
        contents: [{ role: 'user', parts: [{ text: 'fail gemini json 503' }] }],
      }, {
        entered: up503.entered,
        drive: async () => {
          await vi.advanceTimersByTimeAsync(11_000);
          await vi.advanceTimersByTimeAsync(4_000);
        },
      });
      expect(err503.status).toBe(200);
      const parsed503 = JSON.parse(err503.text);
      expect(parsed503[0].error.status).toBe('UNAVAILABLE');

    });

    it('maps a single-route SSE rate limit to RESOURCE_EXHAUSTED', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      getDb().prepare("DELETE FROM api_keys WHERE label = 'k2'").run();
      const enabled = getDb().prepare('SELECT id FROM models WHERE enabled = 1').all() as { id: number }[];
      getDb().prepare("UPDATE models SET enabled = CASE WHEN platform = 'groq' AND model_id = 'llama-3.3-70b-versatile' THEN 1 ELSE 0 END").run();
      try {
        const up429 = mockSilentThenFail(13_000, 'http429');
        const err429 = await postWithClock(app, '/v1beta/models/auto:streamGenerateContent?alt=sse', {
          contents: [{ role: 'user', parts: [{ text: 'fail gemini sse 429' }] }],
        }, {
          entered: up429.entered,
          drive: async () => {
            await vi.advanceTimersByTimeAsync(10_500);
            await vi.advanceTimersByTimeAsync(3_500);
          },
        });
        expect(err429.status).toBe(200);
        expect(err429.text).toContain(': keepalive');
        const errFrame429 = JSON.parse(err429.text.split('\n').find(l => l.startsWith('data: '))!.slice(6));
        expect(errFrame429.error.code).toBe(429);
        expect(errFrame429.error.status).toBe('RESOURCE_EXHAUSTED');
      } finally {
        getDb().prepare('UPDATE models SET enabled = 0').run();
        const restore = getDb().prepare('UPDATE models SET enabled = 1 WHERE id = ?');
        for (const { id } of enabled) restore.run(id);
      }
    });
  });

  describe('failover with partial pre-commit frames, silent-window cap, and fusion (STREAM_KEEPALIVE_MS=10000)', () => {
    it('fails over cleanly when attempt 0 emitted role + reasoning + tool_call deltas before dying after keepalive', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      const origFetch = global.fetch;
      let calls = 0;
      let resolveEntered!: () => void;
      const entered = new Promise<void>(resolve => { resolveEntered = resolve; });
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
                controller.error(new Error('socket hang up ECONNRESET'));
              }, 12_500);
              resolveEntered();
            },
          });
          return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        return new Response(
          sse(roleChunk, textChunk('clean fallback answer'), finishChunk('stop'), '[DONE]'),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      });

      const r = await postWithClock(app, '/v1/chat/completions', {
        stream: true,
        tools: [{ type: 'function', function: { name: 'stale_tool', description: 't', parameters: { type: 'object', properties: { a: { type: 'number' } } } } }],
        messages: [{ role: 'user', content: 'partial pre-commit failover test' }],
      }, {
        entered,
        drive: async () => {
          await vi.advanceTimersByTimeAsync(10_500);
          await vi.advanceTimersByTimeAsync(3_000);
        },
      });
      expect(r.status).toBe(200);
      expect(calls).toBe(2);
      expect(r.text).toContain(': keepalive');
      expect(r.text).toContain('clean fallback answer');
      expect(r.text).not.toContain('stale thinking');
      expect(r.text).not.toContain('stale_call');
      expect(r.text).not.toContain('stale_tool');
      expect(r.text).toContain('data: [DONE]');
    });

    it('keeps the per-attempt silent-window abort armed after early keepalive flush and fails over', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      process.env.FALLBACK_ATTEMPT_SILENT_MS = '16000';
      const origFetch = global.fetch;
      let calls = 0;
      let resolveEntered!: () => void;
      const entered = new Promise<void>(resolve => { resolveEntered = resolve; });
      try {
        vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
          const urlStr = typeof url === 'string' ? url : url.toString();
          if (/127\.0\.0\.1|localhost/.test(urlStr)) return origFetch(url as any, init);
          calls++;
          if (calls === 1) {
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                init?.signal?.addEventListener('abort', () => {
                  try { controller.error(init.signal?.reason ?? new Error('aborted')); } catch { /* closed */ }
                }, { once: true });
                resolveEntered();
              },
            });
            return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
          }
          return new Response(
            sse(roleChunk, textChunk('recovered after silent cap'), finishChunk('stop'), '[DONE]'),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
          );
        });

        const r = await postWithClock(app, '/v1/chat/completions', {
          stream: true,
          messages: [{ role: 'user', content: 'silent cap after keepalive' }],
        }, {
          entered,
          drive: async () => {
            await vi.advanceTimersByTimeAsync(10_500);
            await vi.advanceTimersByTimeAsync(6_500);
          },
        });
        expect(r.status).toBe(200);
        expect(calls).toBe(2);
        expect(r.text).toContain(': keepalive');
        expect(r.text).toContain('recovered after silent cap');
        expect(r.text).toContain('data: [DONE]');
      } finally {
        delete process.env.FALLBACK_ATTEMPT_SILENT_MS;
      }
    });

    it('emits : keepalive during slow Fusion streaming panel wait, then streams final answer', async () => {
      process.env.STREAM_KEEPALIVE_MS = '10000';
      const origFetch = global.fetch;
      let resolveEntered!: () => void;
      const entered = new Promise<void>(resolve => { resolveEntered = resolve; });
      let firstCall = true;
      vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
        const urlStr = typeof url === 'string' ? url : url.toString();
        if (/127\.0\.0\.1|localhost/.test(urlStr)) return origFetch(url as any, init);
        if (firstCall) { firstCall = false; resolveEntered(); }
        const body = JSON.parse(String(init?.body ?? '{}'));
        await new Promise<void>(resolve => setTimeout(resolve, 13_000));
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

      const r = await postWithClock(app, '/v1/chat/completions', {
        model: 'fusion',
        stream: true,
        messages: [{ role: 'user', content: 'fusion slow test' }],
      }, {
        entered,
        drive: async () => {
          await vi.advanceTimersByTimeAsync(10_500);
          await vi.advanceTimersByTimeAsync(3_500);
          await vi.advanceTimersByTimeAsync(14_000);
        },
      });
      expect(r.status).toBe(200);
      expect(r.text).toContain(': keepalive');
      expect(r.text).toContain('fusion synthesized answer');
      expect(r.text).toContain('data: [DONE]');
    });
  });

  describe('client disconnect timer cleanup across route families (STREAM_KEEPALIVE_MS=10000)', () => {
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
      process.env.STREAM_KEEPALIVE_MS = '10000';
      const origSetInterval = globalThis.setInterval;
      const origClearInterval = globalThis.clearInterval;
      const activeTimers = new Set<ReturnType<typeof setInterval>>();
      vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: any, ms?: number, ...args: any[]) => {
        const id = origSetInterval(fn, ms, ...args);
        if (ms === 10_000) activeTimers.add(id);
        return id;
      }) as typeof setInterval);
      vi.spyOn(globalThis, 'clearInterval').mockImplementation(((id: any) => {
        activeTimers.delete(id);
        return origClearInterval(id);
      }) as typeof clearInterval);

      const up = mockSilentThenStream(60_000, sse(roleChunk, textChunk('never arrives'), finishChunk('stop'), '[DONE]'));

      const server = app.listen(0, '127.0.0.1');
      if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
      const addr = server.address() as { port: number };
      const controller = new AbortController();
      try {
        const resPromise = fetch(`http://127.0.0.1:${addr.port}${path}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + getUnifiedApiKey(),
            ...headers,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        await up.entered;
        await vi.advanceTimersByTimeAsync(10_500);
        const res = await resPromise;
        expect(res.status).toBe(200);
        const reader = res.body!.getReader();
        const first = await reader.read();
        expect(new TextDecoder().decode(first.value)).toContain(expectedFrame);
        expect(activeTimers.size).toBe(1);
        controller.abort();
        await reader.cancel().catch(() => {});
        for (let i = 0; i < 20 && activeTimers.size > 0; i++) await flushIo();
        expect(activeTimers.size).toBe(0);
      } finally {
        server.close();
      }
    });
  });
});
