import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';

// Hold image normalization (the first await on every surface) so the test can
// hang up in the middle of it.
const { hold } = vi.hoisted(() => ({ hold: { ms: 0 } }));
vi.mock('../../lib/image-normalize.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/image-normalize.js')>();
  return {
    ...actual,
    normalizeMessageImages: vi.fn(async () => {
      if (hold.ms > 0) await new Promise(resolve => setTimeout(resolve, hold.ms));
    }),
  };
});

import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { resetKeyLocalityCache } from '../../services/ratelimit.js';

/**
 * The 'close' listener used to be attached AFTER the image-normalization
 * await. A client that hung up during that await was never noticed, so the
 * gateway routed the request and ran upstream attempts for a dead socket.
 */

function insertKey(platform: string): void {
  const { encrypted, iv, authTag } = encrypt(`test-${platform}`);
  getDb().prepare(
    `INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES (?, ?, ?, ?, ?, 'healthy', 1)`,
  ).run(platform, platform, encrypted, iv, authTag);
}

const CHAT_JSON = {
  id: 'c1', object: 'chat.completion', created: 1, model: 'm',
  choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

function countUpstream() {
  const origFetch = global.fetch;
  let calls = 0;
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (/127\.0\.0\.1|localhost/.test(urlStr)) return origFetch(url as any, init);
    calls++;
    return new Response(JSON.stringify(CHAT_JSON), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  return { calls: () => calls };
}

const SURFACES = [
  {
    path: '/v1/chat/completions',
    headers: (key: string): Record<string, string> => ({ Authorization: `Bearer ${key}` }),
    body: { model: 'auto', messages: [{ role: 'user', content: 'disconnect test chat' }] },
  },
  {
    path: '/v1/messages',
    headers: (key: string): Record<string, string> => ({ Authorization: `Bearer ${key}`, 'anthropic-version': '2023-06-01' }),
    body: { model: 'auto', max_tokens: 64, messages: [{ role: 'user', content: 'disconnect test messages' }] },
  },
  {
    path: '/v1/responses',
    headers: (key: string): Record<string, string> => ({ Authorization: `Bearer ${key}` }),
    body: { model: 'auto', input: 'disconnect test responses' },
  },
  {
    path: '/v1beta/models/auto:generateContent',
    headers: (key: string): Record<string, string> => ({ 'x-goog-api-key': key }),
    body: { contents: [{ role: 'user', parts: [{ text: 'disconnect test gemini' }] }] },
  },
];

describe('client hangs up before routing', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    insertKey('groq');
    resetKeyLocalityCache();
    app = createApp();
  });

  afterEach(() => {
    hold.ms = 0;
    vi.restoreAllMocks();
  });

  for (const surface of SURFACES) {
    it(`${surface.path}: no upstream attempt for a client that left during image normalization`, async () => {
      const up = countUpstream();
      hold.ms = 400;
      const server = app.listen(0, '127.0.0.1');
      if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
      const port = (server.address() as any).port;
      try {
        const controller = new AbortController();
        const sent = fetch(`http://127.0.0.1:${port}${surface.path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...surface.headers(getUnifiedApiKey()) },
          body: JSON.stringify(surface.body),
          signal: controller.signal,
        }).catch(() => null);
        setTimeout(() => controller.abort(), 100); // hang up mid-normalization
        await sent;
        await new Promise(resolve => setTimeout(resolve, 800)); // normalization ends at ~400 ms
        expect(up.calls()).toBe(0);
      } finally {
        server.close();
      }
    });
  }

  it('a client that stays still gets its answer (the hold itself is harmless)', async () => {
    const up = countUpstream();
    hold.ms = 100;
    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const port = (server.address() as any).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getUnifiedApiKey()}` },
        body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'disconnect control' }] }),
      });
      expect(res.status).toBe(200);
      expect(up.calls()).toBe(1);
    } finally {
      server.close();
    }
  });
});
