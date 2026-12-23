import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { getDb } from '../db/index.js';
import {
  AttachmentError,
  deleteOrphanAttachments,
  externaliseImages,
  getAttachment,
  isSha256,
} from '../services/playground-attachments.js';

// Playground conversation storage, mounted under /api/conversations behind the
// dashboard session gate like every other admin route. The Playground page is
// the only client: it lists conversations in its sidebar (summaries, no
// bodies), loads one when you switch to it, and PUTs the whole transcript back
// after each completed exchange.
//
// The transcript is stored as the client's own ChatMessage[] — `meta` routing
// info and `reasoning` included — so a restored conversation renders exactly
// like the live one. Validation is therefore shape-checking, not
// normalisation: unknown keys are stripped, everything the page draws survives.
//
// The one exception is images (#2383): an inline data URI is moved into
// playground_attachments on write and replaced with "attachment:<sha256>", so
// the transcript stays text. The page fetches the bytes from
// GET /attachments/:sha and sends the reference back on later saves.

export const conversationsRouter = Router();

const MAX_TITLE_LEN = 200;
// A stored transcript is text only: images are references (see above). 20 MB of
// serialised JSON is far more than any readable chat, reasoning traces and
// pasted files included. Over that we refuse the write rather than silently
// truncating someone's history.
export const MAX_MESSAGES_BYTES = 20 * 1024 * 1024;

// The request body of a save may still carry new images inline (each up to
// MAX_ATTACHMENT_BYTES, base64-encoded) next to the transcript, so this route
// parses JSON with a larger ceiling than the 10 MB admin default (app.ts).
export const CONVERSATION_BODY_LIMIT = '50mb';

// Mirrors the client's ChatMessage. Kept permissive on `content` (an empty
// assistant bubble is legitimate mid-fusion) and strict on `role`, which is the
// one field the renderer branches on.
const metaSchema = z.object({
  platform: z.string().optional(),
  model: z.string().optional(),
  latency: z.number().optional(),
  fallbackAttempts: z.number().optional(),
  fusionPanel: z.array(z.object({
    platform: z.string(),
    model: z.string(),
    status: z.enum(['ok', 'failed', 'aborted']).optional(),
    content: z.string().optional(),
    error: z.string().optional(),
  })).optional(),
  fusionJudge: z.object({ platform: z.string(), model: z.string() }).nullable().optional(),
  // Playground "Search the web" (#1174): the engine that ran and the sources
  // shown under the answer, so a reloaded chat keeps its citations.
  webSearch: z.object({
    engine: z.string().max(200).optional(),
    latency: z.number().optional(),
    sources: z.array(z.object({ title: z.string().max(1000), url: z.string().max(4000) })).max(50).optional(),
  }).optional(),
});

const messageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string(),
  images: z.array(z.string()).optional(),
  isError: z.boolean().optional(),
  reasoning: z.string().optional(),
  meta: metaSchema.optional(),
});
// `streaming: true` is deliberately absent above (and so stripped): a stored
// message is finished by definition, and persisting the flag would restore a
// transcript stuck mid-answer.

const messagesSchema = z.array(messageSchema);

// 'auto', 'fusion', or a canonical model id — whatever the picker held. Not
// enumerated: the catalog changes under us, and a conversation pinned to a
// model that has since gone away should still load.
const modelSchema = z.string().max(200).nullable();
const systemPromptSchema = z.string().max(32_000).nullable();

const createSchema = z.object({
  title: z.string().max(MAX_TITLE_LEN).optional(),
  messages: messagesSchema.optional(),
  model: modelSchema.optional(),
  systemPrompt: systemPromptSchema.optional(),
}).strict();

// PUT is a full upsert of the mutable state: every field the page owns, written
// in one statement. Fields left out keep their stored value, so a rename does
// not have to re-send the transcript (and cannot race one away).
const updateSchema = z.object({
  title: z.string().max(MAX_TITLE_LEN).optional(),
  messages: messagesSchema.optional(),
  model: modelSchema.optional(),
  systemPrompt: systemPromptSchema.optional(),
}).strict();

interface ConversationRow {
  id: number;
  title: string;
  messages_json: string;
  model: string | null;
  system_prompt: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

interface SummaryRow {
  id: number;
  title: string;
  model: string | null;
  message_count: number | null;
  created_at_ms: number;
  updated_at_ms: number;
}

function toJson(row: ConversationRow) {
  return {
    id: row.id,
    title: row.title,
    // Stored JSON is only ever written from a validated array, so a parse
    // failure means the row was corrupted outside this router: hand back an
    // empty transcript rather than 500-ing the whole sidebar.
    messages: parseMessages(row.messages_json),
    model: row.model,
    systemPrompt: row.system_prompt,
    createdAt: row.created_at_ms,
    updatedAt: row.updated_at_ms,
  };
}

function parseMessages(json: string): unknown[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function getConversation(id: number): ConversationRow | undefined {
  return getDb()
    .prepare('SELECT * FROM playground_conversations WHERE id = ?')
    .get(id) as ConversationRow | undefined;
}

function parseId(req: Request, res: Response): number | null {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: { message: 'Invalid conversation id' } });
    return null;
  }
  return id;
}

// Thrown inside a write transaction once the response has already been sent
// (a refused transcript), so the transaction rolls back any images it stored.
const ABORT = Symbol('abort');

function runOrAbort<T>(tx: () => T): T | null {
  try {
    return tx();
  } catch (err) {
    if (err === ABORT) return null;
    throw err;
  }
}

function notFound(res: Response): void {
  res.status(404).json({ error: { message: 'Conversation not found' } });
}

/**
 * Move inline images into playground_attachments, then serialise the
 * transcript, refusing anything past the storage cap. Returns null after
 * answering with a 400/413 so callers can `return` on it. Run inside the
 * transaction that writes the row, so a refused save stores no images.
 */
function serialiseMessages(messages: { images?: string[] }[], res: Response): string | null {
  let stored: unknown[];
  try {
    stored = externaliseImages(getDb(), messages);
  } catch (err) {
    if (!(err instanceof AttachmentError)) throw err;
    res.status(err.status).json({ error: { message: err.message, type: 'invalid_attachment' } });
    return null;
  }
  const json = JSON.stringify(stored);
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > MAX_MESSAGES_BYTES) {
    res.status(413).json({
      error: {
        message:
          `Conversation is too large to save (${Math.round(bytes / 1024)} KB; the limit is ` +
          `${Math.round(MAX_MESSAGES_BYTES / 1024)} KB). Start a new conversation to keep going.`,
        type: 'conversation_too_large',
      },
    });
    return null;
  }
  return json;
}

// Summaries for the sidebar: no message bodies cross the wire, so the list stays
// small no matter how long the conversations are. json_array_length reads the
// count straight out of the stored blob (SQLite's JSON1, present in both the
// better-sqlite3 and node:sqlite drivers) instead of parsing every transcript.
conversationsRouter.get('/', (_req: Request, res: Response) => {
  const rows = getDb().prepare(`
    SELECT id,
           title,
           model,
           json_array_length(messages_json) AS message_count,
           created_at_ms,
           updated_at_ms
      FROM playground_conversations
     ORDER BY updated_at_ms DESC, id DESC
  `).all() as SummaryRow[];
  res.json(rows.map(row => ({
    id: row.id,
    title: row.title,
    model: row.model,
    messageCount: row.message_count ?? 0,
    createdAt: row.created_at_ms,
    updatedAt: row.updated_at_ms,
  })));
});

// One stored image, by the sha256 its reference carries. Content-addressed, so
// the bytes behind a URL never change: cache it for good.
conversationsRouter.get('/attachments/:sha', (req: Request, res: Response) => {
  const sha = String(req.params.sha);
  if (!isSha256(sha)) {
    res.status(400).json({ error: { message: 'Invalid attachment id' } });
    return;
  }
  const attachment = getAttachment(getDb(), sha);
  if (!attachment) {
    res.status(404).json({ error: { message: 'Attachment not found' } });
    return;
  }
  res.setHeader('Content-Type', attachment.mime);
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(attachment.data);
});

conversationsRouter.get('/:id', (req: Request, res: Response) => {
  const id = parseId(req, res);
  if (id === null) return;
  const row = getConversation(id);
  if (!row) return notFound(res);
  res.json(toJson(row));
});

conversationsRouter.post('/', (req: Request, res: Response) => {
  const parsed = createSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'Invalid conversation' } });
    return;
  }
  const db = getDb();
  const insert = db.transaction((): number | null => {
    const messagesJson = serialiseMessages(parsed.data.messages ?? [], res);
    if (messagesJson === null) throw ABORT;

    const now = Date.now();
    const info = db.prepare(`
      INSERT INTO playground_conversations
        (title, messages_json, model, system_prompt, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      parsed.data.title ?? '',
      messagesJson,
      parsed.data.model ?? null,
      parsed.data.systemPrompt ?? null,
      now,
      now,
    );
    return Number(info.lastInsertRowid);
  });
  const id = runOrAbort(insert);
  if (id === null) return;
  res.status(201).json(toJson(getConversation(id)!));
});

conversationsRouter.put('/:id', (req: Request, res: Response) => {
  const id = parseId(req, res);
  if (id === null) return;
  const parsed = updateSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'Invalid conversation update' } });
    return;
  }
  const row = getConversation(id);
  if (!row) return notFound(res);

  const { title, messages, model, systemPrompt } = parsed.data;
  const db = getDb();
  const written = runOrAbort(db.transaction((): true => {
    const messagesJson = messages === undefined
      ? row.messages_json
      : serialiseMessages(messages, res);
    if (messagesJson === null) throw ABORT;

    // One statement for the whole conversation: title, transcript, model and
    // system prompt always move together, so a save can never leave a row half
    // updated (the transcript of one exchange under the title of another).
    db.prepare(`
      UPDATE playground_conversations
         SET title = ?, messages_json = ?, model = ?, system_prompt = ?, updated_at_ms = ?
       WHERE id = ?
    `).run(
      title ?? row.title,
      messagesJson,
      model === undefined ? row.model : model,
      systemPrompt === undefined ? row.system_prompt : systemPrompt,
      Date.now(),
      id,
    );
    return true;
  }));
  if (written === null) return;
  res.json(toJson(getConversation(id)!));
});

conversationsRouter.delete('/:id', (req: Request, res: Response) => {
  const id = parseId(req, res);
  if (id === null) return;
  const db = getDb();
  const changes = db.transaction(() => {
    const info = db.prepare('DELETE FROM playground_conversations WHERE id = ?').run(id);
    // Images only this conversation used go with it; shared ones stay.
    if (info.changes > 0) deleteOrphanAttachments(db);
    return info.changes;
  })();
  if (changes === 0) return notFound(res);
  res.json({ success: true });
});
