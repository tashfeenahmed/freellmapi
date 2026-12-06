import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import {
  parseBatchJsonl, BatchValidationError, BATCH_ENDPOINT, batchConcurrency, batchItemTimeoutMs,
  __resetBatchesForTests,
} from '../../services/batches.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';

let dashToken = '';

async function request(app: Express, method: string, path: string, body?: any, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const url = `http://127.0.0.1:${addr.port}${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      ...(body && typeof body !== 'string' ? { 'Content-Type': 'application/json' } : {}),
      ...(typeof body === 'string' ? { 'Content-Type': 'application/jsonl' } : {}),
      ...(isGatedApiPath(path) && !('Authorization' in headers) ? { Authorization: `Bearer ${dashToken}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const raw = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(raw); } catch { /* jsonl output */ }
  return { status: res.status, body: json, headers: res.headers, raw };
}

const auth = () => ({ Authorization: `Bearer ${getUnifiedApiKey()}` });

// Every groq completion answers with the same content, so an item's result is
// recognizable and the provider-call counter proves items were really executed
// through the same path as a live request.
function mockGroq() {
  const counter = { calls: 0 };
  // Everything that is not an upstream provider call goes to the real fetch:
  // this suite's own HTTP helper talks to the app through it.
  const origFetch = global.fetch;
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (!urlStr.includes('api.groq.com/openai/v1/chat/completions')) {
      return origFetch(url as any, init as any) as any;
    }
    counter.calls++;
    const reqBody = JSON.parse(String((init as RequestInit).body));
    return new Response(JSON.stringify({
      id: 'chatcmpl-batch',
      object: 'chat.completion',
      created: 1,
      model: 'openai/gpt-oss-120b',
      choices: [{ index: 0, message: { role: 'assistant', content: `answer to ${reqBody.messages[0].content}` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }) as any;
  });
  return counter;
}

describe('batch api', () => {
  describe('JSONL validation', () => {
    it('accepts well-formed lines and skips blanks', () => {
      const items = parseBatchJsonl([
        JSON.stringify({ custom_id: 'a', method: 'POST', url: BATCH_ENDPOINT, body: { messages: [{ role: 'user', content: 'hi' }] } }),
        '',
        JSON.stringify({ custom_id: 'b', body: { messages: [{ role: 'user', content: 'yo' }] } }),
      ].join('\n'));
      expect(items.map(i => i.custom_id)).toEqual(['a', 'b']);
    });

    it.each([
      { line: 'not json', code: 'invalid_json_line' },
      { line: JSON.stringify({ body: { messages: [] } }), code: 'missing_custom_id' },
      { line: JSON.stringify({ custom_id: 'x', url: '/v1/embeddings', body: { messages: [] } }), code: 'unsupported_url' },
      { line: JSON.stringify({ custom_id: 'x', body: {} }), code: 'invalid_body' },
    ])('rejects a malformed line with %s', ({ line, code }) => {
      try {
        parseBatchJsonl(line);
        throw new Error('expected a validation error');
      } catch (err) {
        expect(err).toBeInstanceOf(BatchValidationError);
        expect((err as BatchValidationError).code).toBe(code);
      }
    });

    it('rejects duplicate custom_ids and empty files', () => {
      const dup = [
        JSON.stringify({ custom_id: 'same', body: { messages: [{ role: 'user', content: 'a' }] } }),
        JSON.stringify({ custom_id: 'same', body: { messages: [{ role: 'user', content: 'b' }] } }),
      ].join('\n');
      expect(() => parseBatchJsonl(dup)).toThrow(/repeats custom_id/);
      expect(() => parseBatchJsonl('\n\n')).toThrow(/contains no requests/);
    });
  });

  describe('over HTTP', () => {
    let app: Express;

    beforeAll(() => {
      process.env.ENCRYPTION_KEY = '0'.repeat(64);
      initDb(':memory:');
      app = createApp();
      dashToken = mintDashboardToken();
    });

    beforeEach(async () => {
      const db = getDb();
      db.prepare('DELETE FROM api_keys').run();
      db.prepare('DELETE FROM batch_items').run();
      db.prepare('DELETE FROM batch_jobs').run();
      db.prepare('DELETE FROM requests').run();
      db.prepare('DELETE FROM rate_limit_usage').run();
      const addKey = await request(app, 'POST', '/api/keys', { platform: 'groq', key: 'gsk_batch_test', label: 'batch' });
      expect(addKey.status).toBe(201);
    });

    // mockGroq() replaces global.fetch, and this suite's own HTTP helper uses
    // it to reach the app — so the mock has to go before the next test's setup.
    afterEach(() => { vi.restoreAllMocks(); });

    async function waitForJob(id: string, timeoutMs = 5_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const res = await request(app, 'GET', `/v1/batches/${id}`, undefined, auth());
        if (['completed', 'failed', 'cancelled'].includes(res.body?.status)) return res.body;
        if (Date.now() > deadline) throw new Error(`batch ${id} stuck in ${res.body?.status}`);
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }

    it('requires the unified API key', async () => {
      const res = await request(app, 'POST', '/v1/batches', { requests: [] });
      expect(res.status).toBe(401);
    });

    it('drains a JSONL upload and serves the output file', async () => {
      const counter = mockGroq();
      const jsonl = [
        { custom_id: 'one', method: 'POST', url: BATCH_ENDPOINT, body: { model: 'auto', messages: [{ role: 'user', content: 'first' }] } },
        { custom_id: 'two', method: 'POST', url: BATCH_ENDPOINT, body: { model: 'auto', messages: [{ role: 'user', content: 'second' }] } },
      ].map(line => JSON.stringify(line)).join('\n');

      const created = await request(app, 'POST', '/v1/batches', jsonl, auth());
      expect(created.status).toBe(200);
      expect(created.body.object).toBe('batch');
      expect(created.body.request_counts).toEqual({ total: 2, completed: 0, failed: 0 });

      const done = await waitForJob(created.body.id);
      expect(done.status).toBe('completed');
      expect(done.request_counts).toEqual({ total: 2, completed: 2, failed: 0 });
      expect(counter.calls).toBe(2);

      const output = await request(app, 'GET', `/v1/batches/${created.body.id}/output`, undefined, auth());
      expect(output.status).toBe(200);
      const lines = output.raw.trim().split('\n').map(line => JSON.parse(line));
      expect(lines.map((l: any) => l.custom_id)).toEqual(['one', 'two']);
      expect(lines[0].response.body.choices[0].message.content).toBe('answer to first');
      expect(lines[0].response.body.model).toContain('groq/');
      expect(lines[0].response.status_code).toBe(200);
    });

    it('accepts the JSON`requests` shape with the same validation', async () => {
      mockGroq();
      const created = await request(app, 'POST', '/v1/batches', {
        requests: [{ custom_id: 'only', body: { messages: [{ role: 'user', content: 'json shape' }] } }],
      }, auth());
      expect(created.status).toBe(200);
      const done = await waitForJob(created.body.id);
      expect(done.request_counts.completed).toBe(1);
    });

    it('refuses an unsupported endpoint and a duplicate custom_id', async () => {
      const badEndpoint = await request(app, 'POST', '/v1/batches', {
        endpoint: '/v1/embeddings',
        requests: [{ custom_id: 'a', body: { messages: [{ role: 'user', content: 'x' }] } }],
      }, auth());
      expect(badEndpoint.status).toBe(400);

      const dup = await request(app, 'POST', '/v1/batches', {
        requests: [
          { custom_id: 'dup', body: { messages: [{ role: 'user', content: 'x' }] } },
          { custom_id: 'dup', body: { messages: [{ role: 'user', content: 'y' }] } },
        ],
      }, auth());
      expect(dup.status).toBe(400);
      expect(dup.body.error.code).toBe('duplicate_custom_id');
    });

    it('cancels a job mid-drain and stops queued items', async () => {
      // Hold the upstream call open so the cancel lands while the item is
      // genuinely in flight; otherwise a fast mock lets the job finish first
      // and the test would prove nothing.
      let release: () => void = () => undefined;
      const held = new Promise<void>(resolve => { release = resolve; });
      const origFetch = global.fetch;
      vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
        const urlStr = typeof url === 'string' ? url : url.toString();
        if (!urlStr.includes('api.groq.com')) return origFetch(url as any, init as any) as any;
        await held;
        return new Response(JSON.stringify({
          id: 'chatcmpl-slow',
          object: 'chat.completion',
          created: 1,
          model: 'openai/gpt-oss-120b',
          choices: [{ index: 0, message: { role: 'assistant', content: 'late' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }) as any;
      });

      const created = await request(app, 'POST', '/v1/batches', {
        requests: [
          { custom_id: 'running', body: { messages: [{ role: 'user', content: 'slow' }] } },
          { custom_id: 'queued', body: { messages: [{ role: 'user', content: 'never' }] } },
        ],
      }, auth());
      expect(created.status).toBe(200);

      // Let the drain pick the first item up before cancelling.
      for (let i = 0; i < 100 && (await request(app, 'GET', `/v1/batches/${created.body.id}`, undefined, auth())).body.status !== 'in_progress'; i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const cancelled = await request(app, 'POST', `/v1/batches/${created.body.id}/cancel`, undefined, auth());
      expect(cancelled.status).toBe(200);
      expect(cancelled.body.status).toBe('cancelled');

      release();
      const job = await waitForJob(created.body.id);
      expect(job.status).toBe('cancelled');
      // The queued item must never be attempted, and a cancelled job must not
      // report itself as completed even after the in-flight item lands.
      expect(job.request_counts.total).toBe(2);
      expect(job.request_counts.completed + job.request_counts.failed).toBeLessThanOrEqual(1);
    });

    it('404s an unknown batch and lists created jobs', async () => {
      const missing = await request(app, 'GET', '/v1/batches/batch_nope', undefined, auth());
      expect(missing.status).toBe(404);
      expect(missing.body.error.code).toBe('batch_not_found');

      mockGroq();
      const created = await request(app, 'POST', '/v1/batches', {
        requests: [{ custom_id: 'listed', body: { messages: [{ role: 'user', content: 'list me' }] } }],
      }, auth());
      await waitForJob(created.body.id);
      const list = await request(app, 'GET', '/v1/batches', undefined, auth());
      expect(list.status).toBe(200);
      expect(list.body.object).toBe('list');
      expect(list.body.data.map((j: any) => j.id)).toContain(created.body.id);
    });
  });
});

// Scheduler knobs (B8). The queue is sequential by default; the operator can
// widen it, and both numbers are clamped so a fat-fingered env var cannot
// either hammer every provider or stall a batch forever.
describe('batch scheduler limits', () => {
  const originalConcurrency = process.env.BATCH_CONCURRENCY;
  const originalTimeout = process.env.BATCH_ITEM_TIMEOUT_MS;
  afterEach(() => {
    if (originalConcurrency === undefined) delete process.env.BATCH_CONCURRENCY;
    else process.env.BATCH_CONCURRENCY = originalConcurrency;
    if (originalTimeout === undefined) delete process.env.BATCH_ITEM_TIMEOUT_MS;
    else process.env.BATCH_ITEM_TIMEOUT_MS = originalTimeout;
  });

  it('runs one item at a time unless BATCH_CONCURRENCY says otherwise', () => {
    delete process.env.BATCH_CONCURRENCY;
    expect(batchConcurrency()).toBe(1);
    process.env.BATCH_CONCURRENCY = '3';
    expect(batchConcurrency()).toBe(3);
    process.env.BATCH_CONCURRENCY = '64';
    expect(batchConcurrency()).toBe(8);
    process.env.BATCH_CONCURRENCY = '0';
    expect(batchConcurrency()).toBe(1);
    process.env.BATCH_CONCURRENCY = 'two';
    expect(batchConcurrency()).toBe(1);
    // A boolean env var is the classic footgun: 'true' must not become NaN.
    process.env.BATCH_CONCURRENCY = 'true';
    expect(batchConcurrency()).toBe(1);
  });

  it('defaults the per-item deadline to ten minutes and floors it at 5s', () => {
    delete process.env.BATCH_ITEM_TIMEOUT_MS;
    expect(batchItemTimeoutMs()).toBe(10 * 60_000);
    process.env.BATCH_ITEM_TIMEOUT_MS = '1000';
    expect(batchItemTimeoutMs()).toBe(5_000);
    process.env.BATCH_ITEM_TIMEOUT_MS = '120000';
    expect(batchItemTimeoutMs()).toBe(120_000);
  });
});
