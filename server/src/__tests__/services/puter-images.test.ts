import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import * as guard from '../../lib/url-guard.js';
import { runImageGeneration } from '../../services/media.js';

const schnell = 'flux.1-schnell', klein = 'flux-2-klein-4b';
const prompt = 'Blue circle';
let image: Buffer;

describe('Puter image routing', () => {
  beforeEach(async () => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    const db = getDb(), e = encrypt('puter-test-secret');
    db.prepare("INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES ('puter','test',?,?,?,'healthy',1)")
      .run(e.encrypted, e.iv, e.authTag);
    for (const id of [schnell, klein, 'p-image', 'unverified']) {
      db.prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled) VALUES ('puter',?,?,'image',1,1)").run(id, id);
    }
    const sharp = (await import('sharp')).default;
    image = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } }).jpeg().toBuffer();
  });
  afterEach(() => { vi.restoreAllMocks(); getDb().close(); });

  it('pins Schnell to Workers AI and decodes inline images', async () => {
    const b64 = image.toString('base64');
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({ result: 'data:image/jpeg;base64,' + b64 }));
    expect(await runImageGeneration(schnell, { prompt })).toMatchObject({ platform: 'puter', images: [{ b64_json: b64 }] });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://api.puter.com/drivers/call');
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer puter-test-secret');
    expect(JSON.parse(String(init?.body))).toEqual({
      interface: 'puter-image-generation', driver: 'ai-image', method: 'generate', test_mode: false,
      args: { model: '@cf/black-forest-labs/flux-1-schnell', provider: 'cloudflare-image-generation', steps: 4, prompt },
    });
  });

  it.each([
    [klein, { model: 'black-forest-labs/flux-2-klein-4b', output_megapixels: '0.25' }],
    ['p-image', { model: 'prunaai/p-image' }],
  ] as const)('retrieves %s output without authorization or redirects', async (id, args) => {
    const url = 'https://replicate.delivery/output.jpg';
    vi.spyOn(guard, 'assessProviderUrl').mockResolvedValue({ allowed: true });
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ result: url }))
      .mockResolvedValueOnce(new Response(new Uint8Array(image)));
    expect(await runImageGeneration(id, { prompt })).toMatchObject({ images: [{ b64_json: image.toString('base64') }] });
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).args).toEqual({
      ...args, provider: 'replicate-image-generation', prompt, num_outputs: 1,
    });
    const [asset, init] = fetch.mock.calls[1];
    expect(asset).toBe(url);
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).has('authorization')).toBe(false);
  });

  it.each(['https://replicate.delivery.invalid/x', 'http://replicate.delivery/x',
    'https://user@replicate.delivery/x', 'https://replicate.delivery:9999/x', 'https://127.0.0.1/x'])('rejects %s', async result => {
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({ result }));
    await expect(runImageGeneration(klein, { prompt })).rejects.toMatchObject({ status: 502 });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('rejects malformed or substituted images', async () => {
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ result: '/9j/AAAA' }))
      .mockResolvedValueOnce(Response.json({ result: image.toString('base64'), fallbackModel: 'other' }));
    for (let i = 0; i < 2; i++) await expect(runImageGeneration(schnell, { prompt })).rejects.toMatchObject({ status: 502 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('rejects unknown models, batches and incompatible sizes before generation', async () => {
    const fetch = vi.spyOn(global, 'fetch');
    await expect(runImageGeneration('unverified', { prompt })).rejects.toMatchObject({ status: 400 });
    await expect(runImageGeneration(schnell, { prompt, n: 2 })).rejects.toMatchObject({ status: 400 });
    await expect(runImageGeneration(klein, { prompt, size: '1024x1024' })).rejects.toMatchObject({ status: 400 });
    await expect(runImageGeneration('p-image', { prompt, size: '512x512' })).rejects.toMatchObject({ status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });
});
