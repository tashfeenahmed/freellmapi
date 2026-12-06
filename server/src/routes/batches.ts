// OpenAI-compatible Batch API surface: POST /v1/batches (JSONL upload or JSON
// `requests`), GET /v1/batches, GET /v1/batches/:id, POST /v1/batches/:id/cancel,
// GET /v1/batches/:id/output, DELETE /v1/batches/:id.
//
// See services/batches.ts for why the queue exists and how items execute. This
// file is only the wire: auth, upload parsing, and the job-shaped JSON.

import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { extractApiToken } from './proxy.js';
import { resolveAuth } from '../lib/system-prompt.js';
import { getDb } from '../db/index.js';
import {
  createBatch,
  getBatch,
  getBatchOutput,
  listBatches,
  cancelBatch,
  parseBatchJsonl,
  BatchValidationError,
  BATCH_ENDPOINT,
} from '../services/batches.js';

export const batchesRouter = Router();

// Express types a route param as string | string[] (a param can repeat). Batch
// ids are single values, so the first is taken and the rest ignored.
function batchId(req: Request): string {
  const raw = req.params.id;
  return Array.isArray(raw) ? (raw[0] ?? '') : raw;
}

function requireInferenceAuth(req: Request, res: Response): boolean {
  const token = extractApiToken(req);
  if (!resolveAuth(token)) {
    res.status(401).json({ error: { message: 'Invalid API key', type: 'authentication_error' } });
    return false;
  }
  return true;
}

const jsonBody = z.object({
  input_file_id: z.string().optional(),
  endpoint: z.string().optional(),
  completion_window: z.string().optional(),
  // Convenience shape for callers that build batches in code. It is the same
  // data as the JSONL, so it goes through the same validation.
  requests: z.array(z.object({
    custom_id: z.string(),
    method: z.string().optional(),
    url: z.string().optional(),
    body: z.record(z.string(), z.unknown()),
  })).optional(),
});

batchesRouter.post('/batches', (req: Request, res: Response) => {
  if (!requireInferenceAuth(req, res)) return;

  let items;
  try {
    items = parseRequests(req);
  } catch (err) {
    if (err instanceof BatchValidationError) {
      res.status(400).json({
        error: {
          message: err.message,
          type: 'invalid_request_error',
          code: err.code,
          ...(err.line === undefined ? {} : { param: `line ${err.line}` }),
        },
      });
      return;
    }
    throw err;
  }

  const endpoint = req.body?.endpoint ?? BATCH_ENDPOINT;
  if (endpoint !== BATCH_ENDPOINT) {
    res.status(400).json({
      error: { message: `unsupported endpoint ${endpoint}; only ${BATCH_ENDPOINT} is served`, type: 'invalid_request_error' },
    });
    return;
  }

  try {
    res.json(createBatch(items, endpoint));
  } catch (err) {
    res.status(500).json({ error: { message: (err as Error).message, type: 'server_error' } });
  }
});

/**
 * Two accepted upload shapes: `requests` in the JSON body (programmatic), or
 * the OpenAI JSONL file posted as text/plain / application/jsonl. Reading the
 * raw body is why app.ts mounts a text parser for this path.
 */
function parseRequests(req: Request) {
  const raw = typeof req.body === 'string' ? req.body : null;
  if (raw !== null) return parseBatchJsonl(raw);
  const parsed = jsonBody.safeParse(req.body ?? {});
  if (!parsed.success) {
    throw new BatchValidationError(parsed.error.issues.map(issue => issue.message).join(', '));
  }
  if (!parsed.data.requests || parsed.data.requests.length === 0) {
    throw new BatchValidationError('send `requests` in the JSON body, or post a JSONL file');
  }
  // Route the convenience shape through the JSONL validator so both entry
  // points enforce the same rules (duplicate custom_id, per-item url, body
  // shape) instead of drifting apart.
  return parseBatchJsonl(parsed.data.requests.map(r => JSON.stringify(r)).join('\n'));
}

batchesRouter.get('/batches', (req: Request, res: Response) => {
  if (!requireInferenceAuth(req, res)) return;
  const rawLimit = Number(req.query.limit ?? 20);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 100) : 20;
  const data = listBatches(limit);
  res.json({ object: 'list', data, has_more: data.length === limit, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null });
});

batchesRouter.get('/batches/:id', (req: Request, res: Response) => {
  if (!requireInferenceAuth(req, res)) return;
  const id = batchId(req);
  const job = getBatch(id);
  if (!job) {
    res.status(404).json({ error: { message: `No batch found with id ${id}`, type: 'invalid_request_error', code: 'batch_not_found' } });
    return;
  }
  res.json(job);
});

batchesRouter.post('/batches/:id/cancel', (req: Request, res: Response) => {
  if (!requireInferenceAuth(req, res)) return;
  const id = batchId(req);
  const job = cancelBatch(id);
  if (!job) {
    res.status(404).json({ error: { message: `No batch found with id ${id}`, type: 'invalid_request_error', code: 'batch_not_found' } });
    return;
  }
  res.json(job);
});

batchesRouter.get('/batches/:id/output', (req: Request, res: Response) => {
  if (!requireInferenceAuth(req, res)) return;
  const id = batchId(req);
  const job = getBatch(id);
  if (!job) {
    res.status(404).json({ error: { message: `No batch found with id ${id}`, type: 'invalid_request_error', code: 'batch_not_found' } });
    return;
  }
  const output = getBatchOutput(id) ?? '';
  res.setHeader('Content-Type', 'application/jsonl');
  res.setHeader('X-Batch-Status', job.status);
  res.send(output);
});

// Deleting a batch drops its rows (the caller's escape hatch for a bad upload).
// It is not part of the OpenAI surface, but a self-hosted install should be
// able to reclaim the space without reaching for sqlite3.
batchesRouter.delete('/batches/:id', (req: Request, res: Response) => {
  if (!requireInferenceAuth(req, res)) return;
  const id = batchId(req);
  try {
    const job = getBatch(id);
    if (!job) {
      res.status(404).json({ error: { message: `No batch found with id ${id}`, type: 'invalid_request_error', code: 'batch_not_found' } });
      return;
    }
    getDb().prepare('DELETE FROM batch_items WHERE batch_id = ?').run(id);
    getDb().prepare('DELETE FROM batch_jobs WHERE id = ?').run(id);
    res.json({ id, object: 'batch.deleted', deleted: true });
  } catch (err) {
    res.status(500).json({ error: { message: (err as Error).message, type: 'server_error' } });
  }
});
