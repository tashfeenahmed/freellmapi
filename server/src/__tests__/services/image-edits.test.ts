import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { runImageGeneration } from '../../services/media.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';
import { resetCloudflareNeuronMeter } from '../../services/cloudflare-neurons.js';

const CF_MODEL = '@cf/black-forest-labs/flux-2-dev';
const CF_URL = `https://api.cloudflare.com/client/v4/accounts/acct123/ai/run/${CF_MODEL}`;

let image: string;
function seedCloudflare() {
  getDb().prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled,meta_json) VALUES ('cloudflare',?,?,'image',1,1,'{\"requestStyle\":\"multipart\"}')").run(CF_MODEL, CF_MODEL);
}
function seedTxt2Img(platform = 'electronhub', model = 'flux-2-flex') {
  getDb().prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled) VALUES (?,?,?,'image',1,1)").run(platform, model, model);
}
function addKey(platform: string, secret: string) {
  const e = encrypt(secret);
  getDb().prepare("INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES (?,'test',?,?,?,'healthy',1)").run(platform, e.encrypted, e.iv, e.authTag);
}
function mockCloudflare(extra?: (url: string) => Response | undefined) {
  return vi.spyOn(global, 'fetch').mockImplementation(async url => {
    const u = String(url);
    if (u.includes('graphql')) return Response.json({ data: { viewer: { accounts: [] } } });
    const e = extra?.(u);
    if (e) return e;
    return Response.json({ result: { image } });
  });
}
beforeEach(async () => {
  const sharp = (await import('sharp')).default;
  image = (await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).jpeg().toBuffer()).toString('base64');
  process.env.ENCRYPTION_KEY = '0'.repeat(64); initDb(':memory:'); clearAllCooldowns(Number.MAX_SAFE_INTEGER); resetCloudflareNeuronMeter();
});
afterEach(() => { vi.restoreAllMocks(); getDb().close(); });

describe('image editing (source image inputs)', () => {
  it('sends source images to Cloudflare multipart rows as input_image_N', async () => {
    seedCloudflare(); addKey('cloudflare', 'acct123:tok456');
    const fetch = mockCloudflare();
    expect(await runImageGeneration('auto', { prompt: 'restyle this', image: [image, image] })).toMatchObject({ platform: 'cloudflare', modelId: CF_MODEL, images: [{ b64_json: image }] });
    const run = fetch.mock.calls.find(([u]) => String(u).includes('ai/run'));
    expect(String(run?.[0])).toBe(CF_URL);
    const form = run?.[1]?.body as FormData;
    expect(form.get('prompt')).toBe('restyle this');
    const in0 = form.get('input_image_0') as Blob, in1 = form.get('input_image_1') as Blob;
    expect(in0).toBeInstanceOf(Blob); expect(in1).toBeInstanceOf(Blob);
    expect(Buffer.from(await in0.arrayBuffer()).toString('base64')).toBe(image);
    expect(in0.type).toBe('image/jpeg');
    expect(form.get('input_image_2')).toBeNull();
  });
  it('accepts a data URL and a fetched https URL as source images', async () => {
    seedCloudflare(); addKey('cloudflare', 'acct123:tok456');
    const bytes = Buffer.from(image, 'base64');
    const fetch = mockCloudflare(u => u === 'https://93.184.216.34/pic.jpg'
      ? new Response(bytes, { headers: { 'Content-Type': 'image/jpeg' } }) : undefined);
    await runImageGeneration('auto', { prompt: 'edit', image: [`data:image/jpeg;base64,${image}`, 'https://93.184.216.34/pic.jpg'] });
    const dl = fetch.mock.calls.find(([u]) => String(u) === 'https://93.184.216.34/pic.jpg');
    expect(dl).toBeTruthy();
    const form = fetch.mock.calls.find(([u]) => String(u).includes('ai/run'))?.[1]?.body as FormData;
    expect((form.get('input_image_0') as Blob).type).toBe('image/jpeg');
    expect(Buffer.from(await (form.get('input_image_1') as Blob).arrayBuffer())).toEqual(bytes);
  });
  it('a pinned txt2img-only model rejects edits without calling upstream', async () => {
    seedTxt2Img(); addKey('electronhub', 'eh-key');
    const fetch = vi.spyOn(global, 'fetch');
    await expect(runImageGeneration('flux-2-flex', { prompt: 'edit', image: [image] })).rejects.toMatchObject({ status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });
  it('auto skips txt2img-only rows entirely when an image is attached', async () => {
    seedTxt2Img(); addKey('electronhub', 'eh-key');
    seedCloudflare(); addKey('cloudflare', 'acct123:tok456');
    const fetch = mockCloudflare();
    await runImageGeneration('auto', { prompt: 'edit', image: [image] });
    expect(fetch.mock.calls.filter(([u]) => !String(u).includes('graphql')).map(([u]) => String(u))).toEqual([CF_URL]);
  });
  it('passes source_image as a top-level AI Horde job field', async () => {
    getDb().prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled) VALUES ('aihorde','stable_diffusion','sd','image',1,1)").run();
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({ id: '' }));
    await expect(runImageGeneration('stable_diffusion', { prompt: 'repaint', image: [image] })).rejects.toThrow('Invalid image job');
    const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
    // GenerationInputStable carries these at the job root, not inside params.
    // The contract names a base64 webp, so caller bytes are transcoded.
    const raw = Buffer.from(body.source_image, 'base64');
    expect(raw.toString('ascii', 0, 4)).toBe('RIFF');
    expect(raw.toString('ascii', 8, 12)).toBe('WEBP');
    expect(body.source_processing).toBe('img2img');
    expect('source_image' in body.params).toBe(false);
  });
  it('rejects multiple source images for AI Horde without calling upstream', async () => {
    getDb().prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled) VALUES ('aihorde','stable_diffusion','sd','image',1,1)").run();
    const fetch = vi.spyOn(global, 'fetch');
    await expect(runImageGeneration('stable_diffusion', { prompt: 'repaint', image: [image, image] })).rejects.toMatchObject({ status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });
  it('maps an AI Horde source image that sharp cannot decode to a 400 without calling upstream', async () => {
    getDb().prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled) VALUES ('aihorde','stable_diffusion','sd','image',1,1)").run();
    const fetch = vi.spyOn(global, 'fetch');
    const corrupt = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('not really a jpeg')]).toString('base64');
    await expect(runImageGeneration('stable_diffusion', { prompt: 'repaint', image: [corrupt] })).rejects.toMatchObject({ status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([['not b64 !!'], ['data:image/png;base64,bad data!!'], [Buffer.from('{}').toString('base64')], ['http://93.184.216.34/pic.jpg']])('rejects undecodable image input %s with a 400', async bad => {
    seedCloudflare(); addKey('cloudflare', 'acct123:tok456');
    const fetch = mockCloudflare();
    await expect(runImageGeneration('auto', { prompt: 'edit', image: [bad] })).rejects.toMatchObject({ status: 400 });
    expect(fetch.mock.calls.filter(([u]) => String(u).includes('ai/run'))).toHaveLength(0);
  });
  it('maps a failed or private image URL to a 400, once for the whole chain', async () => {
    seedCloudflare(); addKey('cloudflare', 'acct123:tok456');
    const fetch = mockCloudflare(u =>
      u === 'https://93.184.216.34/missing.jpg' ? new Response('gone', { status: 404 }) : undefined);
    await expect(runImageGeneration('auto', { prompt: 'edit', image: ['https://93.184.216.34/missing.jpg'] })).rejects.toMatchObject({ status: 400 });
    expect(fetch.mock.calls.filter(([u]) => String(u).includes('ai/run'))).toHaveLength(0);
    await expect(runImageGeneration('auto', { prompt: 'edit', image: ['https://169.254.169.254/latest/x'] })).rejects.toMatchObject({ status: 400 });
  });
  it('rejects a URL body whose bytes are not an image despite the content-type label', async () => {
    seedCloudflare(); addKey('cloudflare', 'acct123:tok456');
    mockCloudflare(u => u === 'https://93.184.216.34/page'
      ? new Response('<html></html>', { headers: { 'Content-Type': 'image/png' } }) : undefined);
    await expect(runImageGeneration('auto', { prompt: 'edit', image: ['https://93.184.216.34/page'] })).rejects.toMatchObject({ status: 400 });
  });
});

describe('Google Gemini image generation and editing', () => {
  const model = 'gemini-2.5-flash-image';
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    Buffer.from('synthetic-png-payload'),
  ]);
  const pngBase64 = png.toString('base64');
  const googleResponse = (data = pngBase64) => Response.json({
    candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data } }] } }],
  });
  function seedGoogle() {
    getDb().prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled) VALUES ('google',?,?,'image',1,1)")
      .run(model, model);
    addKey('google', 'google-test-key');
  }

  it('routes text-to-image through generateContent with Google API-key auth', async () => {
    seedGoogle();
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(googleResponse());
    const result = await runImageGeneration(model, { prompt: 'a blue glass sphere', size: '1024x1024' });
    expect(result).toMatchObject({ platform: 'google', modelId: model, images: [{ b64_json: pngBase64 }] });
    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`);
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('x-goog-api-key')).toBe('google-test-key');
    expect(JSON.parse(String(init?.body))).toEqual({
      contents: [{ parts: [{ text: 'a blue glass sphere' }] }],
      generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '1:1' } },
    });
  });

  it('passes validated source images as inlineData for image editing', async () => {
    seedGoogle();
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(googleResponse());
    const result = await runImageGeneration(model, { prompt: 'turn the object red', image: [pngBase64] });
    expect(result.platform).toBe('google');
    const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
    expect(body.contents[0].parts).toEqual([
      { inlineData: { mimeType: 'image/png', data: pngBase64 } },
      { text: 'turn the object red' },
    ]);
    expect(body.generationConfig.responseModalities).toEqual(['IMAGE']);
  });

  it('maps requested dimensions to a supported Gemini aspect ratio', async () => {
    seedGoogle();
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(googleResponse());
    await runImageGeneration(model, { prompt: 'portrait', size: '768x1024' });
    const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
    expect(body.generationConfig.imageConfig.aspectRatio).toBe('3:4');
  });

  it('rejects multiple images before calling Gemini', async () => {
    seedGoogle();
    const fetch = vi.spyOn(global, 'fetch');
    await expect(runImageGeneration(model, { prompt: 'test', n: 2 })).rejects.toMatchObject({ status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a malformed or missing inline image response', async () => {
    seedGoogle();
    vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({ candidates: [{ content: { parts: [{ text: 'no image' }] } }] }));
    await expect(runImageGeneration(model, { prompt: 'test' })).rejects.toMatchObject({ status: 502 });
  });

  it('rejects inline data whose bytes are not a supported image', async () => {
    seedGoogle();
    vi.spyOn(global, 'fetch').mockResolvedValue(googleResponse(Buffer.from('not image').toString('base64')));
    await expect(runImageGeneration(model, { prompt: 'test' })).rejects.toMatchObject({ status: 502 });
  });

  it('preserves Google quota/rate-limit errors as 429', async () => {
    seedGoogle();
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      error: { message: 'quota exhausted', status: 'RESOURCE_EXHAUSTED' },
    }), { status: 429, headers: { 'Retry-After': '30', 'Content-Type': 'application/json' } }));
    await expect(runImageGeneration(model, { prompt: 'test' })).rejects.toMatchObject({ status: 429, retryAfterMs: 30_000 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
