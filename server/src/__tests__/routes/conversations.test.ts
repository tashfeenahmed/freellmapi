import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { createHash } from 'node:crypto';
import { MAX_MESSAGES_BYTES } from '../../routes/conversations.js';
import { MAX_ATTACHMENT_BYTES } from '../../services/playground-attachments.js';

// Playground conversation storage: the sidebar's list/load/save/delete surface.
// Same in-memory DB + minted dashboard session as the other admin route suites.

async function request(
  app: Express,
  method: string,
  path: string,
  opts: { body?: unknown; token?: string } = {},
) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const body = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body };
}

// Raw GET for the attachment route: the body is image bytes, not JSON.
async function rawGet(app: Express, path: string, token?: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  server.close();
  return { status: res.status, headers: res.headers, bytes };
}

const PNG_BYTES = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const PNG_URI = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
const PNG_SHA = createHash('sha256').update(PNG_BYTES).digest('hex');
const PNG_REF = `attachment:${PNG_SHA}`;
const JPEG_BYTES = Buffer.from('ffd8ffe000104a46494600010100', 'hex');
const JPEG_URI = `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`;

function attachmentCount(): number {
  return (getDb().prepare('SELECT COUNT(*) AS c FROM playground_attachments').get() as { c: number }).c;
}

const USER_TURN = { role: 'user', content: 'hi' };
const ASSISTANT_TURN = {
  role: 'assistant',
  content: 'hello',
  reasoning: 'thinking about it',
  meta: {
    platform: 'groq',
    model: 'llama-3.3-70b',
    latency: 812,
    fallbackAttempts: 1,
    fusionPanel: [{ platform: 'groq', model: 'a', status: 'ok', content: 'A' }],
    fusionJudge: { platform: 'cerebras', model: 'j' },
    webSearch: { engine: 'tavily-search', latency: 420, sources: [{ title: 'T', url: 'https://t' }] },
  },
};

describe('playground conversations', () => {
  let app: Express;
  let dashToken: string;
  let unifiedKey: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    unifiedKey = getUnifiedApiKey();
    dashToken = mintDashboardToken('conversations@example.com');
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM playground_conversations').run();
    getDb().prepare('DELETE FROM playground_attachments').run();
  });

  async function create(body: unknown = {}) {
    const res = await request(app, 'POST', '/api/conversations', { token: dashToken, body });
    expect(res.status).toBe(201);
    return res.body;
  }

  describe('CRUD', () => {
    it('creates an empty conversation and hands back its id', async () => {
      const created = await create();
      expect(created.id).toBeGreaterThan(0);
      expect(created.title).toBe('');
      expect(created.messages).toEqual([]);
      expect(created.model).toBeNull();
      expect(created.systemPrompt).toBeNull();
      expect(created.createdAt).toBeGreaterThan(0);
      expect(created.updatedAt).toBe(created.createdAt);
    });

    it('creates a conversation with its opening state in one call', async () => {
      const created = await create({
        title: 'First question',
        messages: [USER_TURN],
        model: 'fusion',
        systemPrompt: 'be terse',
      });
      const fetched = await request(app, 'GET', `/api/conversations/${created.id}`, { token: dashToken });
      expect(fetched.status).toBe(200);
      expect(fetched.body).toMatchObject({
        title: 'First question',
        model: 'fusion',
        systemPrompt: 'be terse',
      });
      expect(fetched.body.messages).toEqual([USER_TURN]);
    });

    it('round-trips routing meta, reasoning and error bubbles verbatim', async () => {
      const messages = [
        USER_TURN,
        ASSISTANT_TURN,
        { role: 'assistant', content: 'boom', isError: true },
      ];
      const created = await create({ messages });
      const fetched = await request(app, 'GET', `/api/conversations/${created.id}`, { token: dashToken });
      expect(fetched.body.messages).toEqual(messages);
    });

    it('drops the transient streaming flag — a stored message is finished', async () => {
      const created = await create({ messages: [{ role: 'assistant', content: 'half', streaming: true }] });
      expect(created.messages[0]).toEqual({ role: 'assistant', content: 'half' });
    });

    it('lists summaries without message bodies, newest first', async () => {
      const older = await create({ title: 'older', messages: [USER_TURN] });
      const newer = await create({ title: 'newer', messages: [USER_TURN, ASSISTANT_TURN] });
      // Same-millisecond creates are entirely possible in-memory; the id
      // tiebreaker is what makes the order deterministic.
      const list = await request(app, 'GET', '/api/conversations', { token: dashToken });

      expect(list.status).toBe(200);
      expect(list.body.map((c: any) => c.id)).toEqual([newer.id, older.id]);
      expect(list.body[0]).toMatchObject({ title: 'newer', messageCount: 2 });
      expect(list.body[1]).toMatchObject({ title: 'older', messageCount: 1 });
      // No transcript crosses the wire on the list endpoint.
      expect(JSON.stringify(list.body)).not.toContain('hello');
      for (const summary of list.body) expect(summary.messages).toBeUndefined();
    });

    it('a PUT replaces the transcript and bumps updatedAt', async () => {
      const created = await create({ title: 'draft', messages: [USER_TURN] });
      const saved = await request(app, 'PUT', `/api/conversations/${created.id}`, {
        token: dashToken,
        body: { title: 'answered', messages: [USER_TURN, ASSISTANT_TURN], model: 'auto', systemPrompt: 'be terse' },
      });

      expect(saved.status).toBe(200);
      expect(saved.body.title).toBe('answered');
      expect(saved.body.messages).toHaveLength(2);
      expect(saved.body.model).toBe('auto');
      expect(saved.body.systemPrompt).toBe('be terse');
      expect(saved.body.updatedAt).toBeGreaterThanOrEqual(created.updatedAt);
      // createdAt is immutable — it orders nothing, but it dates the row.
      expect(saved.body.createdAt).toBe(created.createdAt);
    });

    it('a PUT that omits a field leaves it untouched (rename does not resend the transcript)', async () => {
      const created = await create({ messages: [USER_TURN, ASSISTANT_TURN], model: 'auto', systemPrompt: 'sp' });
      const renamed = await request(app, 'PUT', `/api/conversations/${created.id}`, {
        token: dashToken, body: { title: 'My chat' },
      });

      expect(renamed.status).toBe(200);
      expect(renamed.body.title).toBe('My chat');
      expect(renamed.body.messages).toHaveLength(2);
      expect(renamed.body.model).toBe('auto');
      expect(renamed.body.systemPrompt).toBe('sp');
    });

    it('null clears the model and system prompt', async () => {
      const created = await create({ model: 'auto', systemPrompt: 'sp' });
      const cleared = await request(app, 'PUT', `/api/conversations/${created.id}`, {
        token: dashToken, body: { model: null, systemPrompt: null },
      });
      expect(cleared.body.model).toBeNull();
      expect(cleared.body.systemPrompt).toBeNull();
    });

    it('deletes a conversation and 404s afterwards', async () => {
      const created = await create({ messages: [USER_TURN] });
      const del = await request(app, 'DELETE', `/api/conversations/${created.id}`, { token: dashToken });
      expect(del.status).toBe(200);
      expect(del.body).toEqual({ success: true });

      expect((await request(app, 'GET', `/api/conversations/${created.id}`, { token: dashToken })).status).toBe(404);
      expect((await request(app, 'DELETE', `/api/conversations/${created.id}`, { token: dashToken })).status).toBe(404);
      expect((await request(app, 'PUT', `/api/conversations/${created.id}`, {
        token: dashToken, body: { title: 'gone' },
      })).status).toBe(404);
    });
  });

  describe('validation', () => {
    it('rejects a non-numeric id with 400, not 404', async () => {
      const { status } = await request(app, 'GET', '/api/conversations/not-an-id', { token: dashToken });
      expect(status).toBe(400);
    });

    it('rejects a malformed transcript', async () => {
      for (const messages of [
        [{ role: 'system', content: 'nope' }],
        [{ role: 'user' }],
        [{ role: 'user', content: 42 }],
        'not-an-array',
      ]) {
        const { status } = await request(app, 'POST', '/api/conversations', {
          token: dashToken, body: { messages },
        });
        expect(status, JSON.stringify(messages)).toBe(400);
      }
    });

    it('rejects unknown top-level fields', async () => {
      const { status } = await request(app, 'POST', '/api/conversations', {
        token: dashToken, body: { nope: true },
      });
      expect(status).toBe(400);
    });

    it('413s an oversized transcript with a clear error instead of truncating', async () => {
      const messages = [{ role: 'user', content: 'x'.repeat(MAX_MESSAGES_BYTES + 1024) }];
      const created = await create({ messages: [USER_TURN] });

      const post = await request(app, 'POST', '/api/conversations', { token: dashToken, body: { messages } });
      expect(post.status).toBe(413);
      expect(post.body.error.type).toBe('conversation_too_large');
      expect(post.body.error.message).toMatch(/too large/i);

      const put = await request(app, 'PUT', `/api/conversations/${created.id}`, { token: dashToken, body: { messages } });
      expect(put.status).toBe(413);

      // The refused write left the stored conversation exactly as it was.
      const fetched = await request(app, 'GET', `/api/conversations/${created.id}`, { token: dashToken });
      expect(fetched.body.messages).toEqual([USER_TURN]);
    });

    it('accepts a transcript just under the cap', async () => {
      // JSON overhead around the one message is ~40 bytes; stay clear of it.
      const messages = [{ role: 'user', content: 'x'.repeat(MAX_MESSAGES_BYTES - 1024) }];
      const { status } = await request(app, 'POST', '/api/conversations', { token: dashToken, body: { messages } });
      expect(status).toBe(201);
    });
  });

  describe('image attachments (#2383)', () => {
    it('moves an inline image into its own table and stores a reference', async () => {
      const created = await create({ messages: [{ ...USER_TURN, images: [PNG_URI] }] });
      expect(created.messages[0].images).toEqual([PNG_REF]);
      const stored = getDb().prepare('SELECT messages_json FROM playground_conversations WHERE id = ?')
        .get(created.id) as { messages_json: string };
      expect(stored.messages_json).not.toContain('base64');
      expect(getDb().prepare('SELECT mime, size FROM playground_attachments WHERE sha256 = ?').get(PNG_SHA))
        .toEqual({ mime: 'image/png', size: PNG_BYTES.length });
    });

    it('stores the same image once, across messages and conversations', async () => {
      await create({ messages: [{ ...USER_TURN, images: [PNG_URI, JPEG_URI] }, { ...USER_TURN, images: [PNG_URI] }] });
      await create({ messages: [{ ...USER_TURN, images: [PNG_URI] }] });
      expect(attachmentCount()).toBe(2);
    });

    it('keeps a stored reference the client sends back, so a later save stays small', async () => {
      const created = await create({ messages: [{ ...USER_TURN, images: [PNG_URI] }] });
      const put = await request(app, 'PUT', `/api/conversations/${created.id}`, {
        token: dashToken,
        body: { messages: [{ ...USER_TURN, images: [PNG_REF] }, ASSISTANT_TURN, { role: 'user', content: 'again', images: [JPEG_URI] }] },
      });
      expect(put.status).toBe(200);
      expect(put.body.messages[0].images).toEqual([PNG_REF]);
      expect(put.body.messages[2].images[0]).toMatch(/^attachment:[0-9a-f]{64}$/);
      expect(attachmentCount()).toBe(2);
    });

    it('400s an unknown reference and leaves the conversation untouched', async () => {
      const created = await create({ messages: [USER_TURN] });
      const unknown = `attachment:${'a'.repeat(64)}`;
      const put = await request(app, 'PUT', `/api/conversations/${created.id}`, {
        token: dashToken, body: { messages: [{ ...USER_TURN, images: [unknown] }] },
      });
      expect(put.status).toBe(400);
      const post = await request(app, 'POST', '/api/conversations', {
        token: dashToken, body: { messages: [{ ...USER_TURN, images: [unknown] }] },
      });
      expect(post.status).toBe(400);
      const fetched = await request(app, 'GET', `/api/conversations/${created.id}`, { token: dashToken });
      expect(fetched.body.messages).toEqual([USER_TURN]);
    });

    it('400s anything that is neither an image data URI nor a reference', async () => {
      for (const image of ['https://example.com/a.png', 'data:text/html;base64,PGI+', 'attachment:xyz', 'data:image/png,raw']) {
        const res = await request(app, 'POST', '/api/conversations', {
          token: dashToken, body: { messages: [{ ...USER_TURN, images: [image] }] },
        });
        expect(res.status, image).toBe(400);
      }
      expect(attachmentCount()).toBe(0);
    });

    it('413s a single image over the per-image cap and stores nothing', async () => {
      const big = `data:image/png;base64,${Buffer.alloc(MAX_ATTACHMENT_BYTES + 1).toString('base64')}`;
      const res = await request(app, 'POST', '/api/conversations', {
        token: dashToken, body: { messages: [{ ...USER_TURN, images: [PNG_URI] }, { ...USER_TURN, images: [big] }] },
      });
      expect(res.status).toBe(413);
      // The refused save rolled back the image it had already stored.
      expect(attachmentCount()).toBe(0);
    });

    it('saves a chat with many large screenshots, well past the old 2 MiB cap', async () => {
      const screenshots = Array.from({ length: 6 }, (_, i) => {
        const bytes = Buffer.alloc(MAX_ATTACHMENT_BYTES - 10, i + 1);
        return `data:image/jpeg;base64,${bytes.toString('base64')}`;
      });
      const created = await create({ messages: screenshots.map(uri => ({ ...USER_TURN, images: [uri] })) });
      expect(created.messages).toHaveLength(6);
      expect(attachmentCount()).toBe(6);
      const stored = getDb().prepare('SELECT length(messages_json) AS n FROM playground_conversations WHERE id = ?')
        .get(created.id) as { n: number };
      expect(stored.n).toBeLessThan(2000);
    });

    it('serves the stored bytes with their type and a long immutable cache', async () => {
      await create({ messages: [{ ...USER_TURN, images: [PNG_URI] }] });
      const res = await rawGet(app, `/api/conversations/attachments/${PNG_SHA}`, dashToken);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      expect(res.headers.get('cache-control')).toMatch(/immutable/);
      expect(res.bytes.equals(PNG_BYTES)).toBe(true);
    });

    it('404s an unknown attachment and 400s a malformed id', async () => {
      expect((await rawGet(app, `/api/conversations/attachments/${'b'.repeat(64)}`, dashToken)).status).toBe(404);
      expect((await rawGet(app, '/api/conversations/attachments/not-a-hash', dashToken)).status).toBe(400);
    });

    it('the attachment route needs a dashboard session', async () => {
      await create({ messages: [{ ...USER_TURN, images: [PNG_URI] }] });
      expect((await rawGet(app, `/api/conversations/attachments/${PNG_SHA}`)).status).toBe(401);
      expect((await rawGet(app, `/api/conversations/attachments/${PNG_SHA}`, unifiedKey)).status).toBe(401);
    });

    it('deleting a conversation removes images no other conversation uses', async () => {
      const a = await create({ messages: [{ ...USER_TURN, images: [PNG_URI, JPEG_URI] }] });
      const b = await create({ messages: [{ ...USER_TURN, images: [PNG_URI] }] });
      expect(attachmentCount()).toBe(2);

      await request(app, 'DELETE', `/api/conversations/${a.id}`, { token: dashToken });
      // The PNG is still in conversation b; the JPEG only lived in a.
      expect(getDb().prepare('SELECT sha256 FROM playground_attachments').all()).toEqual([{ sha256: PNG_SHA }]);

      await request(app, 'DELETE', `/api/conversations/${b.id}`, { token: dashToken });
      expect(attachmentCount()).toBe(0);
    });
  });

  describe('auth', () => {
    it('requires a dashboard session on every method', async () => {
      const created = await create();
      for (const [method, path, body] of [
        ['GET', '/api/conversations', undefined],
        ['GET', `/api/conversations/${created.id}`, undefined],
        ['POST', '/api/conversations', {}],
        ['PUT', `/api/conversations/${created.id}`, { title: 'x' }],
        ['DELETE', `/api/conversations/${created.id}`, undefined],
      ] as const) {
        const { status } = await request(app, method, path, { body });
        expect(status, `${method} ${path} unauthenticated`).toBe(401);
      }
      // Still there: none of the unauthenticated calls took effect.
      expect((await request(app, 'GET', `/api/conversations/${created.id}`, { token: dashToken })).status).toBe(200);
    });

    it('the unified /v1 key does not open the conversations API', async () => {
      const { status } = await request(app, 'GET', '/api/conversations', { token: unifiedKey });
      expect(status).toBe(401);
    });
  });

  // The Playground used to drop a refused save into console.error, so a
  // conversation the server would not store simply vanished on the next
  // reload with nothing said. The page now renders a banner keyed off the
  // machine-readable code below, which makes these the contract for it.
  describe('refused saves are reported, not silent', () => {
    // Mirrors client/src/lib/attachments.ts. Images are persisted as base64
    // data URIs, so these are the bytes a transcript actually costs.
    const MAX_IMAGE_BYTES = 1_200_000;
    const MAX_TOTAL_IMAGE_BYTES = 3_000_000;
    const base64Chars = (decodedBytes: number) => Math.ceil(decodedBytes / 3) * 4;
    const dataUri = (decodedBytes: number) => `data:image/png;base64,${'A'.repeat(base64Chars(decodedBytes))}`;

    it('the 413 carries the code and the real numbers the page shows', async () => {
      const created = await create({ messages: [USER_TURN] });
      const oversized = [{ role: 'user', content: 'x'.repeat(MAX_MESSAGES_BYTES + 1024) }];

      const put = await request(app, 'PUT', `/api/conversations/${created.id}`, {
        token: dashToken, body: { messages: oversized },
      });
      expect(put.status).toBe(413);
      // The client branches on `type`, and renders `message` verbatim — so the
      // message has to name the size and the cap on its own.
      expect(put.body.error.type).toBe('conversation_too_large');
      expect(put.body.error.message).toMatch(/\d+ KB/);
      expect(put.body.error.message).toContain(`${Math.round(MAX_MESSAGES_BYTES / 1024)} KB`);
    });

    it('a refused save never leaves a partially written row', async () => {
      const created = await create({ messages: [USER_TURN], title: 'keep me' });
      const oversized = [{ role: 'user', content: 'x'.repeat(MAX_MESSAGES_BYTES + 1024) }];

      // A full upsert: title, model and system prompt ride along with the
      // transcript, and none of them may land when the transcript is refused.
      const put = await request(app, 'PUT', `/api/conversations/${created.id}`, {
        token: dashToken,
        body: { messages: oversized, title: 'overwritten', model: 'other', systemPrompt: 'new' },
      });
      expect(put.status).toBe(413);

      const fetched = await request(app, 'GET', `/api/conversations/${created.id}`, { token: dashToken });
      expect(fetched.body.messages).toEqual([USER_TURN]);
      expect(fetched.body.title).toBe('keep me');
    });

    it('the per-image cap the composer enforces is the one storage enforces', async () => {
      // These two ceilings are declared apart — client/src/lib/attachments.ts
      // and services/playground-attachments.ts — and the pair around them had
      // crossed once already: the composer accepted a message the save then
      // refused, with nothing on screen to say so. #2383 took images out of the
      // transcript, so totals no longer meet the save cap at all, but the
      // per-image ceilings still have to agree, or the composer goes on
      // promising a save that cannot happen.
      expect(MAX_IMAGE_BYTES).toBe(MAX_ATTACHMENT_BYTES);

      // A full composer-load — the total the page allows, in images each at or
      // under the per-image cap — now saves, because the stored transcript
      // keeps references rather than base64 and costs bytes in the hundreds.
      const images = [dataUri(MAX_IMAGE_BYTES), dataUri(MAX_IMAGE_BYTES - 1), dataUri(600_000)];
      expect(images.reduce((sum, u) => sum + u.length, 0)).toBeGreaterThan(base64Chars(MAX_TOTAL_IMAGE_BYTES) - 1);

      const { status, body } = await request(app, 'POST', '/api/conversations', {
        token: dashToken,
        body: { messages: [{ role: 'user', content: 'what is this?', images }] },
      });
      expect(status).toBe(201);
      for (const stored of body.messages[0].images) {
        expect(stored).toMatch(/^attachment:[0-9a-f]{64}$/);
      }
      expect(JSON.stringify(body.messages).length).toBeLessThan(MAX_MESSAGES_BYTES / 100);
    });
  });
});
