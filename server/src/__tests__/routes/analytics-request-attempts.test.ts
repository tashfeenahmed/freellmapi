import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';

// Read surface for per-attempt routing traces: the requests list carries a
// cheap attemptCount per row, and GET /api/analytics/requests/:id returns the
// row plus its ordinal-ordered attempts ladder (machine-readable). Mid-ladder
// rows point at their ladder's terminal row (attempts_request_id) and read the
// terminal row's trail and count (#2150).

let dashToken = '';

async function request(app: Express, path: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const url = `http://127.0.0.1:${addr.port}${path}`;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${dashToken}` },
  });
  const data = await res.json().catch(() => null);
  server.close();

  return { status: res.status, body: data };
}

function insertRequest(status: string, createdAt: string, attemptsRequestId: number | null = null): number {
  const insert = getDb().prepare(`
    INSERT INTO requests (platform, model_id, status, input_tokens, output_tokens, latency_ms, error, created_at, attempts_request_id)
    VALUES ('cerebras', 'qwen-z', ?, 10, 5, 1234, NULL, ?, ?)
  `).run(status, createdAt, attemptsRequestId);
  return Number(insert.lastInsertRowid);
}

function insertAttempt(requestId: number, ordinal: number, platform: string, modelId: string, keyOrdinal: number, outcome: string, startOffsetMs: number, durationMs: number, errorSummary: string | null = null, keyLabel: string | null = null) {
  getDb().prepare(`
    INSERT INTO request_attempts (request_id, ordinal, platform, model_id, key_ordinal, key_label, outcome, start_offset_ms, duration_ms, error_summary)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(requestId, ordinal, platform, modelId, keyOrdinal, keyLabel, outcome, startOffsetMs, durationMs, errorSummary);
}

function recentSql(hour: number): string {
  const day = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return `${day} ${String(hour).padStart(2, '0')}:00:00`;
}

describe('per-attempt traces in the analytics requests API', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM request_attempts').run();
    getDb().prepare('DELETE FROM requests').run();
  });

  it('includes attemptCount per row in the list payload', async () => {
    const laddered = insertRequest('success', recentSql(10));
    insertAttempt(laddered, 0, 'groq', 'llama-x', 1, 'rate_limited', 0, 210);
    insertAttempt(laddered, 1, 'google', 'gemini-y', 2, 'timeout', 215, 10000);
    insertAttempt(laddered, 2, 'cerebras', 'qwen-z', 3, 'ok', 10220, 900);
    insertRequest('error', recentSql(11)); // row outside any ladder: no children, no pointer

    const { status, body } = await request(app, '/api/analytics/requests?range=7d');
    expect(status).toBe(200);
    // Newest first: the childless error row, then the laddered success row.
    expect(body.rows.map((r: any) => r.attemptCount)).toEqual([0, 3]);
  });

  it('returns the ordered attempts ladder — with per-hop error summaries — in the per-request detail payload', async () => {
    const id = insertRequest('success', recentSql(12));
    insertAttempt(id, 0, 'groq', 'llama-x', 1, 'rate_limited', 0, 210, '429 rate limit reached, retry in 7m12s');
    insertAttempt(id, 1, 'google', 'gemini-y', 2, 'timeout', 215, 10000, 'upstream timeout after 10000ms');
    insertAttempt(id, 2, 'cerebras', 'qwen-z', 3, 'ok', 10220, 900);

    const { status, body } = await request(app, `/api/analytics/requests/${id}`);
    expect(status).toBe(200);
    expect(body).toMatchObject({
      id,
      platform: 'cerebras',
      modelId: 'qwen-z',
      status: 'success',
      latencyMs: 1234,
    });
    expect(body.attempts).toEqual([
      { ordinal: 0, platform: 'groq', modelId: 'llama-x', keyOrdinal: 1, keyLabel: null, outcome: 'rate_limited', startOffsetMs: 0, durationMs: 210, errorSummary: '429 rate limit reached, retry in 7m12s' },
      { ordinal: 1, platform: 'google', modelId: 'gemini-y', keyOrdinal: 2, keyLabel: null, outcome: 'timeout', startOffsetMs: 215, durationMs: 10000, errorSummary: 'upstream timeout after 10000ms' },
      { ordinal: 2, platform: 'cerebras', modelId: 'qwen-z', keyOrdinal: 3, keyLabel: null, outcome: 'ok', startOffsetMs: 10220, durationMs: 900, errorSummary: null },
    ]);
  });

  it('returns the snapshotted key label per attempt, null when the key was unlabeled (#869)', async () => {
    const id = insertRequest('success', recentSql(12));
    insertAttempt(id, 0, 'groq', 'llama-x', 1, 'rate_limited', 0, 210, '429 over quota', 'work laptop');
    insertAttempt(id, 1, 'groq', 'llama-x', 2, 'ok', 215, 900, null, null);

    const { status, body } = await request(app, `/api/analytics/requests/${id}`);
    expect(status).toBe(200);
    expect(body.attempts.map((a: any) => a.keyLabel)).toEqual(['work laptop', null]);
    // The ordinal still anonymizes the rotation; the label only names the row.
    expect(body.attempts.map((a: any) => a.keyOrdinal)).toEqual([1, 2]);
    // Nothing key-shaped leaks alongside it.
    expect(JSON.stringify(body)).not.toContain('keyId');
  });

  it('returns an empty attempts array for a row without children, and 404/400 for missing/invalid ids', async () => {
    const id = insertRequest('error', recentSql(13));

    const detail = await request(app, `/api/analytics/requests/${id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.attempts).toEqual([]);

    expect((await request(app, '/api/analytics/requests/999999')).status).toBe(404);
    expect((await request(app, '/api/analytics/requests/not-a-number')).status).toBe(400);
  });

  it('resolves mid-ladder rows through attempts_request_id: same count in the list, same trail in the detail', async () => {
    // Insert order mirrors a real ladder: the per-attempt error rows land
    // first, the terminal row last; the pointer is set afterwards.
    const mid0 = insertRequest('error', recentSql(9));
    const mid1 = insertRequest('error', recentSql(9));
    const terminal = insertRequest('success', recentSql(10));
    getDb().prepare('UPDATE requests SET attempts_request_id = ? WHERE id IN (?, ?)').run(terminal, mid0, mid1);
    insertAttempt(terminal, 0, 'groq', 'llama-x', 1, 'rate_limited', 0, 210, '429 over quota');
    insertAttempt(terminal, 1, 'google', 'gemini-y', 2, 'timeout', 215, 10000, 'upstream timeout');
    insertAttempt(terminal, 2, 'cerebras', 'qwen-z', 3, 'ok', 10220, 900);
    const outside = insertRequest('error', recentSql(11));

    const list = await request(app, '/api/analytics/requests?range=7d');
    expect(list.status).toBe(200);
    const counts = Object.fromEntries(list.body.rows.map((r: any) => [r.id, r.attemptCount]));
    expect(counts).toEqual({ [mid0]: 3, [mid1]: 3, [terminal]: 3, [outside]: 0 });

    const terminalTrail = (await request(app, `/api/analytics/requests/${terminal}`)).body.attempts;
    expect(terminalTrail).toHaveLength(3);
    for (const id of [mid0, mid1]) {
      const detail = await request(app, `/api/analytics/requests/${id}`);
      expect(detail.status).toBe(200);
      // The row itself is still the mid-ladder row; only its trail is shared.
      expect(detail.body).toMatchObject({ id, status: 'error' });
      expect(detail.body.attempts).toEqual(terminalTrail);
    }
  });

  it('a dangling pointer (terminal row gone) returns count 0 and an empty trail, not an error', async () => {
    const terminal = insertRequest('success', recentSql(10));
    insertAttempt(terminal, 0, 'groq', 'llama-x', 1, 'ok', 0, 210);
    const mid = insertRequest('error', recentSql(9), terminal);
    getDb().prepare('DELETE FROM requests WHERE id = ?').run(terminal);

    const list = await request(app, '/api/analytics/requests?range=7d');
    expect(list.status).toBe(200);
    expect(list.body.rows.map((r: any) => [r.id, r.attemptCount])).toEqual([[mid, 0]]);

    const detail = await request(app, `/api/analytics/requests/${mid}`);
    expect(detail.status).toBe(200);
    expect(detail.body.attempts).toEqual([]);
  });
});
