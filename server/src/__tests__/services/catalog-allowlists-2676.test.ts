import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { applyCatalog } from '../../services/catalog-sync.js';
import { EMBEDDING_PLATFORMS, runEmbeddings } from '../../services/embeddings.js';
import { MEDIA_PLATFORMS, runImageGeneration } from '../../services/media.js';

const json = (body: unknown) => new Response(JSON.stringify(body));

// The catalog is the source of truth; these three platforms must be in the
// sync allowlists or a healthy catalog silently loses their rows (#2676).
const catalog = {
  version: '2099.01.01',
  generatedAt: new Date().toISOString(),
  tier: 'live',
  models: [
    {
      platform: 'agnes',
      modelId: 'agnes-image-2.0-flash',
      displayName: 'Agnes Image 2.0 Flash',
      modality: 'image',
      intelligenceRank: 5,
      speedRank: 5,
      enabled: true,
    },
  ],
  embeddings: [
    {
      platform: 'ovh',
      modelId: 'bge-m3',
      family: 'ovh-bge-m3',
      displayName: 'bge-m3',
      dimensions: 1024,
      maxInputTokens: null,
      priority: 1,
      enabled: true,
      quotaLabel: 'Shared free managed allowance',
    },
    {
      platform: 'mistral',
      modelId: 'mistral-embed',
      family: 'mistral-embed',
      displayName: 'Mistral Embed',
      dimensions: 1024,
      maxInputTokens: null,
      priority: 1,
      enabled: true,
      quotaLabel: 'Shared free managed allowance',
    },
  ],
  quirks: [],
};

function seedEmbedding(platform: string, model: string, dimensions: number) {
  const db = getDb();
  const secret = encrypt(`${platform}-test-key`);
  db.prepare(`INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled)
    VALUES (?, 'test', ?, ?, ?, 'healthy', 1)`).run(platform, secret.encrypted, secret.iv, secret.authTag);
  const result = applyCatalog(db, { ...catalog, embeddings: [{
    platform, modelId: model, family: `${platform}-test`, displayName: model,
    dimensions, maxInputTokens: null, priority: 1, enabled: true, quotaLabel: 'test',
  }] });
  expect(result.skippedUnknownPlatform).toBe(0);
}

function seedAgnesImage() {
  const db = getDb();
  const secret = encrypt('agnes-test-key');
  db.prepare(`INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled)
    VALUES ('agnes', 'test', ?, ?, ?, 'healthy', 1)`).run(secret.encrypted, secret.iv, secret.authTag);
  const result = applyCatalog(db, {
    version: '2099.01.01',
    generatedAt: new Date().toISOString(),
    tier: 'live',
    models: [catalog.models[0]],
    quirks: [],
  });
  expect(result.skippedUnknownPlatform).toBe(0);
}

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('catalog allowlists for platforms that serve embeddings/images (#2676)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    getDb().close();
  });

  it('imports OVH and Mistral embedding rows and the Agnes image row', () => {
    const db = getDb();
    const counts = applyCatalog(db, catalog);
    expect(counts.skippedUnknownPlatform).toBe(0);

    const embeddings = db.prepare('SELECT platform, model_id FROM embedding_models ORDER BY platform').all() as Array<{ platform: string; model_id: string }>;
    expect(embeddings).toEqual(expect.arrayContaining([
      { platform: 'ovh', model_id: 'bge-m3' },
      { platform: 'mistral', model_id: 'mistral-embed' },
    ]));

    const media = db.prepare("SELECT platform, model_id, modality FROM media_models WHERE platform = 'agnes'").all() as Array<{ platform: string; model_id: string; modality: string }>;
    expect(media).toEqual([{ platform: 'agnes', model_id: 'agnes-image-2.0-flash', modality: 'image' }]);
    expect(EMBEDDING_PLATFORMS.has('ovh')).toBe(true);
    expect(EMBEDDING_PLATFORMS.has('mistral')).toBe(true);
    expect(MEDIA_PLATFORMS.has('agnes')).toBe(true);
  });

  it('routes OVH embeddings through the OpenAI-compatible endpoint in input order', async () => {
    seedEmbedding('ovh', 'bge-m3', 1024);
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(json({
      model: 'bge-m3',
      data: [{ index: 1, embedding: Array(1024).fill(0.2) }, { index: 0, embedding: Array(1024).fill(0.1) }],
      usage: { prompt_tokens: 7, total_tokens: 7 },
    }));

    const result = await runEmbeddings('ovh-test', ['first', 'second']);

    expect(fetch.mock.calls[0][0]).toBe('https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/embeddings');
    expect(new Headers(fetch.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer ovh-test-key');
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({ model: 'bge-m3', input: ['first', 'second'] });
    expect(result).toMatchObject({ platform: 'ovh', modelId: 'bge-m3', dimensions: 1024, inputTokens: 7 });
    expect(result.vectors[0][0]).toBe(0.1);
    expect(result.vectors[1][0]).toBe(0.2);
  });

  it('routes Mistral embeddings through /v1/embed with the inputs array', async () => {
    seedEmbedding('mistral', 'mistral-embed', 1024);
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(json({
      object: 'list',
      data: [
        { index: 1, embedding: Array(1024).fill(0.3) },
        { index: 0, embedding: Array(1024).fill(0.4) },
      ],
      model: 'mistral-embed',
      usage: { prompt_tokens: 11, total_tokens: 11 },
    }));

    const result = await runEmbeddings('mistral-test', ['first', 'second']);

    expect(fetch.mock.calls[0][0]).toBe('https://api.mistral.ai/v1/embed');
    expect(new Headers(fetch.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer mistral-test-key');
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({ model: 'mistral-embed', inputs: ['first', 'second'] });
    expect(result).toMatchObject({ platform: 'mistral', modelId: 'mistral-embed', dimensions: 1024, inputTokens: 11 });
    expect(result.vectors[0][0]).toBe(0.4);
    expect(result.vectors[1][0]).toBe(0.3);
  });

  it('rejects a Mistral response that omits vectors for some inputs', async () => {
    seedEmbedding('mistral', 'mistral-embed', 1024);
    vi.spyOn(global, 'fetch').mockResolvedValue(json({
      data: [{ index: 0, embedding: Array(1024).fill(0.1) }],
      usage: { prompt_tokens: 1 },
    }));
    await expect(runEmbeddings('mistral-test', ['first', 'second'])).rejects.toMatchObject({ status: 502 });
  });

  it('rejects a Mistral response with duplicate indices', async () => {
    seedEmbedding('mistral', 'mistral-embed', 1024);
    vi.spyOn(global, 'fetch').mockResolvedValue(json({
      data: [
        { index: 0, embedding: Array(1024).fill(0.1) },
        { index: 0, embedding: Array(1024).fill(0.2) },
      ],
      usage: { prompt_tokens: 2 },
    }));
    await expect(runEmbeddings('mistral-test', ['first', 'second'])).rejects.toMatchObject({ status: 502 });
  });

  it('rejects a Mistral response whose vectors disagree on dimension', async () => {
    seedEmbedding('mistral', 'mistral-embed', 1024);
    vi.spyOn(global, 'fetch').mockResolvedValue(json({
      data: [
        { index: 0, embedding: Array(1024).fill(0.1) },
        { index: 1, embedding: Array(512).fill(0.2) },
      ],
      usage: { prompt_tokens: 2 },
    }));
    await expect(runEmbeddings('mistral-test', ['first', 'second'])).rejects.toMatchObject({ status: 502 });
  });

  it('generates an Agnes image from base64 and validates the bytes', async () => {
    seedAgnesImage();
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(json({
      data: [{ b64_json: PNG }],
    }));

    const images = await runImageGeneration('agnes-image-2.0-flash', { prompt: 'a blue glass cube' });

    expect(fetch.mock.calls[0][0]).toBe('https://apihub.agnes-ai.com/v1/images/generations');
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({
      model: 'agnes-image-2.0-flash',
      prompt: 'a blue glass cube',
      return_base64: true,
    });
    expect(images.images).toHaveLength(1);
    expect(images.images[0].b64_json).toBe(PNG);
  });

  it('rejects an Agnes response that is not an image', async () => {
    seedAgnesImage();
    vi.spyOn(global, 'fetch').mockResolvedValue(json({ data: [{ b64_json: 'not-an-image' }] }));
    await expect(runImageGeneration('agnes-image-2.0-flash', { prompt: 'x' })).rejects.toMatchObject({ status: 502 });
  });
});