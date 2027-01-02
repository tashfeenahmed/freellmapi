import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, getUnifiedApiKey, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { getProvider } from '../../providers/index.js';
import { clearCache } from '../../services/cache.js';

async function postChat(app: Express, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${getUnifiedApiKey()}`,
        ...headers
      },
      body: JSON.stringify(body)
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, body: json };
  } finally {
    server.close();
  }
}

function seedGatewayModel(platform: 'kado' | 'meganova', modelId: string) {
  const db = getDb();
  const enc = encrypt(`synthetic-${platform}-key`);
  db.prepare(
    "INSERT INTO api_keys(platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES(?, 'test', ?, ?, ?, 'healthy', 1)"
  ).run(platform, enc.encrypted, enc.iv, enc.authTag);
  const info = db.prepare(
    'INSERT INTO models(platform, model_id, display_name, context_window, intelligence_rank, speed_rank, supports_tools, supports_vision, enabled) VALUES(?, ?, ?, 32768, 50, 50, 0, 0, 1)'
  ).run(platform, modelId, modelId);
  const modelDbId = Number(info.lastInsertRowid);
  db.prepare('INSERT INTO fallback_config(model_db_id, priority, enabled) VALUES(?, 1, 1)').run(modelDbId);
  return modelDbId;
}

describe('provider-qualified MegaNova and Kado dispatch (#2737)', () => {
  let app: Express;

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    clearCache();
    initDb(':memory:');
    app = createApp();
    // Disable unrelated seeded routes so only the gateway under test is eligible.
    getDb().prepare('UPDATE models SET enabled = 0').run();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearCache();
    getDb().close();
  });

  it('routes kado:kado with kadoSubject opt-in and bypasses the response cache', async () => {
    seedGatewayModel('kado', 'kado');
    getDb().prepare("INSERT OR REPLACE INTO settings(key, value) VALUES('response_cache_enabled', '1')").run();
    const kado = getProvider('kado')!;
    const spy = vi.spyOn(kado, 'chatCompletion').mockImplementation(async (_key, _msgs, model, opts) => {
      expect(opts?.kadoSubject).toMatch(/^[a-f0-9]{64}$/);
      return {
        id: 'chatcmpl-kado',
        object: 'chat.completion',
        created: 1,
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'READY17' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 }
      };
    });

    const first = await postChat(app, {
      model: 'kado:kado',
      messages: [{ role: 'user', content: 'Reply only READY17' }],
      temperature: 0,
      stream: false
    });
    const second = await postChat(app, {
      model: 'kado:kado',
      messages: [{ role: 'user', content: 'Reply only READY17' }],
      temperature: 0,
      stream: false
    });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body?.choices?.[0]?.message?.content).toBe('READY17');
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('routes bare kado identically with kadoSubject opt-in', async () => {
    seedGatewayModel('kado', 'kado');
    const kado = getProvider('kado')!;
    const spy = vi.spyOn(kado, 'chatCompletion').mockImplementation(async (_key, _msgs, model, opts) => {
      expect(opts?.kadoSubject).toMatch(/^[a-f0-9]{64}$/);
      return {
        id: 'chatcmpl-kado-bare',
        object: 'chat.completion',
        created: 1,
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }
      };
    });

    const res = await postChat(app, {
      model: 'kado',
      messages: [{ role: 'user', content: 'hi' }],
      stream: false
    });
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('routes meganova:<model_id> and bare <model_id> without failing with no_providers_configured', async () => {
    const modelId = 'meganova-ai/manta-mini-1.0';
    seedGatewayModel('meganova', modelId);
    const meganova = getProvider('meganova')!;
    const spy = vi.spyOn(meganova, 'chatCompletion').mockImplementation(async (_key, _msgs, model) => ({
      id: 'chatcmpl-mega',
      object: 'chat.completion',
      created: 1,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }
    }));

    const qualified = await postChat(app, {
      model: `meganova:${modelId}`,
      messages: [{ role: 'user', content: 'hi' }],
      stream: false
    });
    const bare = await postChat(app, {
      model: modelId,
      messages: [{ role: 'user', content: 'hi' }],
      stream: false
    });

    expect(qualified.status).toBe(200);
    expect(bare.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls.map((c) => c[2])).toEqual([modelId, modelId]);
  });

  it('does not route kado or meganova when prefixed with another platform', async () => {
    seedGatewayModel('kado', 'kado');
    seedGatewayModel('meganova', 'meganova-ai/manta-mini-1.0');
    const kadoSpy = vi.spyOn(getProvider('kado')!, 'chatCompletion');
    const megaSpy = vi.spyOn(getProvider('meganova')!, 'chatCompletion');

    const badKado = await postChat(app, {
      model: 'groq:kado',
      messages: [{ role: 'user', content: 'hi' }],
      stream: false
    });
    const badMega = await postChat(app, {
      model: 'groq:meganova-ai/manta-mini-1.0',
      messages: [{ role: 'user', content: 'hi' }],
      stream: false
    });

    expect(badKado.status).toBe(404);
    expect(badMega.status).toBe(404);
    expect(kadoSpy).not.toHaveBeenCalled();
    expect(megaSpy).not.toHaveBeenCalled();
  });
});
