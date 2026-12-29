import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { keylessPlatformsInCatalog } from '../../services/keyless-defaults.js';
import { runImageGeneration } from '../../services/media.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';

const id = 'stackbilt/standard/vendor/example';
const job = { state: 'completed', model_id: '@cf/vendor/example', asset_url: '/assets/example' };
const run = () => runImageGeneration(id, { prompt: 'A green leaf', size: '1024x1024' });
function activate(key = 'no-key') {
  const e = encrypt(key);
  getDb().prepare("INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES ('stackbilt','test',?,?,?,'healthy',1)")
    .run(e.encrypted, e.iv, e.authTag);
}

beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  clearAllCooldowns(Number.MAX_SAFE_INTEGER);
  getDb().prepare('UPDATE media_models SET enabled=0').run();
  getDb().prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled) VALUES ('stackbilt',?,'Example','image',1,1)").run(id);
});
afterEach(() => { vi.restoreAllMocks(); getDb().close(); });

it('requires separate activation and exact model selection even with a Cloudflare ID', async () => {
  const fetch = vi.spyOn(global, 'fetch');
  expect(keylessPlatformsInCatalog({models:[{platform:'stackbilt',enabled:true}]})).not.toContain('stackbilt');
  await expect(run()).rejects.toThrow();
  activate();
  for (const model of ['auto', undefined, job.model_id])
    await expect(runImageGeneration(model, {prompt:'leaf'})).rejects.toThrow();
  await expect(runImageGeneration(id, {prompt:'leaf', n:2})).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});
it('does not transmit a real key or use paid account credit', async () => {
  const fetch = vi.spyOn(global, 'fetch');
  activate('not-anonymous');
  await expect(run()).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});
it.each([{state:'queued'}, {model_id:'other'}, {asset_url:'https://imgforge.stackbilt.dev.example.org/private'}])('rejects invalid job %o', async override => {
  activate();
  const fetch = vi.spyOn(global,'fetch').mockResolvedValueOnce(Response.json({...job,...override}));
  await expect(run()).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('downloads only same-origin images without credentials and normalizes a mismatched size', async () => {
  activate();
  const sharp = (await import('sharp')).default;
  const jpeg = await sharp({create:{width:640,height:480,channels:3,background:'green'}}).jpeg().toBuffer();
  const fetch = vi.spyOn(global,'fetch')
    .mockResolvedValueOnce(Response.json(job))
    .mockResolvedValueOnce(new Response(new Uint8Array(jpeg), {headers:{'Content-Type':'image/png'}}));
  const result = await run();
  expect(fetch.mock.calls.map(c=>c[0])).toEqual(['https://imgforge.stackbilt.dev/v2/generate','https://imgforge.stackbilt.dev/assets/example']);
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({sync:true, quality_tier:'standard', cf_model:job.model_id});
  for (const [,init] of fetch.mock.calls) {
    expect(new Headers(init?.headers).has('Authorization')).toBe(false);
    expect(init?.redirect).toBe('error');
  }
  expect(await sharp(Buffer.from(result.images[0].b64_json!, 'base64')).metadata()).toMatchObject({width:1024,height:1024});
});
