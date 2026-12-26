import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { decrypt } from '../../lib/crypto.js';
import { applyDeclarativeConfig, applyDeclarativeConfigFromEnv } from '../../services/declarative-config.js';
import { resolveCustomEndpointKey } from '../../services/custom-endpoint.js';
import { getRoutingStrategy } from '../../services/router.js';

// #2271 item 1: the install guide's own Ollama example declares a custom
// provider with no apiKey. The schema allows it, but the apply threw
// "key is required for custom" and, since the apply runs at boot, the server
// exited. A keyless custom endpoint must store the same 'no-key' sentinel the
// dashboard stores, and every entry whose problem depends on what is already
// in the database (or on which providers this build knows) must degrade to a
// warning instead of stopping the server.

const OLLAMA = 'http://host.docker.internal:11434/v1';
const DOC_EXAMPLE = {
  customProviders: [{
    baseUrl: OLLAMA,
    label: 'Ollama',
    models: [{ model: 'llama3.1:8b', displayName: 'Local Llama' }],
  }],
};

interface KeyRow { id: number; label: string; encrypted_key: string; iv: string; auth_tag: string; enabled: number }

function endpointKeys(baseUrl: string): Array<KeyRow & { secret: string }> {
  const rows = getDb().prepare(
    "SELECT id, label, encrypted_key, iv, auth_tag, enabled FROM api_keys WHERE platform = 'custom' AND base_url = ? ORDER BY id",
  ).all(baseUrl) as KeyRow[];
  return rows.map(r => ({ ...r, secret: decrypt(r.encrypted_key, r.iv, r.auth_tag) }));
}

function modelKeyId(modelId: string): number | null {
  return (getDb().prepare("SELECT key_id FROM models WHERE platform = 'custom' AND model_id = ?").get(modelId) as
    { key_id: number | null } | undefined)?.key_id ?? null;
}

describe('declarative config: keyless custom providers (#2271)', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  beforeEach(() => {
    delete process.env.FREEAPI_CONFIG_JSON;
    delete process.env.FREEAPI_CONFIG_PATH;
    const db = getDb();
    db.prepare("DELETE FROM fallback_config WHERE model_db_id IN (SELECT id FROM models WHERE platform = 'custom')").run();
    db.prepare("DELETE FROM profile_models WHERE model_db_id IN (SELECT id FROM models WHERE platform = 'custom')").run();
    db.prepare("DELETE FROM models WHERE platform = 'custom'").run();
    db.prepare('DELETE FROM api_keys').run();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    delete process.env.FREEAPI_CONFIG_JSON;
  });

  it('boots with the install guide example and stores the no-key sentinel', () => {
    process.env.FREEAPI_CONFIG_JSON = JSON.stringify(DOC_EXAMPLE);
    const result = applyDeclarativeConfigFromEnv();
    expect(result.customModels).toBe(1);
    expect(result.warnings).toEqual([]);
    const keys = endpointKeys(OLLAMA);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ secret: 'no-key', label: 'Ollama', enabled: 1 });
    expect(modelKeyId('llama3.1:8b')).toBe(keys[0]!.id);
  });

  it('re-applying the keyless config on every boot makes no duplicate rows', () => {
    applyDeclarativeConfig(DOC_EXAMPLE);
    applyDeclarativeConfig(DOC_EXAMPLE);
    applyDeclarativeConfig(DOC_EXAMPLE);
    const keys = endpointKeys(OLLAMA);
    expect(keys).toHaveLength(1);
    expect(keys[0]!.secret).toBe('no-key');
    expect((getDb().prepare("SELECT COUNT(*) AS n FROM models WHERE platform = 'custom'").get() as { n: number }).n).toBe(1);
    expect(modelKeyId('llama3.1:8b')).toBe(keys[0]!.id);
  });

  it('a later config with a real key replaces the sentinel in place', () => {
    applyDeclarativeConfig(DOC_EXAMPLE);
    const before = endpointKeys(OLLAMA)[0]!;
    applyDeclarativeConfig({ customProviders: [{ ...DOC_EXAMPLE.customProviders[0], apiKey: 'sk-real' }] });
    const after = endpointKeys(OLLAMA);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: before.id, secret: 'sk-real' });
    expect(modelKeyId('llama3.1:8b')).toBe(before.id);
  });

  it('a keyless entry never overwrites a real key the endpoint already has', () => {
    // Same rule as the dashboard: no key submitted means "use what is there".
    resolveCustomEndpointKey(getDb(), OLLAMA, 'sk-from-dashboard', 'Ollama');
    applyDeclarativeConfig(DOC_EXAMPLE);
    const keys = endpointKeys(OLLAMA);
    expect(keys).toHaveLength(1);
    expect(keys[0]!.secret).toBe('sk-from-dashboard');
  });

  it('the dashboard path upgrades a sentinel the config stored, and the config then keeps it', () => {
    applyDeclarativeConfig(DOC_EXAMPLE);
    const sentinelId = endpointKeys(OLLAMA)[0]!.id;
    const resolved = resolveCustomEndpointKey(getDb(), OLLAMA, 'sk-added-later', undefined);
    expect(resolved.keyId).toBe(sentinelId);
    applyDeclarativeConfig(DOC_EXAMPLE);
    const keys = endpointKeys(OLLAMA);
    expect(keys).toHaveLength(1);
    expect(keys[0]!.secret).toBe('sk-added-later');
  });

  it('re-declaring one key of a pooled endpoint updates that row, not the first one', () => {
    resolveCustomEndpointKey(getDb(), OLLAMA, 'sk-one', 'one');
    resolveCustomEndpointKey(getDb(), OLLAMA, 'sk-two', 'two');
    applyDeclarativeConfig({ keys: [{ platform: 'custom', baseUrl: OLLAMA, key: 'sk-two', label: 'two' }] });
    expect(endpointKeys(OLLAMA).map(k => k.secret)).toEqual(['sk-one', 'sk-two']);
  });

  it('a keys entry for a custom endpoint without a key stores the sentinel too', () => {
    const result = applyDeclarativeConfig({ keys: [{ platform: 'custom', baseUrl: OLLAMA, label: 'Ollama' }] });
    expect(result.keys).toBe(1);
    expect(result.warnings).toEqual([]);
    applyDeclarativeConfig({ keys: [{ platform: 'custom', baseUrl: OLLAMA, label: 'Ollama' }] });
    const keys = endpointKeys(OLLAMA);
    expect(keys).toHaveLength(1);
    expect(keys[0]!.secret).toBe('no-key');
  });

  it('a custom keys entry without a baseUrl is refused at schema validation, before any write', () => {
    expect(() => applyDeclarativeConfig({
      keys: [{ platform: 'groq', key: 'gsk_x' }, { platform: 'custom', key: 'sk-x' }],
    })).toThrow(/invalid declarative config: keys\.1\.baseUrl/);
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM api_keys').get() as { n: number }).n).toBe(0);
  });
});

describe('declarative config: entries that cannot apply are skipped at boot (#2271)', () => {
  const RELAY_A = 'http://127.0.0.1:9401/v1';
  const RELAY_B = 'http://127.0.0.1:9402/v1';
  let warn: ReturnType<typeof vi.spyOn>;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  beforeEach(() => {
    const db = getDb();
    db.prepare("DELETE FROM fallback_config WHERE model_db_id IN (SELECT id FROM models WHERE platform = 'custom')").run();
    db.prepare("DELETE FROM profile_models WHERE model_db_id IN (SELECT id FROM models WHERE platform = 'custom')").run();
    db.prepare("DELETE FROM models WHERE platform = 'custom'").run();
    db.prepare('DELETE FROM api_keys').run();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    delete process.env.FREEAPI_CONFIG_JSON;
  });

  it('skips a keys entry for a platform this build does not know, and applies the rest', () => {
    // A provider can leave the catalog in a later release; a config that named
    // it must not stop the upgraded server from starting (same class as #600).
    process.env.FREEAPI_CONFIG_JSON = JSON.stringify({
      keys: [
        { platform: 'retired-provider', key: 'x' },
        { platform: 'groq', key: 'gsk_config_key', label: 'config' },
      ],
    });
    const result = applyDeclarativeConfigFromEnv();
    expect(result.keys).toBe(1);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/keys\[0\].*unknown provider platform: retired-provider.*entry skipped/);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('retired-provider'));
    expect((getDb().prepare("SELECT COUNT(*) AS n FROM api_keys WHERE platform = 'groq'").get() as { n: number }).n).toBe(1);
  });

  it('a second relay added later in the dashboard does not stop the next boot', () => {
    // Boot 1: one relay, and a model edit with no endpoint, which is valid.
    const config = {
      customProviders: [{ baseUrl: RELAY_A, apiKey: 'sk-a', models: ['shared-model'] }],
      models: [{ platform: 'custom', modelId: 'shared-model', displayName: 'Shared' }],
      fallback: [{ platform: 'custom', modelId: 'shared-model', priority: 1 }],
      routing: { strategy: 'fastest' as const },
    };
    expect(applyDeclarativeConfig(config).warnings).toEqual([]);

    // The operator adds a second relay serving the same model id by hand.
    applyDeclarativeConfig({ customProviders: [{ baseUrl: RELAY_B, apiKey: 'sk-b', models: ['shared-model'] }] });

    // Boot 2: the same config is now ambiguous. It must warn, not throw.
    process.env.FREEAPI_CONFIG_JSON = JSON.stringify(config);
    const result = applyDeclarativeConfigFromEnv();
    expect(result.models).toBe(0);
    expect(result.fallback).toBe(0);
    expect(result.routing).toBe(true);
    expect(getRoutingStrategy()).toBe('fastest');
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toMatch(/^models\[0\].*more than one endpoint.*entry skipped$/);
    expect(result.warnings[1]).toMatch(/^fallback\[0\].*more than one endpoint.*entry skipped$/);
    // The skipped edit touched neither relay (customProviders re-seeds relay
    // A's name on every apply, so it reads 'shared-model' again too).
    const names = getDb().prepare(
      "SELECT display_name FROM models WHERE platform = 'custom' AND model_id = 'shared-model' ORDER BY id",
    ).all() as Array<{ display_name: string }>;
    expect(names.map(n => n.display_name)).toEqual(['shared-model', 'shared-model']);
  });

  it('skips a models entry that names an endpoint no longer on record', () => {
    applyDeclarativeConfig({ customProviders: [{ baseUrl: RELAY_A, apiKey: 'sk-a', models: ['m1'] }] });
    const result = applyDeclarativeConfig({
      models: [{ platform: 'custom', modelId: 'm1', endpoint: 'http://gone.example/v1', displayName: 'x' }],
    });
    expect(result.models).toBe(0);
    expect(result.warnings[0]).toMatch(/no custom endpoint matching/);
  });

  it('all-zero routing weights are refused at schema validation, before any write', () => {
    expect(() => applyDeclarativeConfig({
      keys: [{ platform: 'groq', key: 'gsk_x', label: 'zero-weights' }],
      routing: { strategy: 'custom', weights: { reliability: 0, speed: 0, intelligence: 0 } },
    })).toThrow(/invalid declarative config: routing\.weights/);
    expect((getDb().prepare("SELECT COUNT(*) AS n FROM api_keys WHERE label = 'zero-weights'").get() as { n: number }).n).toBe(0);
  });

  it('malformed JSON still stops the apply loudly', () => {
    process.env.FREEAPI_CONFIG_JSON = '{ not json';
    expect(() => applyDeclarativeConfigFromEnv()).toThrow();
  });
});
