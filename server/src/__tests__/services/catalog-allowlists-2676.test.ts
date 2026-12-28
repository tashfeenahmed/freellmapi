import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb, setSetting } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { applyCatalog, reapplyCachedCatalog } from '../../services/catalog-sync.js';
import { runEmbeddings } from '../../services/embeddings.js';
import { runImageGeneration } from '../../services/media.js';
import { clearCooldownsForKey } from '../../services/ratelimit.js';

const OVH = 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/embeddings';
const MISTRAL = 'https://api.mistral.ai/v1/embeddings';
const AGNES = 'https://apihub.agnes-ai.com/v1/images/generations';
const EMBEDDINGS = [
  ['ovh', 'bge-m3', 1024, OVH],
  ['ovh', 'Qwen3-Embedding-8B', 4096, OVH],
  ['ovh', 'bge-multilingual-gemma2', 3584, OVH],
  ['mistral', 'mistral-embed', 1024, MISTRAL],
  ['mistral', 'codestral-embed', 1536, MISTRAL],
] as const;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const embeddingRow = (platform: string, modelId: string, dimensions: number, family = `${platform}-${modelId}`, priority = 1) => ({
  platform, modelId, family, displayName: modelId, dimensions, maxInputTokens: null, priority, enabled: true, quotaLabel: 'test',
});
const imageRow = (modelId: string) => ({
  platform: 'agnes', modelId, displayName: modelId, modality: 'image' as const, intelligenceRank: 5, speedRank: 5, sizeLabel: '',
  limits: { rpm: null, rpd: null, tpm: null, tpd: null }, monthlyTokenBudget: '', contextWindow: null,
  enabled: true, supportsVision: false, supportsTools: false,
});
const catalog = {
  version: '2099.01.01', generatedAt: '2099-01-01T00:00:00Z', tier: 'live' as const, quirks: [],
  models: [imageRow('agnes-image-2.0-flash'), imageRow('agnes-image-2.1-flash')],
  embeddings: EMBEDDINGS.map(([platform, model, width]) => embeddingRow(platform, model, width)),
};

function addKey(platform: string, value: string): number {
  const secret = encrypt(value);
  return Number(getDb().prepare(`INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled)
    VALUES (?, 'test', ?, ?, ?, 'healthy', 1)`).run(platform, secret.encrypted, secret.iv, secret.authTag).lastInsertRowid);
}

interface Call { url: string; auth: string | null; body: any }

/** The three upstreams as they answer in reality: any other address is a 404,
 *  and a request field they do not know is a 422. */
function upstream(answer?: (call: Call) => Response | undefined): Call[] {
  const calls: Call[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const call: Call = {
      url: String(input),
      auth: new Headers(init?.headers).get('authorization'),
      body: JSON.parse(String(init?.body)),
    };
    calls.push(call);
    const special = answer?.(call);
    if (special) return special;
    if (call.url === AGNES) return Response.json({ data: [{ url: 'https://cdn.example.com/cube.png', b64_json: PNG }] });
    if (call.url !== OVH && call.url !== MISTRAL) return Response.json({ message: 'no Route matched with those values' }, { status: 404 });
    const { model, input: texts, output_dimension: wanted, ...unknown } = call.body;
    const row = EMBEDDINGS.find(e => e[1] === model && e[3] === call.url);
    if (!row || !Array.isArray(texts) || Object.keys(unknown).length || (wanted !== undefined && model !== 'codestral-embed')) {
      return Response.json({ message: 'invalid request' }, { status: 422 });
    }
    const data = texts.map((_: string, index: number) => ({ object: 'embedding', index, embedding: Array(wanted ?? row[2]).fill((index + 1) / 10) }));
    return Response.json({ object: 'list', model, data: data.reverse(), usage: { prompt_tokens: 7, total_tokens: 7 } });
  });
  return calls;
}

describe('OVH, Mistral and Agnes catalog rows for embeddings and images (#2676)', () => {
  beforeEach(() => { process.env.ENCRYPTION_KEY = '0'.repeat(64); initDb(':memory:'); });
  afterEach(() => { vi.restoreAllMocks(); getDb().close(); });

  const tableRows = () => [
    ...getDb().prepare("SELECT platform, model_id FROM embedding_models WHERE platform IN ('ovh', 'mistral')").all() as { platform: string; model_id: string }[],
    ...getDb().prepare("SELECT platform, model_id FROM media_models WHERE platform = 'agnes' AND modality = 'image'").all() as { platform: string; model_id: string }[],
  ].map(r => `${r.platform}/${r.model_id}`).sort();
  const allSeven = [...EMBEDDINGS.map(e => `${e[0]}/${e[1]}`), 'agnes/agnes-image-2.0-flash', 'agnes/agnes-image-2.1-flash'].sort();

  it('imports all seven rows and skips none', () => {
    const counts = applyCatalog(getDb(), catalog);
    expect(counts.skippedUnknownPlatform).toBe(0);
    expect(tableRows()).toEqual(allSeven);
  });

  it('adds the rows an older app skipped at the next start, with the same catalog version', () => {
    setSetting('catalog_applied_version', catalog.version);
    setSetting('catalog_applied_tier', catalog.tier);
    setSetting('catalog_applied_json', JSON.stringify(catalog));
    expect(tableRows()).toEqual([]);
    expect(reapplyCachedCatalog()).toEqual({ reapplied: true, version: catalog.version });
    expect(tableRows()).toEqual(allSeven);
  });

  it.each(EMBEDDINGS)('embeds with %s %s at %i dimensions, in input order', async (platform, model, width, url) => {
    addKey(platform, 'real-key');
    applyCatalog(getDb(), catalog);
    const calls = upstream();
    const result = await runEmbeddings(model, ['first', 'second']);
    expect(calls).toEqual([{ url, auth: 'Bearer real-key', body: { model, input: ['first', 'second'] } }]);
    expect(result).toMatchObject({ platform, modelId: model, dimensions: width, inputTokens: 7 });
    expect(result.vectors.map(v => v[0])).toEqual([0.1, 0.2]);
  });

  it('sends no Authorization header for the keyless OVH credential', async () => {
    addKey('ovh', 'no-key');
    applyCatalog(getDb(), catalog);
    const calls = upstream();
    await runEmbeddings('Qwen3-Embedding-8B', ['a']);
    expect(calls.map(c => c.auth)).toEqual([null]);
  });

  it('sends the codestral-embed size as output_dimension', async () => {
    addKey('mistral', 'real-key');
    applyCatalog(getDb(), catalog);
    const calls = upstream();
    expect((await runEmbeddings('codestral-embed', ['a'], 512)).dimensions).toBe(512);
    expect(calls[0]!.body).toEqual({ model: 'codestral-embed', input: ['a'], output_dimension: 512 });
    expect((await runEmbeddings('codestral-embed', ['a'], 1536)).dimensions).toBe(1536);
    expect(calls[1]!.body).toEqual({ model: 'codestral-embed', input: ['a'] });
  });

  it.each([['mistral', 'mistral-embed', 1024], ['ovh', 'Qwen3-Embedding-8B', 4096]])(
    'refuses another size for fixed-size %s %s without calling the provider', async (platform, model, width) => {
      addKey(platform, 'real-key');
      applyCatalog(getDb(), catalog);
      const calls = upstream();
      await expect(runEmbeddings(model, ['a'], 256)).rejects.toThrow('does not support an embedding dimension override');
      expect(calls).toEqual([]);
      expect((await runEmbeddings(model, ['a'], width)).dimensions).toBe(width);
    });

  it('serves a known model when the catalog states a wrong size', async () => {
    addKey('ovh', 'no-key');
    applyCatalog(getDb(), { ...catalog, embeddings: [embeddingRow('ovh', 'bge-multilingual-gemma2', 1024)] });
    upstream();
    expect((await runEmbeddings('bge-multilingual-gemma2', ['a'])).dimensions).toBe(3584);
  });

  const vector = (index: number, width = 1024) => ({ index, embedding: Array(width).fill(0.1) });
  it.each([
    ['a missing vector', [vector(0)]],
    ['duplicate indices', [vector(0), vector(0)]],
    ['mixed sizes', [vector(0), vector(1, 512)]],
    ['the wrong size', [vector(0, 512), vector(1, 512)]],
  ])('rejects a reply with %s', async (_name, data) => {
    addKey('mistral', 'real-key');
    applyCatalog(getDb(), catalog);
    upstream(() => Response.json({ model: 'mistral-embed', data }));
    await expect(runEmbeddings('mistral-embed', ['a', 'b'])).rejects.toMatchObject({ status: 502, message: expect.stringContaining('Mistral returned mismatched') });
  });

  it('asks OVH once after a long 429, then uses the next provider of the family', async () => {
    const ovhKey = addKey('ovh', 'no-key');
    addKey('nvidia', 'real-key');
    applyCatalog(getDb(), { ...catalog, embeddings: [
      embeddingRow('ovh', 'bge-m3', 1024, 'shared', 1), embeddingRow('nvidia', 'baai/bge-m3', 1024, 'shared', 2),
      embeddingRow('ovh', 'Qwen3-Embedding-8B', 4096, 'only-ovh'),
    ] });
    let limited = true;
    const calls = upstream(call => {
      if (call.url !== OVH) return Response.json({ data: [vector(0)] });
      return limited ? Response.json({ message: 'API rate limit exceeded' }, { status: 429, headers: { 'Retry-After': '276292' } }) : undefined;
    });
    const askedOvh = () => calls.filter(c => c.url === OVH).length;
    for (let i = 0; i < 3; i++) expect((await runEmbeddings('shared', ['a'])).platform).toBe('nvidia');
    expect(askedOvh()).toBe(1);

    // No other provider: a 429 with a wait (parseRetryAfterMs caps it at a day), from OVH first and from the bench after.
    for (let i = 0; i < 2; i++) {
      const err = await runEmbeddings('only-ovh', ['a']).catch(e => e);
      expect(err.status).toBe(429);
      expect(err.retryAfterMs).toBeGreaterThan(86_000_000);
    }
    expect(askedOvh()).toBe(2);

    // Saving a real key on the row lifts the bench (routes/keys.ts).
    limited = false;
    clearCooldownsForKey(ovhKey);
    expect((await runEmbeddings('shared', ['a'])).platform).toBe('ovh');
  });

  it('generates an Agnes image and returns both the URL and the inline bytes', async () => {
    addKey('agnes', 'real-key');
    applyCatalog(getDb(), catalog);
    const calls = upstream();
    const result = await runImageGeneration('agnes-image-2.0-flash', { prompt: 'a blue glass cube', size: 'auto' }, undefined, 'url');
    expect(calls).toEqual([{ url: AGNES, auth: 'Bearer real-key', body: {
      model: 'agnes-image-2.0-flash', prompt: 'a blue glass cube', n: 1, size: '1024x1024',
      return_base64: true, extra_body: { response_format: 'b64_json' },
    } }]);
    expect(result.images).toEqual([{ url: 'https://cdn.example.com/cube.png', b64_json: PNG }]);
  });

  it.each(['', undefined, 'not-an-image'])('falls back to the Agnes URL when b64_json is %j', async b64_json => {
    addKey('agnes', 'real-key');
    applyCatalog(getDb(), catalog);
    upstream(() => Response.json({ data: [{ url: 'https://cdn.example.com/cube.png', b64_json }] }));
    const result = await runImageGeneration('agnes-image-2.1-flash', { prompt: 'x' });
    expect(result.images).toEqual([{ url: 'https://cdn.example.com/cube.png' }]);
  });

  it.each([{ data: [{ b64_json: 'not-an-image' }] }, { data: [{ url: '', b64_json: '' }] }, { data: [] }, { error: { message: 'no' } }])(
    'rejects an Agnes reply without an image: %j', async body => {
      addKey('agnes', 'real-key');
      applyCatalog(getDb(), catalog);
      upstream(() => Response.json(body));
      await expect(runImageGeneration('agnes-image-2.0-flash', { prompt: 'x' })).rejects.toMatchObject({ status: 502 });
    });
});
