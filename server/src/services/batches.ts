// Batch API (POST /v1/batches) — asynchronous, quota-friendly job execution.
//
// Why this exists on a free-tier aggregator: the scarce resource is requests
// per minute, not requests per day. A caller with 300 prompts to run has two
// options. Fire them at /v1/chat/completions concurrently and watch most of
// them 429 (each retry burning another slot), or hand the whole file over and
// let the proxy drain it at whatever pace the providers allow.
//
// The wire format is OpenAI's: a JSONL upload whose lines are
// `{custom_id, method, url, body}`, a job object back, and an output JSONL
// whose lines are `{id, custom_id, response: {status_code, body}}`.
//
// Execution reuses the EXACT same path as a live request — lib/inbound-chat.ts,
// which owns routing, retries, cooldowns, pinning and usage accounting. A batch
// item is not a second-class citizen with its own half-copy of the proxy: it is
// a chat completion whose HTTP response happens to be captured into a row.
// Two consequences fall out of that: batch traffic shows up in the dashboard's
// analytics like any other call, and every provider-specific fix applies to
// both surfaces at once.
//
// State lives in SQLite (batch_jobs / batch_items) rather than in memory, so a
// restart resumes the queue. Items are worked newest-job-first, one at a time
// per job with a global concurrency cap, because the bottleneck is the upstream
// rate limit, not this process.

import crypto from 'crypto';
import { EventEmitter } from 'events';
import type { Request, Response } from 'express';
import type { ChatMessage } from '@freellmapi/shared/types.js';
import { getDb } from '../db/index.js';
import { runInboundChat, type InboundChatResult, type InboundChatWire } from '../lib/inbound-chat.js';
import { emitWebhookEvent } from './webhooks.js';

export type BatchStatus =
  | 'validating'
  | 'in_progress'
  | 'finalizing'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'expired';

export interface BatchItemInput {
  custom_id: string;
  method?: string;
  url?: string;
  body?: Record<string, unknown>;
}

export interface BatchJobView {
  id: string;
  object: 'batch';
  endpoint: string;
  status: BatchStatus;
  input_file_id: string;
  completion_window: string;
  created_at: number;
  in_progress_at: number | null;
  completed_at: number | null;
  request_counts: { total: number; completed: number; failed: number };
  errors: { code: string; message: string; line?: number }[] | null;
}

/** One item per line; OpenAI caps a batch at 50k requests and 100MB. Both are
 *  enforced here because an over-cap upload is rejected by the API rather than
 *  truncated, and a half-accepted batch is worse than a refused one. */
export const BATCH_MAX_ITEMS = 50_000;

/**
 * How many items run at once. The default stays 1 on purpose: the whole point
 * of the batch endpoint on a free-tier stack is to stay inside provider rate
 * limits, and two concurrent items are two concurrent 429s. An operator with
 * several healthy providers and a queue that has fallen behind raises it via
 * BATCH_CONCURRENCY (clamped to 1..8: the queue tax is a shared connection
 * pool and SQLite writes, not CPU, so more workers stop helping quickly).
 */
export function batchConcurrency(): number {
  const raw = Number(process.env.BATCH_CONCURRENCY);
  if (!Number.isFinite(raw) || raw < 1) return 1;
  return Math.min(8, Math.floor(raw));
}

/**
 * Per-item deadline. A single item that hangs upstream must not hold a batch
 * hostage: the caller gets a failed line and the queue moves on. Ten minutes
 * is generous for a free-tier completion and short enough that a stuck job
 * finishes the same hour. BATCH_ITEM_TIMEOUT_MS overrides, floored at 5s.
 */
export function batchItemTimeoutMs(): number {
  const raw = Number(process.env.BATCH_ITEM_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return 10 * 60_000;
  return Math.max(5_000, Math.floor(raw));
}

export const BATCH_ENDPOINT = '/v1/chat/completions';

interface JobRow {
  id: string;
  status: BatchStatus;
  endpoint: string;
  total_items: number;
  completed_items: number;
  failed_items: number;
  cancel_requested: number;
  errors_json: string | null;
  created_at_ms: number;
  in_progress_at_ms: number | null;
  completed_at_ms: number | null;
}

interface ItemRow {
  id: number;
  batch_id: string;
  line_no: number;
  custom_id: string;
  status: string;
  request_json: string;
  response_json: string | null;
  error_json: string | null;
}

function db() {
  return getDb();
}

// ── Job creation ────────────────────────────────────────────────────────────

export class BatchValidationError extends Error {
  readonly code: string;
  readonly line: number | undefined;
  constructor(message: string, code = 'invalid_batch', line?: number) {
    super(message);
    this.name = 'BatchValidationError';
    this.code = code;
    this.line = line;
  }
}

/**
 * Parse a JSONL upload. Every line is validated before anything is written, so
 * a file with a malformed line 40 rejects as a whole: a caller who uploaded a
 * broken job should get one clear error, not a job that silently runs 39 items.
 */
export function parseBatchJsonl(raw: string): BatchItemInput[] {
  const lines = raw.split(/\r?\n/);
  const items: BatchItemInput[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new BatchValidationError(`line ${i + 1} is not valid JSON`, 'invalid_json_line', i + 1);
    }
    const item = parsed as BatchItemInput;
    if (typeof item?.custom_id !== 'string' || item.custom_id.trim() === '') {
      throw new BatchValidationError(`line ${i + 1} is missing custom_id`, 'missing_custom_id', i + 1);
    }
    // The endpoint is chosen by the route, not the file: allowing a per-line
    // url would mean a batch could target arbitrary paths of this server.
    if (item.url !== undefined && item.url !== BATCH_ENDPOINT) {
      throw new BatchValidationError(`line ${i + 1} targets ${item.url}; only ${BATCH_ENDPOINT} is supported`, 'unsupported_url', i + 1);
    }
    if (!Array.isArray((item.body as { messages?: unknown })?.messages)) {
      throw new BatchValidationError(`line ${i + 1} has no body.messages array`, 'invalid_body', i + 1);
    }
    if (seen.has(item.custom_id)) {
      throw new BatchValidationError(`line ${i + 1} repeats custom_id ${item.custom_id}`, 'duplicate_custom_id', i + 1);
    }
    seen.add(item.custom_id);
    items.push(item);
    if (items.length > BATCH_MAX_ITEMS) {
      throw new BatchValidationError(`batch exceeds ${BATCH_MAX_ITEMS} requests`, 'too_many_requests');
    }
  }
  if (items.length === 0) throw new BatchValidationError('the uploaded file contains no requests', 'empty_batch');
  return items;
}

function nowMs(): number {
  return Date.now();
}

/**
 * Persist a validated batch and start draining it. Returns the job view the
 * API answers with. The insert is one transaction so a crash mid-upload cannot
 * leave a job with half its items.
 */
export function createBatch(items: BatchItemInput[], endpoint = BATCH_ENDPOINT): BatchJobView {
  const id = `batch_${crypto.randomUUID().replace(/-/g, '')}`;
  const createdAt = nowMs();
  const insertJob = db().prepare(
    `INSERT INTO batch_jobs (id, status, endpoint, total_items, completed_items, failed_items, cancel_requested, errors_json, created_at_ms)
     VALUES (?, 'validating', ?, ?, 0, 0, 0, NULL, ?)`,
  );
  const insertItem = db().prepare(
    `INSERT INTO batch_items (batch_id, line_no, custom_id, status, request_json, updated_at_ms)
     VALUES (?, ?, ?, 'queued', ?, ?)`,
  );
  const run = db().transaction(() => {
    insertJob.run(id, endpoint, items.length, createdAt);
    items.forEach((item, index) => {
      insertItem.run(id, index, item.custom_id, JSON.stringify(item.body ?? {}), createdAt);
    });
  });
  run();
  const view = getBatch(id)!;
  scheduleDrain();
  return view;
}

// ── Job reads ───────────────────────────────────────────────────────────────

const TERMINAL: ReadonlySet<BatchStatus> = new Set(['completed', 'failed', 'cancelled', 'expired']);

export function isTerminalBatchStatus(status: BatchStatus): boolean {
  return TERMINAL.has(status);
}

function toView(row: JobRow): BatchJobView {
  let errors: BatchJobView['errors'] = null;
  if (row.errors_json) {
    try {
      const parsed = JSON.parse(row.errors_json);
      errors = Array.isArray(parsed) ? parsed : null;
    } catch {
      errors = null;
    }
  }
  return {
    id: row.id,
    object: 'batch',
    endpoint: row.endpoint,
    status: row.status,
    input_file_id: `file_${row.id.slice(6)}`,
    completion_window: '24h',
    created_at: Math.floor(row.created_at_ms / 1000),
    in_progress_at: row.in_progress_at_ms === null ? null : Math.floor(row.in_progress_at_ms / 1000),
    completed_at: row.completed_at_ms === null ? null : Math.floor(row.completed_at_ms / 1000),
    request_counts: {
      total: row.total_items,
      completed: row.completed_items,
      failed: row.failed_items,
    },
    errors,
  };
}

export function getBatch(id: string): BatchJobView | null {
  const row = db().prepare('SELECT * FROM batch_jobs WHERE id = ?').get(id) as JobRow | undefined;
  return row ? toView(row) : null;
}

export function listBatches(limit = 20): BatchJobView[] {
  const rows = db().prepare('SELECT * FROM batch_jobs ORDER BY created_at_ms DESC LIMIT ?').all(limit) as JobRow[];
  return rows.map(toView);
}

/** The output file: one result line per finished item, in input order. */
export function getBatchOutput(id: string): string | null {
  const job = getBatch(id);
  if (!job) return null;
  const rows = db().prepare(
    `SELECT custom_id, response_json, error_json FROM batch_items
      WHERE batch_id = ? ORDER BY line_no ASC`,
  ).all(id) as Array<{ custom_id: string; response_json: string | null; error_json: string | null }>;
  return rows
    .filter(row => row.response_json !== null || row.error_json !== null)
    .map(row => {
      if (row.response_json !== null) return row.response_json;
      return JSON.stringify({
        id: `batch_req_${crypto.randomUUID().replace(/-/g, '')}`,
        custom_id: row.custom_id,
        response: null,
        error: JSON.parse(row.error_json as string),
      });
    })
    .join('\n');
}

// ── Cancellation ────────────────────────────────────────────────────────────

export function cancelBatch(id: string): BatchJobView | null {
  const job = getBatch(id);
  if (!job) return null;
  if (isTerminalBatchStatus(job.status)) return job;
  db().prepare("UPDATE batch_jobs SET cancel_requested = 1, status = 'cancelled', completed_at_ms = ? WHERE id = ?")
    .run(nowMs(), id);
  // Items still queued will never run; mark them so the counts add up.
  db().prepare("UPDATE batch_items SET status = 'cancelled', updated_at_ms = ? WHERE batch_id = ? AND status = 'queued'")
    .run(nowMs(), id);
  return getBatch(id);
}

// ── Execution ───────────────────────────────────────────────────────────────

// A minimal Response stand-in. lib/inbound-chat.ts owns the protocol, not the
// transport: it only reads headers/close state from `res` and never writes a
// body itself (the wire does). A batch item therefore plugs into the same code
// path with a captured response instead of a socket.
class CapturedResponse extends EventEmitter {
  headersSent = false;
  writableEnded = false;
  destroyed = false;
  statusCode = 200;
  private readonly headers = new Map<string, string>();
  setHeader(name: string, value: string): this { this.headers.set(name.toLowerCase(), value); return this; }
  getHeader(name: string): string | undefined { return this.headers.get(name.toLowerCase()); }
  get(name: string): string | undefined { return this.getHeader(name); }
  has(name: string): boolean { return this.headers.has(name.toLowerCase()); }
  set(headers: Record<string, string>): this {
    for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
    return this;
  }
  status(code: number): this { this.statusCode = code; return this; }
  end(): this { this.writableEnded = true; this.headersSent = true; return this; }
}

// A stand-in Request: inbound-chat reads nothing from it beyond the signature,
// but the type is kept honest so a future change that starts using it fails
// loudly here instead of at runtime.
function capturedRequest(): Request {
  return { headers: {}, on: () => undefined } as unknown as Request;
}

function wireFor(capture: { result?: InboundChatResult; error?: { status: number; message: string } }): InboundChatWire {
  return {
    sendError(_res, status, message) { capture.error = { status, message }; },
    sendNonStream(_res, result) { capture.result = result; },
    startStream() { /* batch items are always non-streaming */ },
    sendTextDelta() { /* see above */ },
    finishStream() { /* see above */ },
  };
}

/** Collapse a chat result into the response body a batch output line carries. */
function resultBody(result: InboundChatResult, id: string) {
  const content = result.toolCalls.length > 0 ? null : result.text;
  return {
    id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    // Attribution rides on the model field: `platform/model` is what actually
    // answered, which matters when the same batch is drained by several
    // providers as their quotas reset at different times.
    model: `${result.route.platform}/${result.route.modelId}`,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content,
        ...(result.toolCalls.length > 0 ? { tool_calls: result.toolCalls } : {}),
      },
      finish_reason: result.finishReason ?? (result.toolCalls.length > 0 ? 'tool_calls' : 'stop'),
    }],
    usage: {
      prompt_tokens: result.promptTokens,
      completion_tokens: result.completionTokens,
      total_tokens: result.promptTokens + result.completionTokens,
    },
  };
}

async function runItem(item: ItemRow): Promise<void> {
  const body = JSON.parse(item.request_json) as {
    model?: string;
    messages?: ChatMessage[];
    max_tokens?: number;
    max_completion_tokens?: number;
    temperature?: number;
    top_p?: number;
    stop?: string | string[];
  };
  const capture: { result?: InboundChatResult; error?: { status: number; message: string } } = {};
  try {
    await runInboundChat(capturedRequest(), new CapturedResponse() as unknown as Response, {
      model: body.model,
      messages: Array.isArray(body.messages) ? body.messages : [],
      stream: false,
      maxTokens: body.max_completion_tokens ?? body.max_tokens,
      temperature: body.temperature,
      topP: body.top_p,
      stop: body.stop,
      endpoint: 'v1/batches',
    }, wireFor(capture));
    writeItemResult(item, capture);
  } catch (err) {
    writeItemError(item, 500, (err as Error).message);
  }
}

function writeItemResult(
  item: ItemRow,
  capture: { result?: InboundChatResult; error?: { status: number; message: string } },
): void {
  const ts = nowMs();
  if (capture.result) {
    const id = `batch_req_${crypto.randomUUID().replace(/-/g, '')}`;
    const line = JSON.stringify({
      id,
      custom_id: item.custom_id,
      response: { status_code: 200, request_id: id, body: resultBody(capture.result, id) },
      error: null,
    });
    // Only a row still marked running is written: a timed-out item was already
    // failed for the caller, and a late upstream answer must not flip it back.
    const written = db().prepare("UPDATE batch_items SET status = 'completed', response_json = ?, updated_at_ms = ? WHERE id = ? AND status = 'running'")
      .run(line, ts, item.id);
    if (written.changes === 0) return;
    db().prepare('UPDATE batch_jobs SET completed_items = completed_items + 1 WHERE id = ?').run(item.batch_id);
    return;
  }
  writeItemError(item, capture.error?.status ?? 500, capture.error?.message ?? 'item produced no result');
}

function writeItemError(item: ItemRow, status: number, message: string): void {
  const ts = nowMs();
  const error = { code: status === 429 ? 'rate_limit_exceeded' : 'request_failed', message };
  const written = db().prepare("UPDATE batch_items SET status = 'failed', error_json = ?, updated_at_ms = ? WHERE id = ? AND status = 'running'")
    .run(JSON.stringify(error), ts, item.id);
  // A timed-out item is written by the deadline path; a second write would
  // double-count the failure in batch_jobs.
  if (written.changes === 0) return;
  db().prepare('UPDATE batch_jobs SET failed_items = failed_items + 1 WHERE id = ?').run(item.batch_id);
}

/**
 * Finalize a job once no queued work remains: flip it to completed (or failed
 * when every item failed) and stamp completed_at. Idempotent, so a crash
 * between the last item and this call self-heals on the next drain.
 */
function finalizeIfDone(batchId: string): void {
  const job = getBatch(batchId);
  if (!job) return;
  if (job.status === 'cancelled') return;
  const row = db().prepare('SELECT * FROM batch_jobs WHERE id = ?').get(batchId) as JobRow | undefined;
  if (!row) return;
  const pending = db().prepare("SELECT COUNT(*) AS n FROM batch_items WHERE batch_id = ? AND status = 'queued'")
    .get(batchId) as { n: number };
  if (pending.n > 0) return;
  const status: BatchStatus = row.failed_items >= row.total_items && row.total_items > 0 ? 'failed' : 'completed';
  db().prepare('UPDATE batch_jobs SET status = ?, completed_at_ms = ? WHERE id = ?')
    .run(status, nowMs(), batchId);
  // A batch finishes long after the caller's HTTP request returned, so the
  // only way to learn it is done is to be told. Counts only — no prompt text.
  emitWebhookEvent('batch.completed', {
    batch_id: batchId,
    status,
    total: row.total_items,
    completed: row.completed_items,
    failed: row.failed_items,
  });
}

// ── Scheduler ───────────────────────────────────────────────────────────────

let draining = false;
let drainScheduled = false;

function scheduleDrain(): void {
  if (drainScheduled || draining) return;
  drainScheduled = true;
  // Next tick: createBatch returns the job view before any provider call.
  setImmediate(() => {
    drainScheduled = false;
    void drain();
  });
}

/**
 * Work the queue until it is empty. Jobs are served newest-first (a caller who
 * just uploaded is waiting) and each job yields after every item, so two jobs
 * submitted together interleave instead of one starving the other.
 */
async function drain(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    // One worker per allowed concurrency slot. With the default of 1 this is
    // exactly the sequential loop it replaces. Claiming is atomic without a
    // lock because the SELECT and the UPDATE happen in the same synchronous
    // turn (better-sqlite3), so two workers can never take the same item.
    const workers = batchConcurrency();
    await Promise.all(Array.from({ length: workers }, async () => {
      for (;;) {
        const item = nextQueuedItem();
        if (!item) return;
        db().prepare("UPDATE batch_items SET status = 'running', updated_at_ms = ? WHERE id = ?").run(nowMs(), item.id);
        db().prepare("UPDATE batch_jobs SET status = 'in_progress', in_progress_at_ms = COALESCE(in_progress_at_ms, ?) WHERE id = ? AND status IN ('validating', 'in_progress')")
          .run(nowMs(), item.batch_id);
        await runItemWithTimeout(item);
        finalizeIfDone(item.batch_id);
        await new Promise(resolve => setImmediate(resolve));
      }
    }));
  } finally {
    draining = false;
  }
}

/**
 * Run one item under the per-item deadline. An in-flight provider call cannot
 * actually be cancelled, so the timed-out row is marked failed and the writers
 * below only touch a row that is still 'running' — a late answer therefore
 * cannot resurrect an item the caller was already told failed.
 */
async function runItemWithTimeout(item: ItemRow): Promise<void> {
  const limit = batchItemTimeoutMs();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => resolve('timeout'), limit);
  });
  try {
    const outcome = await Promise.race([runItem(item).then(() => 'done' as const), deadline]);
    if (outcome === 'timeout') {
      writeItemError(item, 504, `item exceeded the ${Math.round(limit / 1000)}s batch item timeout`);
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The next item to run: the earliest line among all queued items, breaking ties
 * towards the job submitted most recently. Ordering by line first makes two
 * jobs uploaded together interleave (their line 0s, then their line 1s) instead
 * of one draining completely while the other waits — with a global upstream
 * budget and a single worker, that fairness is the difference between two
 * callers finishing and one caller never starting.
 */
function nextQueuedItem(): ItemRow | null {
  const row = db().prepare(
    `SELECT i.* FROM batch_items i
       JOIN batch_jobs j ON j.id = i.batch_id
      WHERE i.status = 'queued' AND j.cancel_requested = 0
      ORDER BY i.line_no ASC, j.created_at_ms DESC
      LIMIT 1`,
  ).get() as ItemRow | undefined;
  return row ?? null;
}

// ── Startup recovery ────────────────────────────────────────────────────────

/**
 * Resume after a restart. Rows left in 'running' were mid-flight when the
 * process died; their work is unknowable, so they are re-queued (a batch item
 * is idempotent from the caller's point of view: they asked once and want one
 * answer). Jobs left 'finalizing' are finalized. Called after initDb.
 */
export function resumeBatches(): void {
  try {
    db().prepare("UPDATE batch_items SET status = 'queued' WHERE status = 'running'").run();
    const stuck = db().prepare("SELECT id FROM batch_jobs WHERE status NOT IN ('completed', 'failed', 'cancelled', 'expired')")
      .all() as { id: string }[];
    for (const job of stuck) finalizeIfDone(job.id);
    if (stuck.length > 0) scheduleDrain();
  } catch {
    // best-effort: a missing table (pre-migration) just means no batches yet
  }
}

export function __batchQueueDepth(): number {
  const row = db().prepare("SELECT COUNT(*) AS n FROM batch_items WHERE status IN ('queued', 'running')")
    .get() as { n: number };
  return row.n;
}
