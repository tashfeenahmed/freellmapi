import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { runImageGeneration, runVideoGeneration } from '../../services/media.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';

const image = 'clod/flux-1-schnell', video = 'clod/ltx-2p5';
const prefix = 'https://api.clod.io/v1';
const empty = { balance: '0.00', spent_today: 0, auto_reload: { enabled: false } };
const prompt = 'A blue ceramic mug on a white table.';
const auth = 'unit-test-key';
const job = { id: 'video_a-1', model: video, status: 'completed', download_url: 'https://untrusted.invalid/private' };
const generate = () => runImageGeneration(image, { prompt });
const clip = () => runVideoGeneration(video, { prompt });

beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  clearAllCooldowns(Number.MAX_SAFE_INTEGER);
  const e = encrypt(auth);
  getDb().prepare("INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES ('clod','test',?,?,?,'healthy',1)")
    .run(e.encrypted, e.iv, e.authTag);
  for (const [model, kind] of [[image, 'image'], [video, 'video']]) {
    getDb().prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled) VALUES ('clod',?,?,?,1,1)")
      .run(model, model, kind);
  }
});
afterEach(() => { vi.restoreAllMocks(); getDb().close(); });

describe('CLōD free media', () => {
  it.each([
    { balance: 0.0001 }, { balance: null }, { balance: '' }, { balance: false }, { balance: '0x0' },
    { spent_today: '0.01' }, { spent_today: null }, { auto_reload: {} }, { auto_reload: { enabled: true } },
    { auto_reload: { enabled: 'false' } }, { error: 'unverified' },
  ])('never submits with an unsafe account: %j', async patch => {
    const fetch = vi.spyOn(global, 'fetch').mockImplementation(async () => Response.json({ ...empty, ...patch }));
    for (const call of [generate, clip]) await expect(call()).rejects.toMatchObject({ status: 502 });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([prefix + '/billing/summary', prefix + '/billing/summary']);
  });

  it('rejects larger, multiple and unsupported generations before any upstream call', async () => {
    const fetch = vi.spyOn(global, 'fetch');
    for (const options of [{ n: 2 }, { size: '1536x1536' }]) {
      await expect(runImageGeneration(image, { prompt, ...options })).rejects.toMatchObject({ status: 400 });
    }
    for (const options of [{ duration: 5 }, { audio: true }, { seed: 1 }, { image: 'https://invalid.test' }]) {
      await expect(runVideoGeneration(video, { prompt, ...options })).rejects.toMatchObject({ status: 400 });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('only accepts a decoded, zero-cost image, with fresh billing checks on both sides', async () => {
    const sharp = (await import('sharp')).default;
    const b64_json = (await sharp({ create: { width: 1024, height: 1024, channels: 3, background: 'blue' } })
      .jpeg().toBuffer()).toString('base64');
    const fetch = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(Response.json(empty))
      .mockResolvedValueOnce(Response.json({ data: [{ b64_json }] }, { headers: { 'x-clod-cost-usd': '0.00000000' } }))
      .mockResolvedValueOnce(Response.json(empty));
    await expect(generate()).resolves.toMatchObject({ images: [{ b64_json }] });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      prefix + '/billing/summary', prefix + '/images/generations', prefix + '/billing/summary',
    ]);
    const post = fetch.mock.calls[1][1]!;
    expect(JSON.parse(String(post.body))).toEqual({ model: image, prompt, size: '1024x1024', n: 1, response_format: 'b64_json' });
    expect(new Headers(post.headers).get('idempotency-key')).toBeTruthy();
  });

  it.each([undefined, 'not-a-number', '0.01'])('rejects missing or unexpected image cost %s', async cost => {
    const fetch = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(Response.json(empty))
      .mockResolvedValueOnce(Response.json({ data: [{ b64_json: 'test' }] }, {
        headers: cost ? { 'x-clod-cost-usd': cost } : {},
      }));
    await expect(generate()).rejects.toMatchObject({ status: 502 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps secrets off download links and uses only the authenticated content path', async () => {
    const bytes = Buffer.alloc(60);
    bytes.write('ftyp', 4);
    const fetch = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(Response.json(empty))
      .mockResolvedValueOnce(Response.json({ ...job, status: 'queued' }))
      .mockResolvedValueOnce(Response.json(job))
      .mockResolvedValueOnce(Response.json(empty))
      .mockResolvedValueOnce(new Response(bytes));
    await expect(clip()).resolves.toMatchObject({ video: bytes, contentType: 'video/mp4' });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      prefix + '/billing/summary', prefix + '/videos', prefix + '/videos/' + job.id,
      prefix + '/billing/summary', prefix + '/videos/' + job.id + '/content',
    ]);
    for (const [, opt] of fetch.mock.calls) {
      expect(opt?.redirect).toBe('error');
      expect(new Headers(opt?.headers).get('authorization')).toBe('Bearer ' + auth);
    }
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({
      model: video, prompt, seconds: 3, size: '1280x704', generate_audio: false,
    });
  }, 10000);

  it.each([{ model: 'some-other-id' }, { model: undefined }, { id: '../other' }, { status: 'failed' }, { usage: { cost: '0.04' } }])(
    'rejects a bad video job %j before download', async patch => {
      const fetch = vi.spyOn(global, 'fetch')
        .mockResolvedValueOnce(Response.json(empty))
        .mockResolvedValueOnce(Response.json({ ...job, ...patch }));
      await expect(clip()).rejects.toMatchObject({ status: 502 });
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it('refuses to download after a change in billing state', async () => {
    const fetch = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(Response.json(empty))
      .mockResolvedValueOnce(Response.json(job))
      .mockResolvedValueOnce(Response.json({ ...empty, spent_today: '0.04' }));
    await expect(clip()).rejects.toThrow('zero balance');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('does not expose billing error echoes and preserves retry hints', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(auth, { status: 429, headers: { 'Retry-After': '8' } }));
    const error = await generate().catch(e => e);
    expect(error).toMatchObject({ status: 429, retryAfterMs: 8000 });
    expect(error.message).not.toContain(auth);
  });
});
