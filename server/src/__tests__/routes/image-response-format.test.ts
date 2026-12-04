// POST /v1/images/generations honours `response_format` (#2271 item 2). Every
// image carries the field the client asked for; the fields the provider
// returned are kept, so clients written against earlier releases still work.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { sniffImageMime } from '../../services/media.js';
import { stubPublicDns } from '../helpers/dns.js';

const realFetch = globalThis.fetch;
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('png-body')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg-body')]);
const SF_URL = 'https://cdn.example.test/out.jpg';

let server: Server;
let baseUrl: string;
let token: string;

function addKey(platform: string) {
  const s = encrypt(`${platform}-media-key`);
  getDb().prepare(`INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'test', ?, ?, ?, 'healthy', 1)`).run(platform, s.encrypted, s.iv, s.authTag);
}

function addMedia(platform: string, modelId: string, priority: number) {
  getDb().prepare(`INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label, key_id, meta_json)
    VALUES (?, ?, ?, 'image', ?, 1, '', NULL, NULL)`).run(platform, modelId, modelId, priority);
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

beforeEach(async () => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  stubPublicDns();
  // nvidia answers with base64; siliconflow answers with a URL.
  addMedia('nvidia', 'black-forest-labs/flux.1-schnell', 1);
  addMedia('siliconflow', 'black-forest-labs/FLUX.1-schnell', 2);
  addKey('nvidia');
  addKey('siliconflow');
  token = getUnifiedApiKey();
  server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
  await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
});

function upstream(download: (url: string) => Response = () => new Response(JPEG, { status: 200, headers: { 'content-type': 'image/jpeg' } })) {
  const mock = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('ai.api.nvidia.com')) return json({ artifacts: [{ base64: PNG.toString('base64') }] });
    if (url.includes('api.siliconflow.com')) return json({ images: [{ url: SF_URL }] });
    return download(url);
  });
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}

async function generate(body: Record<string, unknown>) {
  const res = await realFetch(`${baseUrl}/v1/images/generations`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'a cat', ...body }),
  });
  return { status: res.status, body: await res.json() as any };
}

const NVIDIA = 'black-forest-labs/flux.1-schnell';
const SILICONFLOW = 'black-forest-labs/FLUX.1-schnell';

describe('image generation response_format', () => {
  it('url: a base64 result also gets a data URL with the sniffed MIME type', async () => {
    upstream();
    const { status, body } = await generate({ model: NVIDIA, response_format: 'url' });
    expect(status).toBe(200);
    expect(body.data[0].url).toBe(`data:image/png;base64,${PNG.toString('base64')}`);
    // Kept for clients that already read b64_json.
    expect(body.data[0].b64_json).toBe(PNG.toString('base64'));
  });

  it('omitted (OpenAI default url): a base64 result gets a data URL and keeps b64_json', async () => {
    upstream();
    const { status, body } = await generate({ model: NVIDIA });
    expect(status).toBe(200);
    expect(body.data[0].url).toBe(`data:image/png;base64,${PNG.toString('base64')}`);
    expect(body.data[0].b64_json).toBe(PNG.toString('base64'));
  });

  it('omitted or url: a URL result is passed through and nothing is downloaded', async () => {
    for (const fmt of [undefined, 'url']) {
      const mock = upstream();
      const { status, body } = await generate({ model: SILICONFLOW, ...(fmt ? { response_format: fmt } : {}) });
      expect(status).toBe(200);
      expect(body.data).toEqual([{ url: SF_URL }]);
      expect(mock.mock.calls.map(c => String(c[0]))).not.toContain(SF_URL);
    }
  });

  it('b64_json: a URL result is downloaded through the guarded fetch and converted', async () => {
    const mock = upstream();
    const { status, body } = await generate({ model: SILICONFLOW, response_format: 'b64_json' });
    expect(status).toBe(200);
    expect(body.data[0].b64_json).toBe(JPEG.toString('base64'));
    expect(body.data[0].url).toBe(SF_URL);
    const download = mock.mock.calls.find(c => String(c[0]) === SF_URL)!;
    expect((download[1] as RequestInit).redirect).toBe('manual');
    expect((download[1] as RequestInit).headers).toBeUndefined();
  });

  it('b64_json: a base64 result is returned unchanged', async () => {
    upstream();
    const { body } = await generate({ model: NVIDIA, response_format: 'b64_json' });
    expect(body.data).toEqual([{ b64_json: PNG.toString('base64') }]);
  });

  it('b64_json: a result URL that redirects to a metadata address is refused', async () => {
    const mock = upstream(url => url === SF_URL
      ? new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } })
      : new Response('SECRET', { status: 200 }));
    const { status, body } = await generate({ model: SILICONFLOW, response_format: 'b64_json' });
    expect(status).toBe(502);
    expect(body.error.message).toMatch(/metadata/);
    expect(mock.mock.calls.map(c => String(c[0]))).not.toContain('http://169.254.169.254/latest/meta-data/');
  });

  it('b64_json: a result URL that is not an image fails this provider', async () => {
    upstream(() => new Response('<html>expired</html>', { status: 200, headers: { 'content-type': 'text/html' } }));
    const { status, body } = await generate({ model: SILICONFLOW, response_format: 'b64_json' });
    expect(status).toBe(502);
    expect(body.error.message).toMatch(/recognized image/);
  });

  it('b64_json: an expired (403) result URL is an upstream failure, not a key failure', async () => {
    upstream(() => new Response('denied', { status: 403 }));
    const { status } = await generate({ model: SILICONFLOW, response_format: 'b64_json' });
    expect(status).toBe(502);
  });

  it('b64_json: a result URL over the size cap is refused', async () => {
    upstream(() => new Response(JPEG, { status: 200, headers: { 'content-length': String(17 * 1024 * 1024) } }));
    const { status, body } = await generate({ model: SILICONFLOW, response_format: 'b64_json' });
    expect(status).toBe(502);
    expect(body.error.message).toMatch(/too large/);
  });

  it('b64_json on auto: a provider whose URL cannot be downloaded fails over to the next', async () => {
    getDb().prepare("UPDATE media_models SET priority = 0 WHERE platform = 'siliconflow'").run();
    upstream(() => new Response('gone', { status: 404 }));
    const { status, body } = await generate({ response_format: 'b64_json' });
    expect(status).toBe(200);
    expect(body.provider).toBe('nvidia');
    expect(body.data[0].b64_json).toBe(PNG.toString('base64'));
  });

  it('rejects an unknown response_format', async () => {
    upstream();
    const { status } = await generate({ model: NVIDIA, response_format: 'png' });
    expect(status).toBe(400);
  });
});

describe('sniffImageMime', () => {
  it('detects common image formats and refuses other bytes', () => {
    expect(sniffImageMime(PNG)).toBe('image/png');
    expect(sniffImageMime(JPEG)).toBe('image/jpeg');
    expect(sniffImageMime(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
    expect(sniffImageMime(Buffer.from('GIF89a......'))).toBe('image/gif');
    expect(sniffImageMime(Buffer.from('\0\0\0\x1cftypavif'))).toBe('image/avif');
    expect(sniffImageMime(Buffer.from('<html>'))).toBeNull();
    expect(sniffImageMime(Buffer.alloc(0))).toBeNull();
  });
});
