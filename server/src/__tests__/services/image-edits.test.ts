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
  it('passes source_image into the AI Horde job params', async () => {
    getDb().prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled) VALUES ('aihorde','stable_diffusion','sd','image',1,1)").run();
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({ id: '' }));
    await expect(runImageGeneration('stable_diffusion', { prompt: 'repaint', image: [image] })).rejects.toThrow('Invalid image job');
    const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
    expect(body.params.source_image).toBe(image);
    expect(body.params.source_processing).toBe('img2img');
  });
  it('rejects multiple source images for AI Horde without calling upstream', async () => {
    getDb().prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled) VALUES ('aihorde','stable_diffusion','sd','image',1,1)").run();
    const fetch = vi.spyOn(global, 'fetch');
    await expect(runImageGeneration('stable_diffusion', { prompt: 'repaint', image: [image, image] })).rejects.toMatchObject({ status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([['not b64 !!'], ['data:image/png;base64,bad data!!'], [Buffer.from('{}').toString('base64')]])('rejects undecodable image input %s with a 400', async bad => {
    seedCloudflare(); addKey('cloudflare', 'acct123:tok456');
    const fetch = mockCloudflare();
    await expect(runImageGeneration('auto', { prompt: 'edit', image: [bad] })).rejects.toMatchObject({ status: 400 });
    expect(fetch.mock.calls.filter(([u]) => String(u).includes('ai/run'))).toHaveLength(0);
  });
});
