import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';

// #2271 item 3: /v1/providers marked a whole platform rate_limited when ANY
// one (model, key) route was cooling down, although other routes could serve.
// The platform is rate_limited only when no enabled key x enabled model route
// is free, the same test routing and /v1/models use (hasUsableKeyForModel).

async function getProviders(app: Express, unifiedKey: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}/v1/providers`, {
    headers: { Authorization: `Bearer ${unifiedKey}` },
  });
  const body = await res.json();
  server.close();
  return body as {
    providers: Array<Record<string, unknown> & { platform: string; status: string }>;
    counts: Record<string, number>;
  };
}

function insertKey(platform: string, opts: { enabled?: number; scope?: string[]; baseUrl?: string } = {}): number {
  const secret = encrypt(`${platform}-${Math.random()}`);
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, model_scope_json, base_url)
    VALUES (?, 'test', ?, ?, ?, 'healthy', ?, ?, ?)
  `).run(
    platform, secret.encrypted, secret.iv, secret.authTag,
    opts.enabled ?? 1, opts.scope ? JSON.stringify(opts.scope) : null, opts.baseUrl ?? null,
  ).lastInsertRowid);
}

function insertModel(platform: string, modelId: string, opts: { enabled?: number; keyId?: number } = {}): void {
  getDb().prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, context_window, enabled, key_id)
    VALUES (?, ?, ?, 50, 50, 32000, ?, ?)
  `).run(platform, modelId, modelId, opts.enabled ?? 1, opts.keyId ?? null);
}

function cool(platform: string, modelId: string, keyId: number, expiresAtMs: number): void {
  getDb().prepare(`
    INSERT OR REPLACE INTO rate_limit_cooldowns (platform, model_id, key_id, expires_at_ms)
    VALUES (?, ?, ?, ?)
  `).run(platform, modelId, keyId, expiresAtMs);
}

const PLATFORM = 'groq';

describe('/v1/providers rate_limited means the provider cannot serve now (#2271)', () => {
  let app: Express;
  let unifiedKey = '';

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    unifiedKey = getUnifiedApiKey();
  });

  beforeEach(() => {
    // A fresh DB per case, with the seeded catalog switched off: its models
    // would otherwise be free routes for the platform under test.
    initDb(':memory:');
    getDb().prepare('UPDATE models SET enabled = 0').run();
    unifiedKey = getUnifiedApiKey();
  });

  const find = (body: Awaited<ReturnType<typeof getProviders>>, platform: string) =>
    body.providers.find(p => p.platform === platform);

  it('one cooling model on one key leaves the provider healthy', async () => {
    const k1 = insertKey(PLATFORM);
    insertKey(PLATFORM);
    insertModel(PLATFORM, 'model-a');
    insertModel(PLATFORM, 'model-b');
    cool(PLATFORM, 'model-a', k1, Date.now() + 60_000);

    const body = await getProviders(app, unifiedKey);
    const p = find(body, PLATFORM)!;
    expect(p.status).toBe('healthy');
    expect(p.resume_at).toBeUndefined();
    expect(p.cooling_routes).toBe(1);
    expect(body.counts).toMatchObject({ healthy: 1, rate_limited: 0 });
  });

  it('a model cooling on one key stays servable on its sibling key', async () => {
    const k1 = insertKey(PLATFORM);
    insertKey(PLATFORM);
    insertModel(PLATFORM, 'model-a');
    cool(PLATFORM, 'model-a', k1, Date.now() + 60_000);

    expect(find(await getProviders(app, unifiedKey), PLATFORM)!.status).toBe('healthy');
  });

  it('every route cooling marks the provider rate_limited, resume_at = soonest free route', async () => {
    const k1 = insertKey(PLATFORM);
    const k2 = insertKey(PLATFORM);
    insertModel(PLATFORM, 'model-a');
    insertModel(PLATFORM, 'model-b');
    const now = Date.now();
    cool(PLATFORM, 'model-a', k1, now + 300_000);
    cool(PLATFORM, 'model-a', k2, now + 120_000);
    cool(PLATFORM, 'model-b', k1, now + 400_000);
    cool(PLATFORM, 'model-b', k2, now + 500_000);

    const body = await getProviders(app, unifiedKey);
    const p = find(body, PLATFORM)!;
    expect(p.status).toBe('rate_limited');
    expect(p.resume_at).toBe(new Date(now + 120_000).toISOString());
    expect(p.cooling_routes).toBe(4);
    expect(body.counts).toMatchObject({ healthy: 0, rate_limited: 1 });
  });

  it('a disabled key does not count as a free route', async () => {
    const k1 = insertKey(PLATFORM);
    insertKey(PLATFORM, { enabled: 0 });
    insertModel(PLATFORM, 'model-a');
    cool(PLATFORM, 'model-a', k1, Date.now() + 60_000);

    expect(find(await getProviders(app, unifiedKey), PLATFORM)!.status).toBe('rate_limited');
  });

  it('a disabled model does not count as a free route', async () => {
    const k1 = insertKey(PLATFORM);
    insertModel(PLATFORM, 'model-a');
    insertModel(PLATFORM, 'model-off', { enabled: 0 });
    cool(PLATFORM, 'model-a', k1, Date.now() + 60_000);

    expect(find(await getProviders(app, unifiedKey), PLATFORM)!.status).toBe('rate_limited');
  });

  it('a cooldown left on a disabled key or model does not mark the provider', async () => {
    const k1 = insertKey(PLATFORM);
    const off = insertKey(PLATFORM, { enabled: 0 });
    insertModel(PLATFORM, 'model-a');
    insertModel(PLATFORM, 'model-off', { enabled: 0 });
    cool(PLATFORM, 'model-a', off, Date.now() + 60_000);
    cool(PLATFORM, 'model-off', k1, Date.now() + 60_000);

    const p = find(await getProviders(app, unifiedKey), PLATFORM)!;
    expect(p.status).toBe('healthy');
    expect(p.cooling_routes).toBeUndefined();
  });

  it('a key scoped away from the free model does not count as a free route', async () => {
    const k1 = insertKey(PLATFORM);
    const k2 = insertKey(PLATFORM, { scope: ['model-a'] });
    insertModel(PLATFORM, 'model-a');
    insertModel(PLATFORM, 'model-b');
    const now = Date.now();
    cool(PLATFORM, 'model-a', k1, now + 60_000);
    cool(PLATFORM, 'model-a', k2, now + 60_000);
    cool(PLATFORM, 'model-b', k1, now + 60_000);
    // model-b on k2 has no cooldown row, but k2 may not serve model-b.

    expect(find(await getProviders(app, unifiedKey), PLATFORM)!.status).toBe('rate_limited');
  });

  it('custom: one relay fully cooling does not hide another relay that can serve', async () => {
    const relayA = insertKey('custom', { baseUrl: 'http://relay-a.example/v1' });
    const relayB = insertKey('custom', { baseUrl: 'http://relay-b.example/v1' });
    insertModel('custom', 'a-model', { keyId: relayA });
    insertModel('custom', 'b-model', { keyId: relayB });
    cool('custom', 'a-model', relayA, Date.now() + 60_000);

    expect(find(await getProviders(app, unifiedKey), 'custom')!.status).toBe('healthy');
  });

  it('custom: a relay key cannot serve another relay\'s model', async () => {
    const relayA = insertKey('custom', { baseUrl: 'http://relay-a.example/v1' });
    insertKey('custom', { baseUrl: 'http://relay-b.example/v1' });
    insertModel('custom', 'a-model', { keyId: relayA });
    cool('custom', 'a-model', relayA, Date.now() + 60_000);

    // relay-b has no models of its own, and its key cannot serve a-model.
    expect(find(await getProviders(app, unifiedKey), 'custom')!.status).toBe('rate_limited');
  });

  it('expired cooldowns are ignored', async () => {
    const k1 = insertKey(PLATFORM);
    insertModel(PLATFORM, 'model-a');
    cool(PLATFORM, 'model-a', k1, Date.now() - 1_000);

    const p = find(await getProviders(app, unifiedKey), PLATFORM)!;
    expect(p.status).toBe('healthy');
    expect(p.cooling_routes).toBeUndefined();
  });
});
