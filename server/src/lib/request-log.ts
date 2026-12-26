import { getDb } from '../db/index.js';
import { pruneRequestAnalytics } from '../services/request-retention.js';
import { noteBudgetAlerts } from '../services/budget-alerts.js';
import { getClientContext } from './client-context.js';
import { noteRequestRowId, terminalRequestRowId, type RequestTrace } from './attempt-trace.js';

type LogTx = ReturnType<typeof getDb>;

// SQLite stores created_at as 'YYYY-MM-DD HH:MM:SS' (UTC). Truncate to hour
// for the aggregate upsert. Duplicated from the migration helper so this
// module has no import dependency on db/migrations/.
function hourKey(createdAt: string): string {
  return createdAt.slice(0, 13) + ':00:00';
}

function incrementSetting(db: LogTx, key: string, delta: number): void {
  // Read-then-write inside the same transaction; safe because better-sqlite3
  // is synchronous and serialized at the connection level. ON CONFLICT keeps
  // the first ever insert without a prior SELECT.
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + ? AS TEXT)
  `).run(key, String(delta), delta);
}

function setSettingIfMissing(db: LogTx, key: string, value: string): void {
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO NOTHING
  `).run(key, value);
}

// Resolve the concrete models.id for a request (#1187). Catalog requests
// resolve by (platform, model_id); custom requests resolve through the
// request's key (its normalized base_url is the row's endpoint_scope).
// Returns NULL when the request is unattributable — a custom request whose
// key never reached routing, or whose key no longer resolves to a matching
// model row. An unattributable request must not land on the wrong relay.
function resolveModelDbId(
  db: LogTx,
  platform: string,
  modelId: string,
  keyId: number | null,
): number | null {
  if (platform !== 'custom') {
    const row = db.prepare('SELECT id FROM models WHERE platform = ? AND model_id = ? LIMIT 1')
      .get(platform, modelId) as { id: number } | undefined;
    return row?.id ?? null;
  }
  if (keyId == null) return null;
  const key = db.prepare("SELECT base_url FROM api_keys WHERE id = ? AND platform = 'custom'")
    .get(keyId) as { base_url: string | null } | undefined;
  if (!key?.base_url) return null;
  const scope = key.base_url.trim().replace(/\/+$/, '');
  const row = db.prepare(
    'SELECT id FROM models WHERE platform = ? AND model_id = ? AND endpoint_scope = ? LIMIT 1',
  ).get('custom', modelId, scope) as { id: number } | undefined;
  return row?.id ?? null;
}

// Append a row to the request analytics table. Shared by the chat proxy, the
// responses path, and the fusion panel so every served (or failed) sub-request
// is logged identically. Lives in a neutral lib module to avoid an import cycle
// between the fusion service and the proxy route that both call it.
//
// Status is 'success', 'error', or 'canceled' (#752 — the client hung up
// mid-attempt). A canceled request counts toward request totals — it happened —
// but toward NEITHER success nor error: rates and scoring must read
// success/(success+error), never success/total.
//
// In addition to the raw row, we update two durable aggregates so analytics
// totals survive the raw-row prune (REQUEST_ANALYTICS_MAX_ROWS):
//   - request_hourly: per-hour bucket counts and tokens; its age bound follows
//     the raw table's retention (see services/request-retention.ts), so it backs
//     every window the dashboard offers, "all time" included.
//   - settings: lifetime totals (total_requests, total_input_tokens, total_output_tokens)
//     plus first_request_at (set on the first ever logged request). These never
//     prune, so they are the exact all-time headline.
// All upserts run in the same transaction so the aggregates never disagree
// with the raw row count.
// Extract a valid upstream HTTP status code (100–599) from a provider error (#2599).
// Returns null for non-HTTP errors (timeouts, transport resets, missing status).
export function extractUpstreamStatus(err: unknown): number | null {
  const raw = (err as { status?: unknown } | null | undefined)?.status;
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 100 && raw <= 599
    ? raw
    : null;
}

export function logRequest(
  platform: string,
  modelId: string,
  // NULL for rejections that never reached routing (no key was involved),
  // e.g. an over-limit request body turned away at the parser.
  keyId: number | null,
  status: string,
  inputTokens: number,
  outputTokens: number,
  latencyMs: number,
  error: string | null,
  ttfbMs: number | null = null,
  // The model id the client pinned; null for auto-routed requests. Lets
  // analytics split pinned vs auto traffic and detect failover overrides
  // (requested_model set but != model_id).
  requestedModel: string | null = null,
  // The model the UPSTREAM claims it served, ONLY when it genuinely differs
  // from the routed model_id after cosmetic normalization (#534 — see
  // lib/served-model.ts). NULL when it matches or the provider reported
  // nothing usable, so the column stays empty in the healthy case.
  servedModel: string | null = null,
  // Which gateway pathway produced this request. Today every inference
  // surface writes 'http': the OpenAI-compatible proxy (/v1/chat/completions,
  // /v1/completions), /v1/responses, /v1/messages, the Ollama + Gemini wires
  // (lib/inbound-chat.ts), and fusion's panel/judge sub-calls. The /mcp
  // JSON-RPC surface is introspection-only (list models, health, usage) and
  // runs no inference, so it logs nothing; the dashboard playground calls the
  // same HTTP endpoints as any other client and is indistinguishable from
  // them here. The column is free-form so a future surface can add a value
  // without a migration. NULL for call sites that pass no caller — notably
  // the shared fallback loop's 'canceled' row, which is surface-agnostic.
  caller: string | null = null,
  // #1347 (PR 1): 'provider_moment' when a failed attempt is attributed to
  // the provider's minute (429 / 5xx / timeout / transport) instead of the
  // model — written only when the failure-attribution setting is on; NULL
  // everywhere else, including every success row and every historical row.
  failureAttribution: string | null = null,
  // Numeric HTTP status from the upstream provider on failed requests (#2599).
  // NULL for successes, non-HTTP errors, and historical rows.
  upstreamStatus: number | null = null,
): boolean {
  try {
    const db = getDb();
    // Caller identity from the request-scoped context (set by the express
    // middleware); null when logging happens outside an HTTP request.
    const client = getClientContext();
    const validUpstreamStatus =
      typeof upstreamStatus === 'number' &&
      Number.isInteger(upstreamStatus) &&
      upstreamStatus >= 100 &&
      upstreamStatus <= 599
        ? upstreamStatus
        : null;
    const tx = db.transaction(() => {
      const insert = db.prepare(`
        INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, latency_ms, error, ttfb_ms, requested_model, served_model, client_ip, client_user_agent, client_agent, caller, model_db_id, failure_attribution, upstream_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(platform, modelId, keyId, status, inputTokens, outputTokens, latencyMs, error, ttfbMs, requestedModel, servedModel, client.ip, client.userAgent, client.agent, caller, resolveModelDbId(db, platform, modelId, keyId), failureAttribution, validUpstreamStatus);

      // Report the row id back to the fallback loop's attempt trace (if one is
      // active): the LAST id noted during a loop run is the terminal row the
      // per-attempt batch is keyed to. No-op outside a fallback-loop run.
      if (insert.lastInsertRowid != null) noteRequestRowId(insert.lastInsertRowid);

      const createdAt = db.prepare(`SELECT created_at FROM requests WHERE id = ?`).get(insert.lastInsertRowid) as { created_at: string } | undefined;
      const hour = hourKey(createdAt?.created_at ?? new Date().toISOString().slice(0, 19).replace('T', ' '));
      const isSuccess = status === 'success' ? 1 : 0;
      const isError = status === 'error' ? 1 : 0;

      db.prepare(`
        INSERT INTO request_hourly (hour, total_requests, success_count, error_count, input_tokens, output_tokens)
        VALUES (?, 1, ?, ?, ?, ?)
        ON CONFLICT(hour) DO UPDATE SET
          total_requests = total_requests + 1,
          success_count  = success_count + ?,
          error_count    = error_count + ?,
          input_tokens   = input_tokens + ?,
          output_tokens  = output_tokens + ?
      `).run(hour, isSuccess, isError, inputTokens, outputTokens, isSuccess, isError, inputTokens, outputTokens);

      incrementSetting(db, 'total_requests', 1);
      incrementSetting(db, 'total_input_tokens', inputTokens);
      incrementSetting(db, 'total_output_tokens', outputTokens);
      if (createdAt?.created_at) {
        setSettingIfMissing(db, 'first_request_at', createdAt.created_at);
      }
    });
    tx();

    pruneRequestAnalytics({ db });

    // Soft budget alerts (#1158 follow-on): after the ledger trigger committed,
    // compare this key's month usage to its caps and log a threshold event
    // (80%/100%, once each per month). Never throws.
    if (status === 'success' && keyId != null) noteBudgetAlerts(keyId);
    return true;
  } catch (e) {
    console.error('Failed to log request:', e);
    return false;
  }
}

// Persist a finished attempt trace as one small insert batch keyed to the
// terminal `requests` row of the failover ladder (the success row, a committed
// mid-stream error row, or the last per-attempt failure row). The ladder's
// other rows (one per failed attempt) are not given a copy: the same
// transaction points their attempts_request_id at the terminal row with one
// UPDATE, and the analytics readers resolve COALESCE(attempts_request_id, id),
// so every row of the ladder shows the same trail. Called once per request by
// the fallback loop AFTER the response is finished, so the write is off the
// client's latency path. Zero-failure single-attempt successes write exactly
// one 'ok' row and no pointer. A trace with no parent row writes nothing —
// since the fallback loop logs a 'canceled' row for pure client aborts (#752),
// that is now only the loop-top stop paths, whose failed attempts each wrote
// their own row already.
export function persistRequestAttempts(trace: RequestTrace): void {
  const terminalId = terminalRequestRowId(trace);
  if (trace.records.length === 0 || terminalId == null) return;
  const midLadderIds = trace.requestRowIds.slice(0, -1);
  try {
    const db = getDb();
    const insert = db.prepare(`
      INSERT INTO request_attempts (request_id, ordinal, platform, model_id, key_ordinal, key_id, key_label, outcome, started_at_ms, start_offset_ms, duration_ms, error_summary)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    // One statement whatever the ladder length: the ids travel as a JSON
    // array, and each json_each value is a primary-key lookup.
    const point = db.prepare(`
      UPDATE requests SET attempts_request_id = ?
       WHERE id IN (SELECT value FROM json_each(?))
    `);
    const tx = db.transaction(() => {
      for (const r of trace.records) {
        insert.run(terminalId, r.ordinal, r.platform, r.modelId, r.keyOrdinal, r.keyId ?? null, r.keyLabel, r.outcome, r.startedAtMs ?? null, r.startOffsetMs, r.durationMs, r.errorSummary);
      }
      if (midLadderIds.length > 0) point.run(terminalId, JSON.stringify(midLadderIds));
    });
    tx();
  } catch (e) {
    console.error('Failed to persist request attempts:', e);
  }
}
