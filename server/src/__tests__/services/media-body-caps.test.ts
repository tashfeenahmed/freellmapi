import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { runImageGeneration, runVideoGeneration, runSpeech, runTranscription } from '../../services/media.js';
import { stubPublicDns } from '../helpers/dns.js';

// #2270: upstream media bodies are read with a byte cap that applies WHILE
// reading, so a chunked response with no content-length (a broken upstream or
// a custom base URL) is stopped near the cap instead of being buffered whole.

const MB = 1024 * 1024;
const realFetch = globalThis.fetch;

beforeEach(() => stubPublicDns());

function addKey(platform: string, raw = `${platform}-test-key`) {
  const { encrypted, iv, authTag } = encrypt(raw);
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'test', ?, ?, ?, 'healthy', 1)
  `).run(platform, encrypted, iv, authTag);
}

function addCustomKey(baseUrl: string): number {
  const { encrypted, iv, authTag } = encrypt('custom-media-key');
  const row = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES ('custom', 'test', ?, ?, ?, 'healthy', 1, ?)
  `).run(encrypted, iv, authTag, baseUrl);
  return Number(row.lastInsertRowid);
}

function addMedia(platform: string, modelId: string, modality: string, keyId: number | null = null) {
  getDb().prepare(`
    INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label, key_id)
    VALUES (?, ?, ?, ?, 1, 1, '', ?)
  `).run(platform, modelId, modelId, modality, keyId);
}

/** A pull-driven body of `total` bytes in 1 MB chunks, with no content-length.
 *  `pulled` counts what the reader asked for; `cancelled` says it gave up. */
function chunkedBody(total: number, init: ResponseInit = {}) {
  const chunk = new Uint8Array(MB).fill(7);
  const state = { pulled: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.pulled >= total) { controller.close(); return; }
      const part = chunk.subarray(0, Math.min(MB, total - state.pulled));
      state.pulled += part.length;
      controller.enqueue(part);
    },
    cancel() { state.cancelled = true; },
  }, { highWaterMark: 0 });
  return { state, response: new Response(body, { status: 200, ...init }) };
}

function serve(response: Response) {
  const fetchMock = vi.fn(async () => response);
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

/** How a call ended, without the value: on failure vitest would print a
 *  resolved result, and a few hundred MB of buffer does not print. */
async function failure(work: Promise<unknown>): Promise<unknown> {
  return work.then(() => 'resolved', (e: { status?: number; message?: string }) => ({ status: e?.status, message: e?.message }));
}

/** The body was cut off within a chunk or two of `cap`, not read to the end. */
function expectStoppedNear(state: { pulled: number; cancelled: boolean }, cap: number) {
  expect(state.cancelled).toBe(true);
  expect(state.pulled).toBeLessThanOrEqual(cap + 2 * MB);
}

describe('media upstream body caps (#2270)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  describe('images', () => {
    it('Pollinations: stops a chunked image over 16 MB', async () => {
      addMedia('pollinations', 'flux', 'image');
      const body = chunkedBody(16 * MB + 4 * MB, { headers: { 'content-type': 'image/jpeg' } });
      serve(body.response);
      expect(await failure(runImageGeneration('flux', { prompt: 'a cat' }))).toMatchObject({ status: 502 });
      expectStoppedNear(body.state, 16 * MB);
    });

    it('Pollinations: still returns a chunked image under the cap', async () => {
      addMedia('pollinations', 'flux', 'image');
      serve(chunkedBody(15 * MB, { headers: { 'content-type': 'image/jpeg' } }).response);
      const result = await runImageGeneration('flux', { prompt: 'a cat' });
      expect(Buffer.from(result.images[0].b64_json!, 'base64').length).toBe(15 * MB);
    });

    it('Cloudflare SDXL: stops a chunked raw image over 16 MB', async () => {
      addMedia('cloudflare', '@cf/stabilityai/stable-diffusion-xl-base-1.0', 'image');
      addKey('cloudflare', 'acct123:token456');
      const body = chunkedBody(16 * MB + 4 * MB, { headers: { 'content-type': 'image/png' } });
      serve(body.response);
      expect(await failure(runImageGeneration('@cf/stabilityai/stable-diffusion-xl-base-1.0', { prompt: 'x' }))).toMatchObject({ status: 502 });
      expectStoppedNear(body.state, 16 * MB);
    });

    it('NVIDIA: stops chunked JSON over the 96 MB image JSON cap', async () => {
      addMedia('nvidia', 'black-forest-labs/flux.1-schnell', 'image');
      addKey('nvidia');
      const body = chunkedBody(96 * MB + 4 * MB, { headers: { 'content-type': 'application/json' } });
      serve(body.response);
      expect(await failure(runImageGeneration('black-forest-labs/flux.1-schnell', { prompt: 'x' }))).toMatchObject({ status: 502 });
      expectStoppedNear(body.state, 96 * MB);
    });

    it('does not read a body whose content-length is over the cap', async () => {
      addMedia('pollinations', 'flux', 'image');
      const body = chunkedBody(20 * MB, { headers: { 'content-type': 'image/jpeg', 'content-length': String(20 * MB) } });
      serve(body.response);
      expect(await failure(runImageGeneration('flux', { prompt: 'a cat' }))).toMatchObject({ status: 502 });
      expect(body.state.pulled).toBe(0);
    });

    it('reads only the start of a long error body', async () => {
      addMedia('pollinations', 'flux', 'image');
      const body = chunkedBody(50 * MB, { status: 500 });
      serve(body.response);
      expect(await failure(runImageGeneration('flux', { prompt: 'a cat' }))).toMatchObject({ message: expect.stringContaining('pollinations 500') });
      expect(body.state.cancelled).toBe(true);
      expect(body.state.pulled).toBeLessThanOrEqual(MB);
    });
  });

  it('Pollinations video: stops a chunked video over 256 MB', { timeout: 30_000 }, async () => {
    addMedia('pollinations', 'nova-reel', 'video');
    addKey('pollinations', 'sk_pollinations_test');
    const body = chunkedBody(256 * MB + 4 * MB, { headers: { 'content-type': 'video/mp4' } });
    serve(body.response);
    expect(await failure(runVideoGeneration('nova-reel', { prompt: 'sunrise' }))).toMatchObject({ status: 502 });
    expectStoppedNear(body.state, 256 * MB);
  });

  describe('speech', () => {
    const cases: Array<{ name: string; setup: () => void; model: string; input?: string }> = [
      { name: 'Groq', model: 'canopylabs/orpheus-v1-english',
        setup: () => { addMedia('groq', 'canopylabs/orpheus-v1-english', 'audio'); addKey('groq'); } },
      { name: 'OVH', model: 'nvr-tts-en-us',
        setup: () => { addMedia('ovh', 'nvr-tts-en-us', 'audio'); addKey('ovh'); } },
      { name: 'ElectronHub', model: 'tts-1',
        setup: () => { addMedia('electronhub', 'tts-1', 'audio'); addKey('electronhub'); } },
      { name: 'custom endpoint', model: 'local-tts',
        setup: () => addMedia('custom', 'local-tts', 'audio', addCustomKey('http://127.0.0.1:8383/v1')) },
      { name: 'Cloudflare Aura', model: '@cf/deepgram/aura-1',
        setup: () => { addMedia('cloudflare', '@cf/deepgram/aura-1', 'audio'); addKey('cloudflare', 'acct:tok'); } },
      { name: 'SiliconFlow', model: 'FunAudioLLM/CosyVoice2-0.5B',
        setup: () => { addMedia('siliconflow', 'FunAudioLLM/CosyVoice2-0.5B', 'audio'); addKey('siliconflow'); } },
    ];

    it.each(cases)('$name: stops chunked audio over 64 MB', { timeout: 30_000 }, async ({ setup, model }) => {
      setup();
      const body = chunkedBody(64 * MB + 4 * MB, { headers: { 'content-type': 'audio/wav' } });
      serve(body.response);
      expect(await failure(runSpeech(model, { input: 'hello' }))).toMatchObject({ status: 502 });
      expectStoppedNear(body.state, 64 * MB);
    });

    it('SiliconFlow: still returns chunked audio under the cap', async () => {
      addMedia('siliconflow', 'FunAudioLLM/CosyVoice2-0.5B', 'audio');
      addKey('siliconflow');
      serve(chunkedBody(30 * MB, { headers: { 'content-type': 'audio/mpeg' } }).response);
      const result = await runSpeech('FunAudioLLM/CosyVoice2-0.5B', { input: 'hello' });
      expect(result.audio.length).toBe(30 * MB);
    });
  });

  it('Groq transcription: stops chunked JSON over 32 MB', async () => {
    getDb().prepare(`
      INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label)
      VALUES ('groq', 'whisper-large-v3-turbo', 'Whisper', 'transcription', 0, 1, '')
    `).run();
    addKey('groq');
    const body = chunkedBody(32 * MB + 4 * MB, { headers: { 'content-type': 'application/json' } });
    serve(body.response);
    expect(await failure(runTranscription('whisper-large-v3-turbo', {
      file: Buffer.from('RIFFfakewavbytes'), filename: 'clip.wav', mimeType: 'audio/wav', responseFormat: 'json',
    } as any))).toMatchObject({ status: 502 });
    expectStoppedNear(body.state, 32 * MB);
  });
});
