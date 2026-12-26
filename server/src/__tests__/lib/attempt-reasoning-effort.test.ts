import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import * as samplingParams from '../../lib/sampling-params.js';
import { captureRequestedReasoningEffort, categorizeRequestedReasoningEffort } from '../../lib/sampling-params.js';
import { createAttemptObservationSlot, newRequestTrace, runWithAttemptObservation } from '../../lib/attempt-trace.js';
import { newFallbackState, runFallbackLoop } from '../../lib/fallback-loop.js';
import { logRequest, persistRequestAttempts } from '../../lib/request-log.js';
import { newClientAbortError } from '../../lib/error-classify.js';
import { OpenAICompatProvider } from '../../providers/openai-compat.js';
import type { RouteResult } from '../../services/router.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';

let app: Express;
let dashToken = '';

async function request(method: string, path: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {},
  });
  const body = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body };
}

function makeKey(platform: string, label: string): number {
  const secret = encrypt(`${platform}-${label}-secret`);
  const inserted = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, ?, ?, ?, ?, 'healthy', 1)
  `).run(platform, label, secret.encrypted, secret.iv, secret.authTag);
  return Number(inserted.lastInsertRowid);
}

function makeRoute(platform: string, modelId: string, keyId: number): RouteResult {
  const provider = new OpenAICompatProvider({
    platform: platform as any,
    name: platform,
    baseUrl: `https://${platform}.example/v1`,
  });
  return {
    provider,
    modelId,
    modelDbId: null,
    apiKey: 'test-key',
    keyId,
    keyLabel: `${platform}-label`,
    proxyUrl: null,
    egress: null,
    platform: platform as any,
    displayName: modelId,
    contextWindow: 128000,
    endpointScope: '',
    rpdLimit: null,
    tpdLimit: null,
    release: () => {},
  };
}

function okResponse(model: string) {
  return new Response(JSON.stringify({
    id: '1',
    object: 'chat.completion',
    created: 1,
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function okStreamResponse(model: string) {
  const sse = [
    `data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"${model}","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`,
    'data: [DONE]',
    '',
  ].join('\n');
  return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

describe('reasoning effort observation in request_attempts (#2657)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('captures bounded requested effort categories without persisting arbitrary input', () => {
    expect(categorizeRequestedReasoningEffort(undefined)).toBeUndefined();
    expect(categorizeRequestedReasoningEffort(null)).toBeUndefined();
    expect(categorizeRequestedReasoningEffort('  HIGH ')).toBe('high');
    expect(categorizeRequestedReasoningEffort('max')).toBe('max');
    expect(categorizeRequestedReasoningEffort('xhigh')).toBe('xhigh');
    expect(categorizeRequestedReasoningEffort('auto')).toBe('auto');
    expect(categorizeRequestedReasoningEffort('adaptive')).toBe('adaptive');
    expect(categorizeRequestedReasoningEffort('default')).toBe('default');
    expect(categorizeRequestedReasoningEffort('ultra')).toBe('high');
    expect(categorizeRequestedReasoningEffort('secret-arbitrary-string')).toBe('invalid');
    expect(categorizeRequestedReasoningEffort(123)).toBe('invalid');
    expect(categorizeRequestedReasoningEffort({})).toBe('invalid');

    // Flat wins over nested; invalid flat falls back to usable nested.
    expect(captureRequestedReasoningEffort({ reasoning_effort: 'low', reasoning: { effort: 'high' } })).toBe('low');
    expect(captureRequestedReasoningEffort({ reasoning_effort: 'secret-bad', reasoning: { effort: 'medium' } })).toBe('medium');
    expect(captureRequestedReasoningEffort({ reasoning_effort: 'secret-bad', reasoning: { effort: 'also-bad' } })).toBe('invalid');
    expect(captureRequestedReasoningEffort({})).toBeUndefined();
  });

  it('records pass_through, provider_clamp, provider_omit, omitted, and absent in streaming and non-streaming paths', async () => {
    const cases: Array<{
      platform: string;
      requested: any;
      normalized: any;
      expectedWire: string | undefined;
      expectedForwarded: string;
      expectedAdjustment: string;
    }> = [
      { platform: 'cerebras', requested: 'high', normalized: 'high', expectedWire: 'high', expectedForwarded: 'high', expectedAdjustment: 'pass_through' },
      { platform: 'radeon', requested: 'high', normalized: 'high', expectedWire: 'medium', expectedForwarded: 'medium', expectedAdjustment: 'provider_clamp' },
      { platform: 'groq', requested: 'none', normalized: 'none', expectedWire: 'low', expectedForwarded: 'low', expectedAdjustment: 'provider_clamp' },
      { platform: 'mistral', requested: 'high', normalized: 'high', expectedWire: undefined, expectedForwarded: 'omitted', expectedAdjustment: 'provider_omit' },
      { platform: 'cerebras', requested: 'auto', normalized: undefined, expectedWire: undefined, expectedForwarded: 'omitted', expectedAdjustment: 'omitted' },
      { platform: 'cerebras', requested: 'invalid', normalized: undefined, expectedWire: undefined, expectedForwarded: 'omitted', expectedAdjustment: 'omitted' },
      { platform: 'cerebras', requested: undefined, normalized: undefined, expectedWire: undefined, expectedForwarded: 'omitted', expectedAdjustment: 'absent' },
    ];

    for (const streaming of [false, true]) {
      for (const tc of cases) {
        let sentBody: Record<string, unknown> = {};
        vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
          sentBody = JSON.parse(String(init?.body ?? '{}'));
          return streaming ? okStreamResponse('m') : okResponse('m');
        });
        const provider = new OpenAICompatProvider({
          platform: tc.platform as any,
          name: tc.platform,
          baseUrl: `https://${tc.platform}.example/v1`,
        });
        const slot = createAttemptObservationSlot();
        await runWithAttemptObservation(slot, async () => {
          const opts = {
            reasoning_effort: tc.normalized,
            requested_reasoning_effort: tc.requested,
          };
          if (streaming) {
            for await (const _ of provider.streamChatCompletion('k', [{ role: 'user', content: 'hi' }], 'm', opts)) {
              // drain
            }
          } else {
            await provider.chatCompletion('k', [{ role: 'user', content: 'hi' }], 'm', opts);
          }
        });

        expect(sentBody.reasoning_effort).toBe(tc.expectedWire);
        expect(slot.observation).toEqual({
          requestedReasoningEffort: tc.requested ?? null,
          forwardedReasoningEffort: tc.expectedForwarded,
          reasoningAdjustment: tc.expectedAdjustment,
          reasoningSendScope: 'single_send',
        });
      }
    }
  });

  it('marks reasoningSendScope as last_observed_send on internal adapter HTTP retry', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: { code: 'unsupported_parameter', param: 'max_tokens', message: 'Use max_completion_tokens instead' },
      }), { status: 400, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(okResponse('gpt-5-mini'));

    const provider = new OpenAICompatProvider({
      platform: 'cerebras' as any,
      name: 'Cerebras',
      baseUrl: 'https://cerebras.example/v1',
    });
    const slot = createAttemptObservationSlot();
    await runWithAttemptObservation(slot, () =>
      provider.chatCompletion('k', [{ role: 'user', content: 'hi' }], 'custom-model', {
        max_tokens: 64,
        reasoning_effort: 'high',
        requested_reasoning_effort: 'high',
      }),
    );

    expect(slot.sendCount).toBe(2);
    expect(slot.observation).toEqual({
      requestedReasoningEffort: 'high',
      forwardedReasoningEffort: 'high',
      reasoningAdjustment: 'pass_through',
      reasoningSendScope: 'last_observed_send',
    });
  });

  it('isolates observations across failed hop -> successful hop and reads back via linked mid-ladder row', async () => {
    const db = getDb();
    const mistralKey = makeKey('mistral', 'm1');
    const radeonKey = makeKey('radeon', 'r1');
    const routes = [
      makeRoute('mistral', 'magistral', mistralKey),
      makeRoute('radeon', 'deepseek-r1', radeonKey),
    ];

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('upstream failed', { status: 502 }))
      .mockResolvedValueOnce(okResponse('deepseek-r1'));

    let idx = 0;
    const state = newFallbackState();
    await runFallbackLoop({
      maxRetries: 3,
      timeBudgetMs: 10_000,
      state,
      route: () => routes[idx++],
      dispatch: async (route) => {
        await route.provider.chatCompletion(route.apiKey, [{ role: 'user', content: 'hi' }], route.modelId, {
          reasoning_effort: 'high',
          requested_reasoning_effort: 'high',
        });
        logRequest(route.platform, route.modelId, route.keyId, 'success', 1, 1, 10, null);
        return 'done';
      },
      logFailure: (route, err) => {
        logRequest(route.platform, route.modelId, route.keyId, 'error', 1, 0, 5, err.message);
      },
      onFatal: () => {},
      onRoutingExhausted: () => {},
      onExhausted: () => {},
    });

    const reqRows = db.prepare('SELECT id, status FROM requests ORDER BY id ASC').all() as Array<{ id: number; status: string }>;
    expect(reqRows).toHaveLength(2);
    const failedId = reqRows[0].id;
    const terminalId = reqRows[1].id;

    for (const id of [terminalId, failedId]) {
      const res = await request('GET', `/api/analytics/requests/${id}`);
      expect(res.status).toBe(200);
      expect(res.body.attempts).toHaveLength(2);
      expect(res.body.attempts[0]).toMatchObject({
        platform: 'mistral',
        requestedReasoningEffort: 'high',
        forwardedReasoningEffort: 'omitted',
        reasoningAdjustment: 'provider_omit',
        reasoningSendScope: 'single_send',
      });
      expect(res.body.attempts[1]).toMatchObject({
        platform: 'radeon',
        requestedReasoningEffort: 'high',
        forwardedReasoningEffort: 'medium',
        reasoningAdjustment: 'provider_clamp',
        reasoningSendScope: 'single_send',
      });
    }

    // Retention cascade removes request_attempts rows with the parent row.
    db.prepare('DELETE FROM requests WHERE id = ?').run(terminalId);
    const remaining = db.prepare('SELECT COUNT(*) AS n FROM request_attempts WHERE request_id = ?').get(terminalId) as { n: number };
    expect(remaining.n).toBe(0);
  });

  it('keeps unobserved rows NULL, handles aborts cleanly, and isolates concurrent runs', async () => {
    const db = getDb();
    const key1 = makeKey('cerebras', 'c1');
    const key2 = makeKey('radeon', 'r2');

    // Historical / uninstrumented row with NULL observation fields.
    logRequest('google', 'gemini-flash', null, 'success', 1, 1, 10, null);
    const histId = (db.prepare('SELECT id FROM requests ORDER BY id DESC LIMIT 1').get() as { id: number }).id;
    db.prepare(`
      INSERT INTO request_attempts (request_id, ordinal, platform, model_id, key_ordinal, key_label, outcome, start_offset_ms, duration_ms, error_summary)
      VALUES (?, 0, 'google', 'gemini-flash', 1, NULL, 'ok', 0, 10, NULL)
    `).run(histId);
    const histRes = await request('GET', `/api/analytics/requests/${histId}`);
    expect(histRes.body.attempts[0]).toMatchObject({
      requestedReasoningEffort: null,
      forwardedReasoningEffort: null,
      reasoningAdjustment: null,
      reasoningSendScope: null,
    });

    // Empty-parent trace writes nothing safely.
    const orphanTrace = newRequestTrace();
    orphanTrace.records.push({
      ordinal: 0,
      platform: 'cerebras',
      modelId: 'm',
      keyOrdinal: 1,
      keyLabel: null,
      outcome: 'client_abort',
      startOffsetMs: 0,
      durationMs: 1,
      errorSummary: null,
      requestedReasoningEffort: 'high',
      forwardedReasoningEffort: 'high',
      reasoningAdjustment: 'pass_through',
      reasoningSendScope: 'single_send',
    });
    const beforeCount = (db.prepare('SELECT COUNT(*) AS n FROM request_attempts').get() as { n: number }).n;
    persistRequestAttempts(orphanTrace);
    expect((db.prepare('SELECT COUNT(*) AS n FROM request_attempts').get() as { n: number }).n).toBe(beforeCount);

    // Abort with a canceled row persists its observation.
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
      throw newClientAbortError();
    });
    await runFallbackLoop({
      maxRetries: 1,
      timeBudgetMs: 10_000,
      state: newFallbackState(),
      route: () => makeRoute('cerebras', 'abort-m', key1),
      dispatch: async (route) => {
        await route.provider.chatCompletion(route.apiKey, [{ role: 'user', content: 'hi' }], route.modelId, {
          reasoning_effort: 'high',
          requested_reasoning_effort: 'high',
        });
        return 'done';
      },
      logFailure: () => {},
      onFatal: () => {},
      onRoutingExhausted: () => {},
      onExhausted: () => {},
    });
    const canceledRow = db.prepare("SELECT id FROM requests WHERE status = 'canceled' ORDER BY id DESC LIMIT 1").get() as { id: number };
    const canceledRes = await request('GET', `/api/analytics/requests/${canceledRow.id}`);
    expect(canceledRes.body.attempts[0]).toMatchObject({
      outcome: 'client_abort',
      requestedReasoningEffort: 'high',
      forwardedReasoningEffort: 'high',
      reasoningAdjustment: 'pass_through',
      reasoningSendScope: 'single_send',
    });

    // Concurrent fallback loops stay isolated.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      await new Promise(resolve => setTimeout(resolve, String(url).includes('cerebras') ? 25 : 5));
      return okResponse('concurrent');
    });
    await Promise.all([
      runFallbackLoop({
        maxRetries: 1,
        timeBudgetMs: 10_000,
        state: newFallbackState(),
        route: () => makeRoute('cerebras', 'c-mod', key1),
        dispatch: async (route) => {
          await route.provider.chatCompletion(route.apiKey, [{ role: 'user', content: 'a' }], route.modelId, {
            reasoning_effort: 'low',
            requested_reasoning_effort: 'low',
          });
          logRequest(route.platform, route.modelId, route.keyId, 'success', 1, 1, 25, null);
          return 'done';
        },
        logFailure: () => {},
        onFatal: () => {},
        onRoutingExhausted: () => {},
        onExhausted: () => {},
      }),
      runFallbackLoop({
        maxRetries: 1,
        timeBudgetMs: 10_000,
        state: newFallbackState(),
        route: () => makeRoute('radeon', 'r-mod', key2),
        dispatch: async (route) => {
          await route.provider.chatCompletion(route.apiKey, [{ role: 'user', content: 'b' }], route.modelId, {
            reasoning_effort: 'high',
            requested_reasoning_effort: 'high',
          });
          logRequest(route.platform, route.modelId, route.keyId, 'success', 1, 1, 5, null);
          return 'done';
        },
        logFailure: () => {},
        onFatal: () => {},
        onRoutingExhausted: () => {},
        onExhausted: () => {},
      }),
    ]);
    fetchSpy.mockRestore();

    const cReq = db.prepare("SELECT id FROM requests WHERE model_id = 'c-mod'").get() as { id: number };
    const rReq = db.prepare("SELECT id FROM requests WHERE model_id = 'r-mod'").get() as { id: number };
    const cRes = await request('GET', `/api/analytics/requests/${cReq.id}`);
    const rRes = await request('GET', `/api/analytics/requests/${rReq.id}`);
    expect(cRes.body.attempts[0]).toMatchObject({
      requestedReasoningEffort: 'low',
      forwardedReasoningEffort: 'low',
      reasoningAdjustment: 'pass_through',
    });
    expect(rRes.body.attempts[0]).toMatchObject({
      requestedReasoningEffort: 'high',
      forwardedReasoningEffort: 'medium',
      reasoningAdjustment: 'provider_clamp',
    });
  });

  it('observes nested requestBody.reasoning.effort when flat reasoning_effort is absent', async () => {
    vi.spyOn(samplingParams, 'extendedBodyParams').mockReturnValue({ reasoning: { effort: 'max' } });
    for (const streaming of [false, true]) {
      let sentBody: Record<string, unknown> = {};
      vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
        sentBody = JSON.parse(String(init?.body ?? '{}'));
        return streaming ? okStreamResponse('m') : okResponse('m');
      });
      const provider = new OpenAICompatProvider({
        platform: 'openrouter' as any,
        name: 'OpenRouter',
        baseUrl: 'https://openrouter.example/v1',
      });
      const slot = createAttemptObservationSlot();
      await runWithAttemptObservation(slot, async () => {
        const opts = { reasoning_effort: 'high' as const, requested_reasoning_effort: 'max' as const };
        if (streaming) {
          for await (const _ of provider.streamChatCompletion('k', [{ role: 'user', content: 'hi' }], 'm', opts)) {
            // drain
          }
        } else {
          await provider.chatCompletion('k', [{ role: 'user', content: 'hi' }], 'm', opts);
        }
      });

      expect(sentBody.reasoning_effort).toBeUndefined();
      expect(sentBody.reasoning).toEqual({ effort: 'max' });
      expect(slot.observation).toEqual({
        requestedReasoningEffort: 'max',
        forwardedReasoningEffort: 'max',
        reasoningAdjustment: 'pass_through',
        reasoningSendScope: 'single_send',
      });
    }
  });
});
