import { describe, it, expect, afterEach, beforeAll, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { clearAllCooldowns, getPausedKeysSummary, setCooldown } from '../../services/ratelimit.js';
import {
  formatRelativeReturnTime,
  formatPausedKeysMessage,
  diagnosePinnedModelUnavailable,
} from '../../services/router.js';
import {
  exhaustedRetryError,
  routingExhaustionBody,
  type AttemptErrorClass,
  type AttemptRecord,
} from '../../lib/fallback-loop.js';

async function request(
  app: Express,
  method: string,
  path: string,
  opts: { body?: unknown; headers?: Record<string, string> } = {},
) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(opts.headers ?? {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json, headers: res.headers };
}

function record(classes: AttemptErrorClass[]): AttemptRecord[] {
  return classes.map((errorClass, i) => ({
    platform: 'groq',
    modelId: `model-${i}`,
    keyOrdinal: i + 1,
    errorClass,
  }));
}

describe('formatRelativeReturnTime & formatPausedKeysMessage', () => {
  const now = 1_700_000_000_000;

  it('formats relative return times cleanly', () => {
    expect(formatRelativeReturnTime(null, now)).toBeNull();
    expect(formatRelativeReturnTime(undefined, now)).toBeNull();
    expect(formatRelativeReturnTime(now - 1000, now)).toBeNull();
    expect(formatRelativeReturnTime(now + 20_000, now)).toBe('in under a minute');
    expect(formatRelativeReturnTime(now + 60_000, now)).toBe('in about 1 minute');
    expect(formatRelativeReturnTime(now + 6 * 60_000, now)).toBe('in about 6 minutes');
    expect(formatRelativeReturnTime(now + 60 * 60_000, now)).toBe('in about 60 minutes');
    expect(formatRelativeReturnTime(now + 2 * 60 * 60_000, now)).toBe('in about 2 hours');
  });

  it('writes short, plain-English messages without em dashes for 1, many, or 0 paused keys', () => {
    const one = formatPausedKeysMessage(1, now + 6 * 60_000, { now });
    expect(one).toBe('1 key is paused by provider free limits and comes back in about 6 minutes. Add keys from more providers in Keys.');
    expect(one).not.toContain('—');

    const manyDifferent = formatPausedKeysMessage(3, now + 6 * 60_000, { now, allReturnSameMinute: false });
    expect(manyDifferent).toBe('3 keys are paused by provider free limits, and the first comes back in about 6 minutes. Add keys from more providers in Keys.');
    expect(manyDifferent).not.toContain('—');

    const manySame = formatPausedKeysMessage(3, now + 6 * 60_000, { now, allReturnSameMinute: true });
    expect(manySame).toBe('3 keys are paused by provider free limits and come back in about 6 minutes. Add keys from more providers in Keys.');
    expect(manySame).not.toContain('—');

    const oneUnknown = formatPausedKeysMessage(1, null, { now });
    expect(oneUnknown).toBe('1 key is paused by provider free limits and will come back on its own. Add keys from more providers in Keys.');

    const zero = formatPausedKeysMessage(0, null, { now });
    expect(zero).toBe('All available keys hit provider free limits right now. Add keys from more providers in Keys.');
  });
});

describe('paused keys exhaustion across OpenAI, Anthropic, Responses, and model Test', () => {
  let app: Express;
  let unifiedKey: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    unifiedKey = getUnifiedApiKey();
  });

  beforeEach(() => {
    clearAllCooldowns();
    getDb().prepare('DELETE FROM api_keys').run();
    getDb().prepare('UPDATE models SET enabled = 1').run();
  });

  function insertKey(platform: string, label: string, enabled = 1, status = 'healthy'): number {
    const enc = encrypt(`sk-fake-${platform}-${label}`);
    return Number(
      getDb().prepare(
        'INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, enabled, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(platform, label, enc.encrypted, enc.iv, enc.authTag, enabled, status).lastInsertRowid,
    );
  }

  function pauseAllModelsForPlatform(platform: string, keyId: number, durationMs: number) {
    const models = getDb().prepare('SELECT model_id FROM models WHERE platform = ? AND enabled = 1').all(platform) as { model_id: string }[];
    for (const m of models) {
      setCooldown(platform, m.model_id, keyId, durationMs);
    }
    return models.length;
  }

  it('case (a): returns clear paused-keys 429 on OpenAI, Anthropic, and Responses routes while preserving protocol shapes', async () => {
    const groqKey = insertKey('groq', 'Groq 1');
    const googleKey = insertKey('google', 'Google 1');
    expect(pauseAllModelsForPlatform('groq', groqKey, 6 * 60_000)).toBeGreaterThan(0);
    expect(pauseAllModelsForPlatform('google', googleKey, 12 * 60_000)).toBeGreaterThan(0);

    const summary = getPausedKeysSummary();
    expect(summary.pausedKeyCount).toBe(2);
    expect(summary.allReturnSameMinute).toBe(false);

    // OpenAI /v1/chat/completions
    const oai = await request(app, 'POST', '/v1/chat/completions', {
      headers: { Authorization: `Bearer ${unifiedKey}` },
      body: { model: 'auto', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(oai.status).toBe(429);
    expect(oai.body.error.type).toBe('rate_limit_error');
    expect(oai.body.error.code).toBe('rate_limit_exceeded');
    expect(oai.body.error.pausedKeyCount).toBe(2);
    expect(oai.body.error.allReturnSameMinute).toBe(false);
    expect(oai.body.error.retryAtMs).toBeGreaterThan(Date.now());
    expect(oai.body.error.cause).toBe('cooldown');
    expect(Number(oai.headers.get('retry-after'))).toBeGreaterThan(300);
    expect(oai.body.error.message).toContain('2 keys are paused by provider free limits, and the first comes back');
    expect(oai.body.error.message).toContain('in about 6 minutes');
    expect(oai.body.error.message).toContain('Add keys from more providers in Keys.');
    expect(oai.body.error.message).not.toContain('models skipped');
    expect(oai.body.error.message).not.toContain('—');

    // Anthropic /v1/messages
    const anth = await request(app, 'POST', '/v1/messages', {
      headers: { 'x-api-key': unifiedKey, 'anthropic-version': '2023-06-01' },
      body: { model: 'claude-sonnet-4-5', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(anth.status).toBe(429);
    expect(anth.body.type).toBe('error');
    expect(anth.body.error.type).toBe('rate_limit_error');
    expect(anth.body.error.code).toBe('rate_limit_exceeded');
    expect(anth.body.error.pausedKeyCount).toBe(2);
    expect(anth.body.error.retryAtMs).toBeGreaterThan(Date.now());
    expect(anth.body.error.message).toContain('2 keys are paused by provider free limits');
    expect(anth.body.error.message).toContain('in about 6 minutes');
    expect(anth.body.error.message).toContain('Add keys from more providers in Keys.');

    // Responses /v1/responses
    const resp = await request(app, 'POST', '/v1/responses', {
      headers: { Authorization: `Bearer ${unifiedKey}` },
      body: { model: 'auto', input: 'hi' },
    });
    expect(resp.status).toBe(429);
    expect(resp.body.error.type).toBe('rate_limit_error');
    expect(resp.body.error.code).toBe('rate_limit_exceeded');
    expect(resp.body.error.pausedKeyCount).toBe(2);
    expect(resp.body.error.retryAtMs).toBeGreaterThan(Date.now());
    expect(resp.body.error.message).toContain('2 keys are paused by provider free limits, and the first comes back');
    expect(resp.body.error.message).toContain('in about 6 minutes');
    expect(resp.body.error.message).toContain('Add keys from more providers in Keys.');
  });

  it('case (a) same-minute return: says "and come back" when all paused keys expire in the same minute', async () => {
    const groqKey = insertKey('groq', 'Groq Same');
    const googleKey = insertKey('google', 'Google Same');
    const sharedDuration = 6 * 60_000;
    expect(pauseAllModelsForPlatform('groq', groqKey, sharedDuration)).toBeGreaterThan(0);
    expect(pauseAllModelsForPlatform('google', googleKey, sharedDuration)).toBeGreaterThan(0);

    const summary = getPausedKeysSummary();
    expect(summary.pausedKeyCount).toBe(2);
    expect(summary.allReturnSameMinute).toBe(true);

    const oai = await request(app, 'POST', '/v1/chat/completions', {
      headers: { Authorization: `Bearer ${unifiedKey}` },
      body: { model: 'auto', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(oai.status).toBe(429);
    expect(oai.body.error.allReturnSameMinute).toBe(true);
    expect(oai.body.error.message).toContain('2 keys are paused by provider free limits and come back in about 6 minutes.');
  });

  it('case (b): distinguishes no key configured (400 no_providers_configured) without listing skipped models', () => {
    const empty = routingExhaustionBody({ message: 'All models exhausted.', status: 429, diagnostics: [] });
    expect(empty.status).toBe(400);
    expect(empty.code).toBe('no_providers_configured');
    expect(empty.message).toContain('Add keys from more providers in Keys.');
    expect(empty.message).not.toContain('models skipped');

    const noKey = routingExhaustionBody({
      message: 'All models exhausted: 1 route checked (1 no usable key configured). 240 models skipped: no key configured for their platform.',
      status: 429,
      diagnostics: [
        'groq/llama-3.3-70b: no enabled+healthy key for platform',
        '240 model(s) skipped: no enabled+healthy key for platform (google, mistral)',
      ],
    });
    expect(noKey.status).toBe(400);
    expect(noKey.code).toBe('no_providers_configured');
    expect(noKey.message).toBe('No provider key is set up for any provider that has this model. Add keys from more providers in Keys.');
    expect(noKey.message).not.toContain('240 models skipped');
  });

  it('case (c): distinguishes capability mismatches (tools, vision, context size) from paused keys', () => {
    const tools = routingExhaustionBody({
      message: 'All models exhausted.',
      status: 429,
      diagnostics: [
        'groq/no-tools-model: no tool-calling support',
        '10 model(s) skipped: no enabled+healthy key for platform (google)',
      ],
    });
    expect(tools.status).toBe(422);
    expect(tools.code).toBe('no_tools_model');
    expect(tools.type).toBe('invalid_request_error');
    expect(tools.message).toContain('tool calling');
    expect(tools.message).toContain('Add keys from more providers in Keys.');

    const vision = routingExhaustionBody({
      message: 'All vision-capable models are rate-limited.',
      status: 429,
      diagnostics: ['groq/text-only: no vision support'],
    });
    expect(vision.status).toBe(422);
    expect(vision.code).toBe('no_vision_model');
    expect(vision.message).toContain('vision');

    const ctx = routingExhaustionBody({
      message: 'All models exhausted.',
      status: 429,
      diagnostics: ['groq/small: context 8192 < estimated 50000'],
    });
    expect(ctx.status).toBe(413);
    expect(ctx.code).toBe('context_length_exceeded');
    expect(ctx.message).toContain('too large');
    expect(ctx.message).toContain('add keys from more providers in Keys.');

    // If a tool-capable model IS present but paused, it must stay a 429 rate_limit_exceeded.
    const k = insertKey('groq', 'Tool Key');
    setCooldown('groq', 'tool-model', k, 6 * 60_000);
    const toolsPaused = routingExhaustionBody({
      message: 'All models exhausted.',
      status: 429,
      diagnostics: [
        'groq/no-tools-model: no tool-calling support',
        'groq/tool-model: 1 key(s) — cooldown:1',
      ],
    });
    expect(toolsPaused.status).toBe(429);
    expect(toolsPaused.code).toBe('rate_limit_exceeded');
    expect(toolsPaused.message).toContain('1 key is paused by provider free limits');
  });

  it('case (d): keeps real upstream failures distinct as 502 upstream_failed without em dashes', () => {
    const upstream = exhaustedRetryError(Object.assign(new Error('502 Bad Gateway'), { status: 502 }), 20, {
      attempts: record(['upstream_error', 'timeout']),
    });
    expect(upstream.status).toBe(502);
    expect(upstream.code).toBe('upstream_failed');
    expect(upstream.type).toBe('provider_error');
    expect(upstream.message).toContain('provider-side failure');
    expect(upstream.message).not.toContain('paused by provider free limits');
    expect(upstream.message).not.toContain('—');
  });

  // #2653: an image request counted every paused key and promised the return
  // time of a text-only one, so the client came back too early and failed again.
  describe('image requests count only the keys that can serve them', () => {
    const imageTurn = [
      { role: 'user', content: [
        { type: 'text', text: 'look' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
      ] },
      { role: 'assistant', content: [{ type: 'text', text: 'A pixel.' }] },
      { role: 'user', content: 'now fix the css' },
    ];
    const ask = (tools?: unknown[]) => request(app, 'POST', '/v1/messages', {
      headers: { 'x-api-key': unifiedKey, 'anthropic-version': '2023-06-01' },
      body: { model: 'auto', max_tokens: 64, messages: imageTurn, ...(tools ? { tools } : {}) },
    });
    let flags: { id: number; supports_vision: number; supports_tools: number }[];

    beforeEach(() => {
      const db = getDb();
      flags = db.prepare('SELECT id, supports_vision, supports_tools FROM models').all() as typeof flags;
      db.prepare("UPDATE models SET supports_vision = 0 WHERE platform IN ('groq', 'nvidia')").run();
      db.prepare("UPDATE models SET supports_vision = 1, supports_tools = 1 WHERE platform = 'google'").run();
      // Google holds the vision models and is back in an hour; Groq is text-only and back in two minutes.
      pauseAllModelsForPlatform('google', insertKey('google', 'Vision'), 60 * 60_000);
      pauseAllModelsForPlatform('groq', insertKey('groq', 'Text'), 2 * 60_000);
    });
    afterEach(() => {
      const restore = getDb().prepare('UPDATE models SET supports_vision = ?, supports_tools = ? WHERE id = ?');
      for (const f of flags) restore.run(f.supports_vision, f.supports_tools, f.id);
    });

    it('leaves a paused text-only key out of the count and the retry time', async () => {
      const res = await ask();
      expect(res.status).toBe(429);
      expect(res.body.error.pausedKeyCount).toBe(1);
      expect(res.body.error.message).toBe('All vision-capable models are rate-limited: 1 key is paused by provider free limits and comes back in about 60 minutes. Add keys from more providers in Keys.');
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(3500);
    });

    it('names a vision model with a healthy key that was skipped for having no tool support', async () => {
      insertKey('nvidia', 'Healthy');
      getDb().prepare("UPDATE models SET supports_vision = 1, supports_tools = 0 WHERE id = (SELECT id FROM models WHERE platform = 'nvidia' AND enabled = 1 LIMIT 1)").run();
      const res = await ask([{ name: 'Read', description: 'x', input_schema: { type: 'object', properties: {} } }]);
      expect(res.status).toBe(429);
      expect(res.body.error.pausedKeyCount).toBe(1);
      expect(res.body.error.message).toBe('The vision-capable models that fit this request are rate-limited: 1 key is paused by provider free limits and comes back in about 60 minutes. 1 other vision model was skipped: 1 without tool support. Choose a provider with a model that supports both vision and tool calling. Add keys from more providers in Keys.');
    });
  });

  it('a request that failed on its last key counts that key, not an unrelated paused one (#2653)', async () => {
    const tried = insertKey('google', 'Tried');
    setCooldown('groq', 'unrelated', insertKey('groq', 'Other'), 2 * 60_000);
    const route = { platform: 'google', modelId: 'vision-model', keyId: tried };
    setCooldown(route.platform, route.modelId, route.keyId, 60 * 60_000);
    const attempts = record(['rate_limited']);
    const scoped = exhaustedRetryError(new Error('429'), undefined, { attempts, pausedRoutes: [route, route] });
    expect(scoped.pausedKeyCount).toBe(1);
    expect(scoped.message).toContain('in about 60 minutes');
    // Without the routes (the loop stopped early) every paused key still counts.
    expect(exhaustedRetryError(new Error('429'), undefined, { attempts }).pausedKeyCount).toBe(2);
  });

  it('diagnosePinnedModelUnavailable distinguishes paused keys from missing keys', () => {
    const model = getDb().prepare("SELECT id, platform, model_id FROM models WHERE platform = 'groq' AND enabled = 1 LIMIT 1").get() as {
      id: number; platform: string; model_id: string;
    };
    expect(model).toBeDefined();

    // No key yet
    const noKey = diagnosePinnedModelUnavailable(model.id);
    expect(noKey.reason).toBe('no_key');
    expect(noKey.error).toContain('No enabled API key');

    // Key exists and is paused by cooldown
    const keyId = insertKey('groq', 'Groq Paused');
    setCooldown('groq', model.model_id, keyId, 6 * 60_000);
    const paused = diagnosePinnedModelUnavailable(model.id);
    expect(paused.reason).toBe('paused');
    expect(paused.pausedKeyCount).toBe(1);
    expect(paused.retryAtMs).toBeGreaterThan(Date.now());
    expect(paused.error).toContain('1 key is paused by provider free limits');
    expect(paused.error).toContain('in about 6 minutes');
  });
});
