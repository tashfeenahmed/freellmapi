// POST /v1/images/generations with an `image` field (image editing, PR #2267):
// validation, the SSRF guard on caller-supplied URLs, size caps, the error when
// no edit-capable provider can serve, and response_format on edit results.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import dns from 'node:dns';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';
import { resetCloudflareNeuronMeter } from '../../services/cloudflare-neurons.js';
import { stubPublicDns } from '../helpers/dns.js';

const realFetch = globalThis.fetch;
const CF_MODEL = '@cf/black-forest-labs/flux-2-dev';
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('png-body')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg-body')]);
const OUT = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('edited')]).toString('base64');

let server: Server;
let baseUrl: string;
let token: string;

function addKey(platform: string, secret: string) {
  const s = encrypt(secret);
  getDb().prepare(`INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'test', ?, ?, ?, 'healthy', 1)`).run(platform, s.encrypted, s.iv, s.authTag);
}
function addCloudflareFlux2() {
  getDb().prepare(`INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, meta_json)
    VALUES ('cloudflare', ?, ?, 'image', 1, 1, '{"requestStyle":"multipart"}')`).run(CF_MODEL, CF_MODEL);
}
function addTxt2Img() {
  getDb().prepare(`INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled)
    VALUES ('nvidia', 'black-forest-labs/flux.1-schnell', 'schnell', 'image', 2, 1)`).run();
  addKey('nvidia', 'nv-key');
}

/** Mocks every outbound fetch: Cloudflare answers with base64, any other URL with `download`. */
function upstream(download: (url: string) => Response = () => new Response(PNG, { headers: { 'content-type': 'image/png' } })) {
  const mock = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('graphql')) return Response.json({ data: { viewer: { accounts: [] } } });
    if (url.includes('/ai/run/')) return Response.json({ result: { image: OUT } });
    if (url.includes('ai.api.nvidia.com')) return Response.json({ artifacts: [{ base64: PNG.toString('base64') }] });
    return download(url);
  });
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}
const runCalls = (mock: ReturnType<typeof upstream>) => mock.mock.calls.filter(([u]) => String(u).includes('/ai/run/'));

async function edit(body: Record<string, unknown>) {
  const res = await realFetch(`${baseUrl}/v1/images/generations`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'make it blue', ...body }),
  });
  return { status: res.status, body: await res.json() as any };
}

beforeEach(async () => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  clearAllCooldowns(Number.MAX_SAFE_INTEGER);
  resetCloudflareNeuronMeter();
  stubPublicDns();
  token = getUnifiedApiKey();
  server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
  await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
  delete process.env.FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS;
});

describe('image edits: validation', () => {
  it.each([
    ['an empty array', []],
    ['an empty string', ''],
    ['five images', Array(5).fill(PNG.toString('base64'))],
    ['a number', 42],
  ])('rejects %s as `image` with a 400 that names the field', async (_label, image) => {
    addCloudflareFlux2(); addKey('cloudflare', 'acct:tok');
    const mock = upstream();
    const r = await edit({ image });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatchObject({ type: 'invalid_request_error' });
    expect(r.body.error.message).toMatch(/`image`/);
    expect(mock).not.toHaveBeenCalled();
  });

  it('rejects an image that is not PNG, JPEG or WebP', async () => {
    addCloudflareFlux2(); addKey('cloudflare', 'acct:tok');
    const mock = upstream();
    const gif = Buffer.from('GIF89a-tiny').toString('base64');
    const r = await edit({ image: gif });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(/not a PNG, JPEG or WebP/);
    expect(runCalls(mock)).toHaveLength(0);
  });
});

describe('image edits: caller-supplied URLs', () => {
  it.each([
    ['loopback', '127.0.0.1'],
    ['RFC1918 private', '10.0.0.5'],
    ['link-local', '169.254.10.10'],
  ])('refuses a URL that resolves to a %s address, even without FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS', async (_label, address) => {
    vi.restoreAllMocks();
    vi.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address, family: 4 }] as any);
    addCloudflareFlux2(); addKey('cloudflare', 'acct:tok');
    const mock = upstream();
    const r = await edit({ image: 'https://images.example.test/cat.png' });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(/could not load image input/);
    expect(mock.mock.calls.some(([u]) => String(u).includes('images.example.test'))).toBe(false);
    expect(runCalls(mock)).toHaveLength(0);
  });

  it('refuses a literal private IP URL', async () => {
    addCloudflareFlux2(); addKey('cloudflare', 'acct:tok');
    const mock = upstream();
    const r = await edit({ image: 'https://192.168.1.1/cat.png' });
    expect(r.status).toBe(400);
    expect(mock.mock.calls.some(([u]) => String(u).includes('192.168.1.1'))).toBe(false);
  });

  it('checks every redirect hop and refuses one that lands on a private address', async () => {
    addCloudflareFlux2(); addKey('cloudflare', 'acct:tok');
    const mock = upstream(url => url.includes('public.example.test')
      ? new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/secret.png' } })
      : new Response(PNG));
    const r = await edit({ image: 'https://public.example.test/cat.png' });
    expect(r.status).toBe(400);
    expect(mock.mock.calls.some(([u]) => String(u).includes('127.0.0.1'))).toBe(false);
    expect(runCalls(mock)).toHaveLength(0);
  });

  it('does not echo the body of a failed download back to the caller', async () => {
    addCloudflareFlux2(); addKey('cloudflare', 'acct:tok');
    upstream(() => new Response('internal secret page', { status: 404 }));
    const r = await edit({ image: 'https://public.example.test/missing.png' });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(/HTTP 404/);
    expect(r.body.error.message).not.toMatch(/secret/);
  });

  it('caps a downloaded image at 8 MB', async () => {
    addCloudflareFlux2(); addKey('cloudflare', 'acct:tok');
    const big = Buffer.concat([PNG, Buffer.alloc(8 * 1024 * 1024)]);
    const mock = upstream(() => new Response(big));
    const r = await edit({ image: 'https://public.example.test/big.png' });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(/too large/);
    expect(runCalls(mock)).toHaveLength(0);
  });
});

describe('image edits: size caps on inline images', () => {
  it('rejects one base64 image over 8 MB', async () => {
    addCloudflareFlux2(); addKey('cloudflare', 'acct:tok');
    const mock = upstream();
    const big = Buffer.concat([PNG, Buffer.alloc(8 * 1024 * 1024)]).toString('base64');
    const r = await edit({ image: `data:image/png;base64,${big}` });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(/too large/);
    expect(runCalls(mock)).toHaveLength(0);
  });

  it('caps all inputs together at 16 MB', async () => {
    addCloudflareFlux2(); addKey('cloudflare', 'acct:tok');
    const mock = upstream();
    // Three 6 MB images: each is under the 8 MB cap, together they are over 16 MB.
    const six = Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024)]).toString('base64');
    const r = await edit({ image: [six, six, six] });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(/image input 3 is too large/);
    expect(runCalls(mock)).toHaveLength(0);
  });
});

describe('image edits: routing', () => {
  it('returns 503 that names editing when only text-to-image providers are configured', async () => {
    addTxt2Img();
    const mock = upstream();
    const r = await edit({ image: PNG.toString('base64') });
    expect(r.status).toBe(503);
    expect(r.body.error.message).toMatch(/can edit a source image/);
    expect(mock).not.toHaveBeenCalled();
  });

  it('returns 503 that names editing when the edit-capable provider has no key', async () => {
    addTxt2Img();
    addCloudflareFlux2(); // no cloudflare key
    const mock = upstream();
    const r = await edit({ image: PNG.toString('base64') });
    expect(r.status).toBe(503);
    expect(r.body.error.message).toMatch(/can edit a source image .* usable key/);
    // The text-to-image provider is never asked: that would return an unrelated picture.
    expect(mock.mock.calls.some(([u]) => String(u).includes('nvidia'))).toBe(false);
  });

  it('returns 400 when a pinned model cannot edit', async () => {
    addTxt2Img();
    const r = await edit({ model: 'black-forest-labs/flux.1-schnell', image: PNG.toString('base64') });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(/cannot edit images/);
  });

  it('logs an edit as an image request row, like plain generation', async () => {
    addCloudflareFlux2(); addKey('cloudflare', 'acct:tok');
    upstream();
    const r = await edit({ image: JPEG.toString('base64') });
    expect(r.status).toBe(200);
    const row = getDb().prepare("SELECT platform, model_id, status, request_type FROM requests ORDER BY id DESC LIMIT 1").get();
    expect(row).toEqual({ platform: 'cloudflare', model_id: CF_MODEL, status: 'success', request_type: 'image' });
  });
});

describe('image edits: response_format', () => {
  it('b64_json: the edited image comes back as base64', async () => {
    addCloudflareFlux2(); addKey('cloudflare', 'acct:tok');
    const mock = upstream();
    const r = await edit({ image: JPEG.toString('base64'), response_format: 'b64_json' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ provider: 'cloudflare', model: CF_MODEL, data: [{ b64_json: OUT }] });
    const form = runCalls(mock)[0][1]?.body as FormData;
    expect((form.get('input_image_0') as Blob).type).toBe('image/jpeg');
  });

  it('url (and the default): the edited image also gets a data URL', async () => {
    addCloudflareFlux2(); addKey('cloudflare', 'acct:tok');
    upstream();
    for (const body of [{ response_format: 'url' }, {}]) {
      const r = await edit({ image: `data:image/jpeg;base64,${JPEG.toString('base64')}`, ...body });
      expect(r.status).toBe(200);
      expect(r.body.data[0].url).toBe(`data:image/jpeg;base64,${OUT}`);
    }
  });

  it('works with an image fetched from an https URL', async () => {
    addCloudflareFlux2(); addKey('cloudflare', 'acct:tok');
    const mock = upstream();
    const r = await edit({ image: 'https://public.example.test/cat.png', response_format: 'b64_json' });
    expect(r.status).toBe(200);
    expect(r.body.data[0].b64_json).toBe(OUT);
    const form = runCalls(mock)[0][1]?.body as FormData;
    expect(Buffer.from(await (form.get('input_image_0') as Blob).arrayBuffer())).toEqual(PNG);
  });
});
