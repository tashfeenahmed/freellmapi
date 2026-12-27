import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import { fusionConfigSchema, savedFusionConfigSchema } from '../../services/fusion.js';
import { isOnCooldown } from '../../services/ratelimit.js';

let dashToken = '';

async function request(app: Express, method: string, path: string, body?: any, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const url = `http://127.0.0.1:${addr.port}${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(isGatedApiPath(path) && !('Authorization' in headers) ? { Authorization: `Bearer ${dashToken}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* SSE */ }
  return { status: res.status, body: json, text };
}

function authHeaders() {
  return { Authorization: `Bearer ${getUnifiedApiKey()}` };
}

function jsonResponse(content: string) {
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    json: () => Promise.resolve({
      id: 'chatcmpl-q', object: 'chat.completion', created: 1, model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    }),
  } as any;
}

function sseResponse(content: string) {
  const enc = new TextEncoder();
  const frames = [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n',
  ];
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    body: new ReadableStream({ start(c) { for (const f of frames) c.enqueue(enc.encode(f)); c.close(); } }),
  } as any;
}

describe('fusion quorum schema', () => {
  it('accepts positive quorum and rejects zero or negative values', () => {
    expect(fusionConfigSchema.safeParse({ quorum: 2 }).success).toBe(true);
    expect(fusionConfigSchema.safeParse({ quorum: 0 }).success).toBe(false);
    expect(fusionConfigSchema.safeParse({ quorum: -1 }).success).toBe(false);
    const saved = savedFusionConfigSchema.safeParse({ mode: 'auto', models: [], judge: null, k: 4, strategy: 'synthesize', expose_panel: false });
    expect(saved.success).toBe(true);
    if (saved.success) expect(saved.data.quorum).toBeNull();
  });
});

describe('fusion quorum synthesis (#2211)', () => {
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
      'SELECT model_id FROM models WHERE platform = ? AND enabled = 1 ORDER BY intelligence_rank LIMIT 1',
    ).get(platform) as { model_id: string }).model_id;
    groqModel = pick('groq');
    cerebrasModel = pick('cerebras');
    openrouterModel = pick('openrouter');
  });

  beforeEach(async () => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM requests').run();
    db.prepare('DELETE FROM rate_limit_cooldowns').run();
    db.prepare("DELETE FROM settings WHERE key = 'fusion_config'").run();
    for (const platform of ['groq', 'cerebras', 'openrouter']) {
      const r = await request(app, 'POST', '/api/keys', { platform, key: `k_${platform}_quorum`, label: 'quorum-test' });
      expect(r.status).toBe(201);
    }
  });

  afterEach(() => vi.restoreAllMocks());

  it('cancels the slow straggler once quorum answers arrive and avoids penalizing it', async () => {
    const origFetch = global.fetch;
    let slowAborted = false;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const u = typeof url === 'string' ? url : url.toString();
      const body = typeof (init as any)?.body === 'string' ? JSON.parse((init as any).body) : null;
      // Judge call carries the synthesis prompt.
      const isJudge = Array.isArray(body?.messages) && body.messages.some((m: any) => typeof m.content === 'string' && m.content.includes('independent answers'));
      if (u.includes('api.groq.com')) {
        if (isJudge) return jsonResponse('SYNTHESIZED FROM TWO');
        return jsonResponse('groq fast answer');
      }
      if (u.includes('api.cerebras.ai')) {
        return jsonResponse('cerebras fast answer');
      }
      if (u.includes('openrouter.ai')) {
        return new Promise((_resolve, reject) => {
          const sig = init?.signal;
          const onAbort = () => {
            slowAborted = true;
            reject(new DOMException('The operation was aborted', 'AbortError'));
          };
          if (sig?.aborted) { onAbort(); return; }
          sig?.addEventListener('abort', onAbort, { once: true });
        });
      }
      return origFetch(url as any, init as any);
    });

    const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'hi' }],
      fusion: {
        models: [groqModel, cerebrasModel, openrouterModel],
        quorum: 2,
        judge: groqModel,
        expose_panel: true,
      },
    }, authHeaders());

    expect(status).toBe(200);
    expect(slowAborted).toBe(true);
    expect(body.choices[0].message.content).toBe('SYNTHESIZED FROM TWO');
    expect(body.x_fusion.synthesized).toBe(true);
    expect(body.x_fusion.quorum).toBe(2);
    expect(body.x_fusion.panel.filter((p: any) => p.status === 'ok')).toHaveLength(2);
    const aborted = body.x_fusion.panel.filter((p: any) => p.status === 'aborted');
    expect(aborted).toHaveLength(1);
    expect(aborted[0].platform).toBe('openrouter');
    expect(aborted[0].error).toBe('cancelled after quorum reached');

    // Cancelled straggler must not be cooled down or recorded as an error row.
    const keyRow = getDb().prepare("SELECT id FROM api_keys WHERE platform = 'openrouter'").get() as { id: number };
    expect(isOnCooldown('openrouter', openrouterModel, keyRow.id)).toBe(false);
    const errRows = getDb().prepare("SELECT COUNT(*) as c FROM requests WHERE platform = 'openrouter' AND status = 'error'").get() as { c: number };
    expect(errRows.c).toBe(0);
  });

  it('degrades gracefully when failures leave fewer survivors than quorum', async () => {
    const origFetch = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const u = typeof url === 'string' ? url : url.toString();
      if (u.includes('api.groq.com')) return jsonResponse('only groq survived');
      if (u.includes('api.cerebras.ai') || u.includes('openrouter.ai')) {
        return {
          ok: false, status: 429, headers: new Headers(),
          text: () => Promise.resolve('rate limited'),
          json: () => Promise.resolve({ error: { message: 'rate limited' } }),
        } as any;
      }
      return origFetch(url as any, init as any);
    });

    const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'hi' }],
      fusion: { models: [groqModel, cerebrasModel, openrouterModel], quorum: 2, expose_panel: true },
    }, authHeaders());

    expect(status).toBe(200);
    expect(body.choices[0].message.content).toBe('only groq survived');
    expect(body.x_fusion.synthesized).toBe(false);
    expect(body.x_fusion.panel.filter((p: any) => p.status === 'ok')).toHaveLength(1);
    expect(body.x_fusion.panel.filter((p: any) => p.status === 'failed')).toHaveLength(2);
  });

  it('refills only when needed in auto mode to reach quorum', async () => {
    const origFetch = global.fetch;
    let slowAborted = false;
    let slowModelId: string | null = null;
    let failModelId: string | null = null;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const u = typeof url === 'string' ? url : url.toString();
      const body = typeof (init as any)?.body === 'string' ? JSON.parse((init as any).body) : null;
      const isJudge = Array.isArray(body?.messages) && body.messages.some((m: any) => typeof m.content === 'string' && m.content.includes('independent answers'));
      if (isJudge) return jsonResponse('AUTO QUORUM SYNTHESIS');
      if (u.includes('api.cerebras.ai')) {
        if (failModelId === null) failModelId = body?.model ?? '';
        if (body?.model === failModelId) {
          return {
            ok: false, status: 429, headers: new Headers(),
            text: () => Promise.resolve('rate limited'),
            json: () => Promise.resolve({ error: { message: 'rate limited' } }),
          } as any;
        }
        return jsonResponse('cerebras overflow ok');
      }
      if (u.includes('openrouter.ai')) {
        if (slowModelId === null) slowModelId = body?.model ?? '';
        if (body?.model === slowModelId) {
          return new Promise((_resolve, reject) => {
            const sig = init?.signal;
            const onAbort = () => {
              slowAborted = true;
              reject(new DOMException('The operation was aborted', 'AbortError'));
            };
            if (sig?.aborted) { onAbort(); return; }
            sig?.addEventListener('abort', onAbort, { once: true });
          });
        }
        return jsonResponse('openrouter overflow ok');
      }
      if (u.includes('api.groq.com') || u.includes('api.cerebras.ai')) {
        return jsonResponse('fast ok');
      }
      return origFetch(url as any, init as any);
    });

    const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'hi' }],
      fusion: { k: 3, quorum: 2, judge: groqModel, expose_panel: true },
    }, authHeaders());

    expect(status).toBe(200);
    // One of the initial slots failed (429), so the refill pool kicks in; once
    // 2 ok answers land the remaining in-flight slot (openrouter) is aborted.
    expect(slowAborted).toBe(true);
    expect(body.x_fusion.quorum).toBe(2);
    expect(body.x_fusion.panel.some((p: any) => p.status === 'failed')).toBe(true);
    expect(body.x_fusion.panel.filter((p: any) => p.status === 'ok')).toHaveLength(2);
    expect(body.x_fusion.panel.some((p: any) => p.status === 'aborted' && p.platform === 'openrouter')).toBe(true);
  });

  it('emits aborted status in SSE _fusion panel events when streaming', async () => {
    const origFetch = global.fetch;
    let slowAborted = false;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const u = typeof url === 'string' ? url : url.toString();
      const body = typeof (init as any)?.body === 'string' ? JSON.parse((init as any).body) : null;
      const isJudge = Array.isArray(body?.messages) && body.messages.some((m: any) => typeof m.content === 'string' && m.content.includes('independent answers'));
      if (isJudge) return sseResponse('STREAMED QUORUM ANSWER');
      if (u.includes('api.groq.com')) return jsonResponse('groq fast');
      if (u.includes('api.cerebras.ai')) return jsonResponse('cerebras fast');
      if (u.includes('openrouter.ai')) {
        return new Promise((_resolve, reject) => {
          const sig = init?.signal;
          const onAbort = () => {
            slowAborted = true;
            reject(new DOMException('The operation was aborted', 'AbortError'));
          };
          if (sig?.aborted) { onAbort(); return; }
          sig?.addEventListener('abort', onAbort, { once: true });
        });
      }
      return origFetch(url as any, init as any);
    });

    const { status, text } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
      fusion: {
        models: [groqModel, cerebrasModel, openrouterModel],
        quorum: 2,
        judge: groqModel,
      },
    }, authHeaders());

    expect(status).toBe(200);
    expect(slowAborted).toBe(true);
    expect(text).toContain('"status":"aborted"');
    expect(text).toContain('STREAMED QUORUM ANSWER');
    expect(text).toContain('data: [DONE]');
  });

  it('quorum: 1 returns the fastest answer directly without calling a judge and cancels remaining stragglers', async () => {
    const origFetch = global.fetch;
    let abortedCount = 0;
    let judgeCalled = false;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const u = typeof url === 'string' ? url : url.toString();
      const body = typeof (init as any)?.body === 'string' ? JSON.parse((init as any).body) : null;
      const isJudge = Array.isArray(body?.messages) && body.messages.some((m: any) => typeof m.content === 'string' && m.content.includes('independent answers'));
      if (isJudge) { judgeCalled = true; return jsonResponse('SHOULD NOT RUN'); }
      if (u.includes('api.groq.com')) return jsonResponse('fastest answer');
      if (u.includes('api.cerebras.ai') || u.includes('openrouter.ai')) {
        return new Promise((_resolve, reject) => {
          const sig = init?.signal;
          const onAbort = () => {
            abortedCount++;
            reject(new DOMException('The operation was aborted', 'AbortError'));
          };
          if (sig?.aborted) { onAbort(); return; }
          sig?.addEventListener('abort', onAbort, { once: true });
        });
      }
      return origFetch(url as any, init as any);
    });

    const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'hi' }],
      fusion: {
        models: [groqModel, cerebrasModel, openrouterModel],
        quorum: 1,
        expose_panel: true,
      },
    }, authHeaders());

    expect(status).toBe(200);
    expect(judgeCalled).toBe(false);
    expect(abortedCount).toBe(2);
    expect(body.choices[0].message.content).toBe('fastest answer');
    expect(body.x_fusion.synthesized).toBe(false);
    expect(body.x_fusion.quorum).toBe(1);
    expect(body.x_fusion.panel.filter((p: any) => p.status === 'ok')).toHaveLength(1);
    expect(body.x_fusion.panel.filter((p: any) => p.status === 'aborted')).toHaveLength(2);
  });

  it('releases a cancelled straggler lease on abort so the same concurrency-1 key can serve as judge', async () => {
    const prevCap = process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_OPENROUTER;
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_OPENROUTER = '1';

    let rejectStraggler!: (reason?: unknown) => void;
    let stragglerSettled = false;
    let openrouterJudgeCalledWhileStragglerPending = false;
    const origFetch = global.fetch;

    try {
      vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
        const u = typeof url === 'string' ? url : url.toString();
        const body = typeof (init as any)?.body === 'string' ? JSON.parse((init as any).body) : null;
        const isJudge = Array.isArray(body?.messages) && body.messages.some((m: any) => typeof m.content === 'string' && m.content.includes('independent answers'));
        if (u.includes('api.groq.com')) return jsonResponse('groq fast answer');
        if (u.includes('api.cerebras.ai')) return jsonResponse('cerebras fast answer');
        if (u.includes('openrouter.ai')) {
          if (isJudge) {
            openrouterJudgeCalledWhileStragglerPending = !stragglerSettled;
            return jsonResponse('OPENROUTER JUDGE SYNTHESIS');
          }
          // Simulate a provider that ignores AbortSignal and stays pending.
          return new Promise((_resolve, reject) => {
            rejectStraggler = (reason) => {
              stragglerSettled = true;
              reject(reason);
            };
          });
        }
        return origFetch(url as any, init as any);
      });

      const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
        model: 'fusion',
        messages: [{ role: 'user', content: 'hi' }],
        fusion: {
          models: [groqModel, cerebrasModel, openrouterModel],
          quorum: 2,
          judge: openrouterModel,
          expose_panel: true,
        },
      }, authHeaders());

      expect(status).toBe(200);
      expect(openrouterJudgeCalledWhileStragglerPending).toBe(true);
      expect(body.choices[0].message.content).toBe('OPENROUTER JUDGE SYNTHESIS');
      expect(body.x_fusion.synthesized).toBe(true);
      expect(body.x_fusion.quorum).toBe(2);
      const aborted = body.x_fusion.panel.filter((p: any) => p.status === 'aborted');
      expect(aborted).toHaveLength(1);
      expect(aborted[0].platform).toBe('openrouter');
    } finally {
      rejectStraggler?.(new DOMException('The operation was aborted', 'AbortError'));
      await new Promise(resolve => setImmediate(resolve));
      if (prevCap === undefined) delete process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_OPENROUTER;
      else process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_OPENROUTER = prevCap;
    }
  });
});
