import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { CloudflareProvider } from '../../providers/cloudflare.js';

// Workers AI sends a token that is a bare number as a JSON number, not a
// string. These chunks are copied from a live stream of
// @cf/qwen/qwen2.5-coder-32b-instruct (18 Dec 2026) that answered
// "12 + 7 = 19, x = 2024": every digit came back as `"content":<number>`.
// Before the fix the digits reached the gateway as numbers and every
// string-only reader dropped them, so the answer read "+ = , x =".
const parts: Array<string | number> = [1, 2, ' + ', 7, ' = ', 1, 9, ', x = ', 2, 0, 2, 4];

function sse(frames: object[]): Response {
  const body = frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
}

const chunk = (delta: object) => ({
  id: 'id-1797636521449',
  created: 1797636521,
  model: '@cf/qwen/qwen2.5-coder-32b-instruct',
  object: 'chat.completion.chunk',
  choices: [{ index: 0, delta }],
});

beforeEach(() => { process.env.ENCRYPTION_KEY = '0'.repeat(64); initDb(':memory:'); });
afterEach(() => { vi.restoreAllMocks(); getDb().close(); });

describe('Cloudflare numeric content (bug report 17 Dec 2026)', () => {
  it('streams numeric delta.content as text, so no digit is lost', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(sse(parts.map(p => chunk({ content: p }))));
    let text = '';
    for await (const c of new CloudflareProvider().streamChatCompletion(
      'acct:token', [{ role: 'user', content: 'sum' }], '@cf/qwen/qwen2.5-coder-32b-instruct',
    )) {
      for (const choice of c.choices ?? []) {
        const v = choice.delta?.content;
        if (v === undefined) continue;
        expect(typeof v).toBe('string');
        text += v;
      }
    }
    expect(text).toBe('12 + 7 = 19, x = 2024');
  });

  it('keeps a zero digit and numeric reasoning_content', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(sse([chunk({ reasoning_content: 0 }), chunk({ content: 0 })]));
    const seen: unknown[] = [];
    for await (const c of new CloudflareProvider().streamChatCompletion(
      'acct:token', [{ role: 'user', content: 'zero' }], '@cf/qwen/qwen2.5-coder-32b-instruct',
    )) {
      for (const choice of c.choices ?? []) seen.push(choice.delta?.reasoning_content ?? choice.delta?.content);
    }
    expect(seen).toEqual(['0', '0']);
  });

  it('returns a non-streamed numeric message.content as text', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      id: 'x', object: 'chat.completion', created: 1, model: '@cf/qwen/qwen2.5-coder-32b-instruct',
      choices: [{ index: 0, message: { role: 'assistant', content: 2024 }, finish_reason: 'stop' }],
    }), { headers: { 'Content-Type': 'application/json' } }));
    const res = await new CloudflareProvider().chatCompletion(
      'acct:token', [{ role: 'user', content: 'year' }], '@cf/qwen/qwen2.5-coder-32b-instruct',
    );
    expect(res.choices[0].message.content).toBe('2024');
  });
});
