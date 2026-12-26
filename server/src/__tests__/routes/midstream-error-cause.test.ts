import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { vi } from 'vitest';
import type { Express } from 'express';

// #2370: once real content went out, a mid-stream failure ends the stream
// with an error. The error must carry the real cause (here the inactivity
// watchdog's wording), redacted, not a generic "stream interrupted": clients
// such as pi-ai decide from that text whether to retry the turn.

const chatCompletion = vi.fn();
const streamChatCompletion = vi.fn();
const fakeProvider = { name: 'fake', chatCompletion, streamChatCompletion } as any;

vi.mock('../../providers/index.js', async (importOriginal) => {
  const actual = await importOriginal() as any;
  return { ...actual, getProvider: () => fakeProvider, resolveProvider: () => fakeProvider };
});

const { createApp } = await import('../../app.js');
const { initDb, getDb, getUnifiedApiKey } = await import('../../db/index.js');
const { encrypt } = await import('../../lib/crypto.js');
const { setRoutingStrategy } = await import('../../services/router.js');

const STALL = 'NVIDIA NIM stream stalled: no data for 90000ms (timeout)';
const LEAKY = 'socket hang up at https://user:pass@relay.example.com/v1?key=abc api_key=supersecretvalue sk-abcdefghijklmnop';

function* textThenThrow(message: string) {
  yield { choices: [{ delta: { content: 'Partial answer ' } }] };
  throw new Error(message);
}

async function post(app: Express, path: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getUnifiedApiKey()}`, ...headers },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  server.close();
  return { status: res.status, raw };
}

/** JSON payloads of every `data:` line, minus [DONE]. */
function dataFrames(raw: string): any[] {
  return raw.split('\n')
    .filter(l => l.startsWith('data: ') && l.slice(6).trim() !== '[DONE]')
    .map(l => { try { return JSON.parse(l.slice(6)); } catch { return null; } })
    .filter(Boolean);
}

let app: Express;

describe('mid-stream errors carry the real, redacted cause (#2370)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    setRoutingStrategy('priority');
    const { encrypted, iv, authTag } = encrypt('test-key');
    getDb().prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('groq', 'k', ?, ?, ?, 'healthy', 1)
    `).run(encrypted, iv, authTag);
  });

  beforeEach(() => {
    streamChatCompletion.mockReset();
    getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
  });

  it('/v1/chat/completions: stream_error names the stall', async () => {
    streamChatCompletion.mockImplementation(() => textThenThrow(STALL));
    const { status, raw } = await post(app, '/v1/chat/completions', { model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    expect(status).toBe(200);
    const err = dataFrames(raw).find(f => f.error)?.error;
    expect(err?.type).toBe('stream_error');
    expect(err?.message).toMatch(/^Provider error \(.+\): NVIDIA NIM stream stalled: no data for 90000ms \(timeout\)$/);
    expect(raw).not.toContain('stream interrupted');
    expect(raw).toContain('data: [DONE]');
  });

  it('/v1/chat/completions: the cause is redacted (keys, tokens, URLs)', async () => {
    streamChatCompletion.mockImplementation(() => textThenThrow(LEAKY));
    const { raw } = await post(app, '/v1/chat/completions', { model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    const message = dataFrames(raw).find(f => f.error)?.error?.message as string;
    expect(message).toContain('socket hang up');
    expect(message).toContain('[redacted-url]');
    expect(message).not.toMatch(/supersecretvalue|sk-abcdefghijklmnop|user:pass|relay\.example\.com/);
  });

  it('/v1/completions (legacy): stream_error names the stall', async () => {
    streamChatCompletion.mockImplementation(() => textThenThrow(STALL));
    const { raw } = await post(app, '/v1/completions', { model: 'auto', stream: true, prompt: 'hi' });
    const err = dataFrames(raw).find(f => f.error)?.error;
    expect(err?.type).toBe('stream_error');
    expect(err?.message).toContain(STALL);
  });

  it('/v1/messages: the error event names the stall', async () => {
    streamChatCompletion.mockImplementation(() => textThenThrow(STALL));
    const { raw } = await post(app, '/v1/messages',
      { model: 'auto', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hi' }] },
      { 'anthropic-version': '2023-06-01' });
    expect(raw).toContain('event: error');
    const err = dataFrames(raw).find(f => f.type === 'error')?.error;
    expect(err?.type).toBe('api_error');
    expect(err?.message).toMatch(/^Provider error \(.+\): NVIDIA NIM stream stalled: no data for 90000ms \(timeout\)$/);
    expect(raw).not.toContain('stream interrupted');
  });

  it('/v1/responses: response.failed names the stall', async () => {
    streamChatCompletion.mockImplementation(() => textThenThrow(STALL));
    const { raw } = await post(app, '/v1/responses', { model: 'auto', stream: true, input: 'hi' });
    expect(raw).toContain('event: response.failed');
    const failed = dataFrames(raw).find(f => f.response?.status === 'failed');
    expect(failed?.response?.error?.type).toBe('stream_error');
    expect(failed?.response?.error?.message).toContain(STALL);
    expect(raw).not.toContain('stream interrupted');
  });
});
