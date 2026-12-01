import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { proxyFetch } from '../../lib/proxy.js';
import { apifyImage } from '../../services/media-apify.js';
import { applyCatalog } from '../../services/catalog-sync.js';
import { listMediaModels, runImageGeneration, runVideoGeneration } from '../../services/media.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';

vi.mock('../../lib/proxy.js', async (original) => ({
  ...await original<typeof import('../../lib/proxy.js')>(), proxyFetch: vi.fn(),
}));
const transport = vi.mocked(proxyFetch);
const origin = 'https://api.apify.com', flux = 'black-forest-labs/flux-schnell';
const prompt = 'A blue paper boat on a pond, watercolor illustration.';
const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(40, 7)]);
const recordPath = '/v2/key-value-stores/IzmGBrCtdrxPCK5I2/records/image-1';
// The result row exactly as the Actor returned it in the validation run of 1 Dec 2026.
const fixture = { model: flux, replicateModel: flux, prompt, mode: 'text-to-image', aspectRatio: 'auto', index: 1,
  imageUrl: origin + recordPath, contentType: 'image/png', chargedEvent: 'image-lite', chargedUnits: 1, executionTime: 5.83, freePlan: true,
  notice: 'Free Apify plan: 1 generation per month on this Actor, with FLUX.1 Schnell only, billed at the normal price. Upgrade at https://apify.com/pricing to use every model and option without this limit.',
  success: true };

type Settings = { plan?: string; paying?: boolean; cap?: number; usage?: number; output?: Record<string, unknown>; row?: Record<string, unknown>; media?: () => Response };
function setup(settings: Settings = {}) {
  transport.mockImplementation(async (url, init) => {
    const u = new URL(String(url)); expect(u.origin).toBe(origin);
    expect(init?.redirect).toBe('error'); expect(new Headers(init?.headers).get('authorization')).toBe('Bearer unit-test');
    if (u.pathname === '/v2/users/me') return Response.json({ data: { plan: { id: settings.plan ?? 'FREE' }, isPaying: settings.paying ?? false } });
    if (u.pathname === '/v2/users/me/limits') return Response.json({ data: { limits: { maxMonthlyUsageUsd: settings.cap ?? 5 }, current: { monthlyUsageUsd: settings.usage ?? 0 } } });
    if (u.pathname.endsWith('/runs')) {
      expect(u.pathname).toBe('/v2/acts/pnda~flux-image-generator/runs');
      expect(Object.fromEntries(u.searchParams)).toEqual({ timeout: '300', maxTotalChargeUsd: '0.025', permissionLevel: 'LIMITED_PERMISSIONS' });
      expect(JSON.parse(String(init?.body))).toEqual({ model: flux, prompt, numOutputs: 1, optimizePrompt: false, qualityScore: false });
      return Response.json({ data: { id: 'run1', status: 'SUCCEEDED', defaultDatasetId: 'dataset1', defaultKeyValueStoreId: 'IzmGBrCtdrxPCK5I2' } });
    }
    if (u.pathname === '/v2/datasets/dataset1/items') return Response.json([{ ...(settings.row ?? fixture), ...settings.output }]);
    expect(u.pathname).toBe(recordPath); expect(u.search).toBe('');
    return settings.media?.() ?? new Response(new Uint8Array(png));
  });
}
const posts = () => transport.mock.calls.filter(c => c[1]?.method === 'POST');

describe('Apify free image', () => {
  beforeEach(() => { transport.mockReset(); });

  it('submits one pinned, capped FLUX Schnell job and returns the PNG inline', async () => {
    setup();
    expect(await apifyImage(flux, 'unit-test', { prompt })).toEqual([{ b64_json: png.toString('base64') }]);
    expect(posts()).toHaveLength(1); expect(transport).toHaveBeenCalledTimes(5);
  });

  it('accepts an explicit single image', async () => {
    setup();
    await expect(apifyImage(flux, 'unit-test', { prompt, n: 1 })).resolves.toHaveLength(1);
  });

  it.each([{ plan: 'PERSONAL' }, { paying: true }, { cap: 50 }, { usage: 4.98 }])('rejects an ineligible account before submitting (%j)', async settings => {
    setup(settings);
    await expect(apifyImage(flux, 'unit-test', { prompt })).rejects.toMatchObject({ status: 429 });
    expect(posts()).toHaveLength(0);
  });

  it('accepts the 1024x1024 size that OpenAI clients send by default', async () => {
    setup();
    await expect(apifyImage(flux, 'unit-test', { prompt, n: 1, size: '1024x1024' })).resolves.toHaveLength(1);
  });

  it('maps the free-plan allowance row to 429', async () => {
    setup({ row: { status: 'free-plan-limit', freePlan: true, success: false, model: flux } });
    await expect(apifyImage(flux, 'unit-test', { prompt })).rejects.toMatchObject({ status: 429 });
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it.each([
    { model: 'black-forest-labs/flux-dev' }, { model: undefined }, { freePlan: false }, { success: false }, { imageUrl: undefined },
    { imageUrl: 'https://example.com/image.png' }, { imageUrl: origin + '/v2/key-value-stores/otherStore1/records/image-1' },
    { imageUrl: 'https://user:pass@api.apify.com' + recordPath },
  ])('rejects a substituted result or a foreign location without downloading (%j)', async output => {
    setup({ output });
    await expect(apifyImage(flux, 'unit-test', { prompt })).rejects.toMatchObject({ status: 502 });
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it('rejects bytes that are not a PNG', async () => {
    const jpeg = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 255, 217]);
    setup({ media: () => new Response(new Uint8Array(jpeg)) });
    await expect(apifyImage(flux, 'unit-test', { prompt })).rejects.toThrow('Invalid Apify PNG');
  });

  it.each([
    () => new Response(new Uint8Array(png), { headers: { 'content-length': String(17 * 1024 * 1024) } }),
    () => { let count = 17; return new Response(new ReadableStream({ pull(c) { if (count-- > 0) c.enqueue(new Uint8Array(1024 * 1024)); else c.close(); } })); },
  ])('stops reading an oversized image', async media => {
    setup({ media });
    await expect(apifyImage(flux, 'unit-test', { prompt })).rejects.toThrow(/oversized/i);
  });

  it.each([{ n: 2 }, { size: '1024x1792' }, { size: '512x512' }])('rejects options the free configuration cannot honor without network calls (%j)', async p => {
    await expect(apifyImage(flux, 'unit-test', { prompt, ...p })).rejects.toMatchObject({ status: 400 });
    expect(transport).not.toHaveBeenCalled();
  });

  it('rejects other models, video routes and a missing token without network calls', async () => {
    await expect(apifyImage('black-forest-labs/flux-dev', 'unit-test', { prompt })).rejects.toMatchObject({ status: 400 });
    await expect(apifyImage('LTX-2.5', 'unit-test', { prompt })).rejects.toMatchObject({ status: 400 });
    await expect(apifyImage(flux, null, { prompt })).rejects.toMatchObject({ status: 401 });
    expect(transport).not.toHaveBeenCalled();
  });
});

describe('Apify media through the catalog', () => {
  const model = (modelId: string, modality?: 'image') => ({ platform: 'apify', modelId, displayName: modelId, ...(modality ? { modality } : {}),
    enabled: true, intelligenceRank: 90, speedRank: 5, sizeLabel: '', limits: { rpm: null, rpd: null, tpm: null, tpd: null },
    monthlyTokenBudget: 'Shared Apify Free credit', contextWindow: null, supportsTools: false, supportsVision: false });
  const video = (modelId: string) => ({ platform: 'apify', modelId, displayName: modelId, priority: 90, enabled: true, quotaLabel: 'Shared Apify Free credit' });
  const catalog = { version: '2099.01.01', generatedAt: '2099-01-01T00:00:00Z', tier: 'live' as const, quirks: [],
    models: [model(flux, 'image')], videoModels: ['bytedance/seedance-1-pro-fast', 'wan-video/wan-2.2-fast', 'LTX-2.5'].map(video) };

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64); initDb(':memory:'); clearAllCooldowns(Number.MAX_SAFE_INTEGER); transport.mockReset();
    const key = encrypt('unit-test');
    getDb().prepare("INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES ('apify','test',?,?,?,'healthy',1)").run(key.encrypted, key.iv, key.authTag);
  });
  afterEach(() => { getDb().close(); });

  it('imports the four rows into their modalities and routes them to the Apify adapter', async () => {
    expect(applyCatalog(getDb(), catalog)).toMatchObject({ inserted: 4, skippedUnknownPlatform: 0 });
    expect(applyCatalog(getDb(), catalog)).toMatchObject({ inserted: 0, skippedUnknownPlatform: 0 });
    expect(listMediaModels('image').map(r => [r.platform, r.model_id])).toEqual([['apify', flux]]);
    expect(listMediaModels('video').map(r => r.model_id).sort()).toEqual(['LTX-2.5', 'bytedance/seedance-1-pro-fast', 'wan-video/wan-2.2-fast']);
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM models WHERE platform = 'apify'").get()).toEqual({ n: 0 });

    setup();
    expect(await runImageGeneration(flux, { prompt })).toEqual({ platform: 'apify', modelId: flux, images: [{ b64_json: png.toString('base64') }] });
    expect(posts()).toHaveLength(1);

    // A video id reaches the video adapter (no account: the token is rejected before any submission).
    transport.mockReset(); transport.mockResolvedValue(new Response('no', { status: 401 }));
    await expect(runVideoGeneration('LTX-2.5', { prompt })).rejects.toThrow();
    expect(new URL(String(transport.mock.calls[0][0])).origin).toBe(origin);
    expect(posts()).toHaveLength(0);
  });

  it('cools the key down after the monthly allowance answer instead of submitting again', async () => {
    applyCatalog(getDb(), catalog);
    setup({ row: { status: 'free-plan-limit', freePlan: true, success: false, model: flux } });
    await expect(runImageGeneration(flux, { prompt })).rejects.toMatchObject({ status: 429 });
    expect(posts()).toHaveLength(1);
    await expect(runImageGeneration(flux, { prompt })).rejects.toThrow();
    expect(posts()).toHaveLength(1);
  });
});
