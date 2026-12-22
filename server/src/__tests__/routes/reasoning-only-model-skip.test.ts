import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';

// #2519: a reasoning model that streams only thinking (no answer, no tool
// call) and stops with finish_reason 'length' or 'stop' gave the client
// nothing. Every surface already failed such a turn over as an "empty
// completion", but:
//   - the next hop could be a sibling key of the SAME model, which repeats
//     the same turn (pointless with finish_reason 'length');
//   - after a long-reasoning early commit (#1642) the stream ended with an
//     error instead of letting another model answer, although the client had
//     received thinking only, never an answer.
// Now a reasoning-only turn skips its model for the request, and fails over
// on the open stream even after the early commit. Streams that already sent
// visible text keep their mid-stream error path.

const chatCompletion = vi.fn();
const streamChatCompletion = vi.fn();
const fakeProvider = { name: 'fake', chatCompletion, streamChatCompletion } as any;

vi.mock('../../providers/index.js', async (importOriginal) => {
  const actual = await importOriginal() as any;
  return {
    ...actual,
    getProvider: () => fakeProvider,
    resolveProvider: () => fakeProvider,
  };
});

const { createApp } = await import('../../app.js');
const { initDb, getDb, setSetting, getUnifiedApiKey } = await import('../../db/index.js');
const { encrypt } = await import('../../lib/crypto.js');
const { setRoutingStrategy } = await import('../../services/router.js');
const { resetEmptyCompletionStreaks } = await import('../../lib/fallback-loop.js');

let builtApp: Express;

async function post(path: string, body: Record<string, unknown>) {
  const server = builtApp.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${getUnifiedApiKey()}`,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  server.close();
  return { status: res.status, raw };
}

function insertKey(label: string): void {
  const { encrypted, iv, authTag } = encrypt('test-key');
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES ('groq', ?, ?, ?, ?, 'healthy', 1)
  `).run(label, encrypted, iv, authTag);
}

let skew = 0;
const realNow = Date.now.bind(Date);

function* reasoningOnly(finish: string, long = false) {
  yield { choices: [{ delta: { role: 'assistant', reasoning_content: 'pondering the void ' } }] };
  if (long) skew += 16_000; // past REASONING_HOLD_MAX_MS: the attempt commits early (#1642)
  yield { choices: [{ delta: { reasoning_content: 'still pondering' } }] };
  yield { choices: [{ delta: {}, finish_reason: finish }] };
}

function* emptyTurn() {
  yield { choices: [{ delta: { role: 'assistant' } }] };
  yield { choices: [{ delta: {}, finish_reason: 'stop' }] };
}

function* textTurn(text: string) {
  yield { choices: [{ delta: { content: text } }] };
  yield { choices: [{ delta: {}, finish_reason: 'stop' }] };
}

const reasoningOnlyMessage = (finish: string) => ({
  choices: [{ message: { role: 'assistant', content: '', reasoning_content: 'all thinking, no answer' }, finish_reason: finish }],
});
const textMessage = (text: string) => ({
  choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 },
});

const SURFACES = [
  { name: 'openai', path: '/v1/chat/completions', body: { model: 'auto', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] } },
  { name: 'anthropic', path: '/v1/messages', body: { model: 'auto', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] } },
  { name: 'responses', path: '/v1/responses', body: { model: 'auto', max_output_tokens: 100, input: 'hi' } },
] as const;

const modelOf = (mock: typeof chatCompletion, call: number) => mock.mock.calls[call][2];

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  builtApp = createApp();
  setRoutingStrategy('priority');
  // Two keys per model: without the model skip the next hop is the same
  // model on the sibling key.
  insertKey('first');
  insertKey('second');
});

beforeEach(() => {
  skew = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
  chatCompletion.mockReset();
  streamChatCompletion.mockReset();
  resetEmptyCompletionStreaks();
  getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
  getDb().prepare('DELETE FROM settings WHERE key = ?').run('fallback_time_budget_ms');
});
afterEach(() => { vi.restoreAllMocks(); });

describe('reasoning-only turns fail over to a different model (#2519)', () => {
  for (const surface of SURFACES) {
    for (const finish of ['length', 'stop']) {
      it(`${surface.name} stream, finish_reason=${finish}: the second candidate is a different model and answers`, async () => {
        streamChatCompletion
          .mockImplementationOnce(() => reasoningOnly(finish))
          .mockImplementationOnce(() => textTurn('the real answer'));

        const { status, raw } = await post(surface.path, { ...surface.body, stream: true });

        expect(status).toBe(200);
        expect(streamChatCompletion).toHaveBeenCalledTimes(2);
        expect(modelOf(streamChatCompletion, 1)).not.toBe(modelOf(streamChatCompletion, 0));
        expect(raw).toContain('the real answer');
        expect(raw).not.toContain('pondering');
        expect(raw).not.toMatch(/stream_error|event: error|response\.failed/);
      });

      it(`${surface.name} non-stream, finish_reason=${finish}: the second candidate is a different model and answers`, async () => {
        chatCompletion
          .mockResolvedValueOnce(reasoningOnlyMessage(finish))
          .mockResolvedValueOnce(textMessage('the real answer'));

        const { status, raw } = await post(surface.path, { ...surface.body, stream: false });

        expect(status).toBe(200);
        expect(chatCompletion).toHaveBeenCalledTimes(2);
        expect(modelOf(chatCompletion, 1)).not.toBe(modelOf(chatCompletion, 0));
        expect(raw).toContain('the real answer');
        expect(raw).not.toContain('all thinking');
      });
    }
  }

  it('an empty turn with no reasoning keeps the old scope: the sibling key of the same model is tried next', async () => {
    streamChatCompletion
      .mockImplementationOnce(() => emptyTurn())
      .mockImplementationOnce(() => textTurn('the real answer'));

    const { status, raw } = await post('/v1/chat/completions', { ...SURFACES[0].body, stream: true });

    expect(status).toBe(200);
    expect(streamChatCompletion).toHaveBeenCalledTimes(2);
    expect(modelOf(streamChatCompletion, 1)).toBe(modelOf(streamChatCompletion, 0));
    expect(raw).toContain('the real answer');
  });

  it('every candidate reasoning-only: each hop is a new model and the request ends with an error, never a blank success', async () => {
    chatCompletion.mockResolvedValue(reasoningOnlyMessage('length'));

    const { status, raw } = await post('/v1/chat/completions', { ...SURFACES[0].body, stream: false });

    expect(status).toBeGreaterThanOrEqual(500);
    const tried = chatCompletion.mock.calls.map(c => c[2]);
    expect(tried.length).toBeGreaterThan(1);
    expect(new Set(tried).size).toBe(tried.length);
    expect(raw).toContain('reasoning only');
  });
});

describe('after a long-reasoning early commit (#1642), a reasoning-only turn still fails over (#2519)', () => {
  it('openai stream: the next model answers on the same stream', async () => {
    streamChatCompletion
      .mockImplementationOnce(() => reasoningOnly('length', true))
      .mockImplementationOnce(() => textTurn('the real answer'));

    const { status, raw } = await post('/v1/chat/completions', { ...SURFACES[0].body, stream: true });

    expect(status).toBe(200);
    expect(streamChatCompletion).toHaveBeenCalledTimes(2);
    expect(modelOf(streamChatCompletion, 1)).not.toBe(modelOf(streamChatCompletion, 0));
    // The first model's thinking went out live; the answer follows it.
    expect(raw.indexOf('still pondering')).toBeGreaterThan(-1);
    expect(raw.indexOf('the real answer')).toBeGreaterThan(raw.indexOf('still pondering'));
    expect(raw).not.toContain('stream_error');
    expect(raw).toContain('"finish_reason":"stop"');
    expect(raw.trim().endsWith('data: [DONE]')).toBe(true);
  });

  it('anthropic stream: one message_start, the next model answers, message_stop ends it', async () => {
    streamChatCompletion
      .mockImplementationOnce(() => reasoningOnly('stop', true))
      .mockImplementationOnce(() => textTurn('the real answer'));

    const { status, raw } = await post('/v1/messages', { ...SURFACES[1].body, stream: true });

    expect(status).toBe(200);
    expect(streamChatCompletion).toHaveBeenCalledTimes(2);
    expect(modelOf(streamChatCompletion, 1)).not.toBe(modelOf(streamChatCompletion, 0));
    expect(raw.match(/event: message_start/g)).toHaveLength(1);
    expect(raw).toContain('the real answer');
    expect(raw).not.toContain('pondering');
    expect(raw).not.toContain('event: error');
    expect(raw).toContain('event: message_stop');
  });

  it('openai stream: a failure after visible text still ends with stream_error (no failover)', async () => {
    async function* textThenDrop() {
      yield { choices: [{ delta: { reasoning_content: 'pondering ' } }] };
      skew += 16_000;
      yield { choices: [{ delta: { content: 'partial answer' } }] };
      throw Object.assign(new Error('upstream reset'), { status: 502 });
    }
    streamChatCompletion
      .mockImplementationOnce(() => textThenDrop())
      .mockImplementationOnce(() => textTurn('should not be used'));

    const { raw } = await post('/v1/chat/completions', { ...SURFACES[0].body, stream: true });

    expect(streamChatCompletion).toHaveBeenCalledTimes(1);
    expect(raw).toContain('partial answer');
    expect(raw).toContain('stream_error');
    expect(raw).not.toContain('should not be used');
  });
});

describe('Ollama lane (/api/chat, shared inbound-chat)', () => {
  beforeAll(() => { setSetting('ollama_emulation', 'open-loopback'); });

  it('stream: a reasoning-only turn after an early commit fails over to a different model', async () => {
    streamChatCompletion
      .mockImplementationOnce(() => reasoningOnly('length', true))
      .mockImplementationOnce(() => textTurn('the real answer'));

    const { status, raw } = await post('/api/chat', { model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] });

    expect(status).toBe(200);
    expect(streamChatCompletion).toHaveBeenCalledTimes(2);
    expect(modelOf(streamChatCompletion, 1)).not.toBe(modelOf(streamChatCompletion, 0));
    const frames = raw.split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
    expect(frames.map(f => f.message?.content ?? '').join('')).toBe('the real answer');
    expect(frames.at(-1)).toMatchObject({ done: true });
    expect(frames.some(f => f.error)).toBe(false);
  });
});
