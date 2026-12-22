**English** · [简体中文](../../zh-cn/architecture/06-observability.md)

# Observability — Deep Dive

> **Source:** `server/src/lib/server-logs.ts`, `server/src/routes/logs.ts`, `server/src/lib/request-log.ts`, `server/src/lib/log-redaction.ts`, `server/src/lib/attempt-trace.ts`

## 1. Server Logs Viewer (`server-logs.ts`)

> **User-facing guide:** the dashboard viewer, its two-tier store, the polling API (`/api/logs`, which also returns the level counts, and `/api/logs/clear`), environment variables, and the React client implementation are documented in **[`logs/01-server-logs-viewer.md`](../logs/01-server-logs-viewer.md)**. This section covers the internals that guide deliberately omits.

The store keeps a 1000-entry in-memory ring (all levels) plus a persisted `server_logs` SQLite table (warn/error only) behind a single `sinceId`-based id space. For the operator-facing contract (tier capacities, retention, cursor semantics, request/response shape) see the [Server Logs Viewer guide](../logs/01-server-logs-viewer.md#two-tier-store) and its [API contract](../logs/01-server-logs-viewer.md#api-contract).

### Ingest Path

```
console.log/warn/error/debug/trace
    │
    ▼
lib/log-redaction.ts (console wrapper)
    ├─ redacts secrets (API keys, tokens, auth headers, etc.)
    ▼
server-logs.ts.recordConsoleLine(level, args)
    ├─ formats args (Error → stack, objects → inspect depth 2)
    ├─ noise filter + length cap
    ├─ pushes to ring (splice if > 1000)
    └─ if level ∈ {warn, error} → persist(entry) → INSERT INTO server_logs
```

**Reentrancy guards**:
- `mirroring` — `providerLog()` mirrors to stdout via wrapped console; prevents double-ingest.
- `persisting` — DB layer can log (busy timeout, permissions); skips persist write but ring still accepts.
- `seeding` — boot seed probes DB, which can log.

### Structured Provider Logs

```typescript
providerLog(level, message, { provider, model, event, requestId })
```

- Recorded with metadata for dashboard filtering **AND** mirrored to stdout (redacted).
- Used by: Health checker, Cooldown probe, Model probe, Model retirement, Budget alerts.

### Boot Preload

On first ingest (or explicit `initServerLogs()` call):
1. Seed `lastId` from `MAX(id)` in `server_logs`.
2. Preload latest 200 persisted rows (newest-first, reversed to oldest-first in ring).
3. Re-stamp any pre-DB ring entries **above** persisted max (IDs unique across tiers).

### Querying & Maintenance

The public query API (`queryLogs({ levels, q, provider, event, sinceId, limit })`), level-count badges (`levelCounts()`), and clear/reset behavior (`clearLogs()`, `resetServerLogsForTest()`) are specified in the [Server Logs Viewer API contract](../logs/01-server-logs-viewer.md#api-contract). The ID counter is preserved across `clearLogs()` so a dashboard cursor never sees duplicate ids.

### Desktop file logger

The desktop app has no terminal attached, so it tees every console line to a **file logger** (`desktop/src/logger.ts`, added in `90aaa5b`) instead of relying on the in-memory ring: `<data dir>/logs/freeapi.log`, plus one rotated `freeapi.log.1` at 1 MB each. The same redaction wrapper feeds both the ring (server) and the file (desktop), so secrets never reach the file either. The desktop's password-reset code appears here — see the [Install & deploy FAQ](../install/01-install.md#where-are-the-logs).

---

## 2. Request Analytics (`request-log.ts`)

### Per-Request Row (`requests` table)

| Column | Source |
|--------|--------|
| `platform`, `model_id`, `key_id` | RouteResult |
| `request_type` | `'chat'` (default), `'embedding'`, `'moderation'`, `'rerank'`, `'search'`, or the media row's modality (for example `'image'`, `'transcription'`) |
| `status` | `'success' \| 'error' \| 'canceled'` |
| `input_tokens`, `output_tokens` | Provider usage + estimates |
| `latency_ms` | Wall-clock |
| `ttfb_ms` | First token (content OR reasoning) |
| `error` | Redacted provider message |
| `created_at` | Timestamp (SQLite `datetime('now')`, UTC) |
| `client_ip` | Caller IP address, stored as is (not hashed) and shown on the dashboard's recent calls. `REQUEST_ANALYTICS_LOG_CLIENT=false` stores `NULL` instead |
| `client_user_agent` | Caller `User-Agent`, first 256 characters (same opt-out) |
| `client_agent` | Client family classified from the request (same opt-out) |
| `served_model` | Upstream-reported model (observability) |
| `attempts_request_id` | On a mid-ladder failure row: the terminal row that holds the attempt trail |
| `caller` | Which gateway pathway produced the request |

### `execution_id` and the `caller` dimension

Every JSON body the chat completion routes send — success, cache/idempotency
replay, and error alike — carries a top-level `execution_id` holding the same
value as the `X-Request-ID` header, so a client that only kept the response body
can still find the row and its attempt trail. It is stamped on the outbound copy,
so a replayed cache hit reports the id of *that* request, not the one that filled
the cache. Streamed frames omit it (the header carries it there).

`requests.caller` records the surface: today every inference path writes `http`
(the OpenAI-compatible proxy, `/v1/responses`, `/v1/messages`, the Ollama and
Gemini wires, fusion sub-calls, and `ask_freellmapi`). The MCP inference tool
deliberately loops through the same local `/v1/chat/completions` route, so it
inherits identical routing, fallback, cache, token accounting, and error
handling instead of maintaining a second inference implementation. The other
`/mcp` tools are local introspection/control calls. The dashboard playground
also calls the same HTTP endpoints as any other client. The column is free-form,
so a new surface needs no migration.

### Attempt Trail (`request_attempts` table)

One row per attempt:

| Column | Purpose |
|--------|---------|
| `request_id` | FK to the terminal `requests` row |
| `ordinal` | 0-based |
| `platform`, `model_id` | What was tried |
| `key_ordinal`, `key_label` | Per-request key ordinal and the key's label at attempt time (never the key id) |
| `outcome` | `ok` / `committed` / `client_abort` or an `AttemptErrorClass` (auth, rate_limited, upstream_error, ...) |
| `start_offset_ms`, `duration_ms` | Offset from the ladder start, per-attempt wall-clock |
| `error_summary` | Redacted provider message (≤200 chars) |

- Written once per request after the response finishes, including the successful final attempt. The `X-Fallback-Trail` / `X-Fallback-Detail` headers come from the same in-memory trace, not from this table.
- Enables per-request drill-down in dashboard.

### Aggregates (`request_hourly` table + lifetime totals in `settings`)

`logRequest()` updates one `request_hourly` row per hour (requests, success/error counts, input/output tokens) and the lifetime `total_requests` / `total_input_tokens` / `total_output_tokens` settings in the same transaction, so totals survive the raw-row prune. Dashboard charts (24h / 7d / 30d / 90d windows):
- Latency p50 / p95 / p99
- TTFB p50 / p95
- Token throughput
- Success rate
- Estimated cost savings
- Per-provider / per-model / per-key breakdowns

---

## 3. Log Redaction (`log-redaction.ts`)

### What Gets Redacted

| Pattern | Replacement |
|---------|-------------|
| `Bearer <token>` | `Bearer [redacted]` |
| `x-api-key: <key>` | `x-api-key: [redacted-key]` |
| `x-goog-api-key: <key>` | `x-goog-api-key: [redacted-key]` |
| Known provider key prefixes (`sk-`, `gsk_`, `AIza…`, `hf_`, `freellmapi-`, …) | `[redacted-key]` |
| `api_key=`, `token=`, `secret=`, `password=`, `encryption_key=`, … in query strings, env dumps and JSON bodies | `<name>=[redacted-key]` |
| JWTs, dotted composite keys, 32+ character alphanumeric runs | `[redacted-token]` |

- Single pass at console wrapper → **all** log paths (console, providerLog, boot lines) are redacted.
- Idempotent: already-redacted text passes through unchanged.

---

## 4. Attempt Tracing (`attempt-trace.ts`)

### AsyncLocalStorage Scope

Each request gets an `AsyncLocalStorage<RequestTrace>` scope:

```typescript
interface RequestTrace {
  records: AttemptTraceRecord[];
  requestRowIds: number[]; // `requests` rows logged in this run; the last is the terminal row
}

interface AttemptTraceRecord {
  ordinal: number;         // 0-based position in the ladder
  platform: string;
  modelId: string;
  keyOrdinal: number;      // 1-based per request
  keyLabel: string | null; // api_keys.label at attempt time
  outcome: AttemptOutcome; // 'ok' | 'committed' | 'client_abort' | AttemptErrorClass
  startOffsetMs: number;   // relative to request start
  durationMs: number;
  errorSummary: string | null; // redacted, ≤200 chars
}
```

- `runWithRequestTrace(trace, fn)` wraps the fallback loop.
- `runFallbackLoop()` records each attempt's start offset, duration, outcome and summary.
- `getRequestTrace()` reads current scope (for `X-Fallback-Detail` header).

### Outcomes

| Outcome | Meaning |
|---------|---------|
| `ok` | Attempt produced the client's response |
| `committed` | Stream flushed real bytes, then ended without a clean finish |
| `client_abort` | Client hung up mid-attempt; no failure bookkeeping ran |
| an `AttemptErrorClass` (`rate_limited`, `timeout`, `auth`, …) | Attempt failed and the loop failed over |

---

## 5. Health Endpoint (`/api/health`, `/livez`, `/readyz`, `/v1/providers`)

| Endpoint | Purpose |
|----------|---------|
| `GET /livez` | Process alive: DB reachable and encryption key loaded, else 503 (k8s liveness) |
| `GET /readyz` | Ready to serve: DB reachable and at least one enabled key with status `healthy` or `unknown`, else 503 with a `reason`. It does not look at cooldowns or rate windows: a gateway whose providers are all rate limited for a while stays ready, so an orchestrator does not restart or drain it. Use `/v1/providers` for that state |
| `GET /v1/providers` | Unified API key. Per-provider state for a meta-gateway: `{providers: [{platform, name, status, keys, resume_at?, cooling_routes?, last_error?, requests_remaining_pct?}], counts}`. `status` is `rate_limited` only when no enabled model of the provider has a usable key now (the same check routing and `/v1/models` `execution_status` use); one cooling model or key does not mark the provider. A full rate window (rpm/rpd/tpm/tpd, a provider-wide cap, a spent monthly budget) counts the same as a cooldown, because routing skips that key too. `resume_at` (only with `rate_limited`) is the earliest moment a cooling route frees up; it is absent when no route has a cooldown, i.e. when only rate windows block the provider. `cooling_routes` (optional) counts the (model, key) routes cooling now, so a `healthy` provider with some cooling routes is visible. |
| `GET /api/health` | Dashboard auth. Full status: `{platforms: [{platform, hasProvider, totalKeys, healthyKeys, rateLimitedKeys, invalidKeys, errorKeys, unknownKeys, enabledKeys}], keys: [...], quotaStates, degradation, keyStore: {decryptable}}` |

- Degraded mode reported via `degradation.getDegradationStatus()`.
- Provider health from `api_keys` statuses (healthy/unknown/rate_limited/invalid/error).

---

## 6. Routing Trace Headers (Every Response)

| Header | Value |
|--------|-------|
| `X-Request-ID` | UUID (or client `x-request-id`) |
| `X-Routed-Via` | `platform/model` (safeHeaderValue) |
| `X-Fallback-Attempts` | Failed hops before success/exhaustion |
| `X-Fallback-Trail` | `platform/model keyN=class; …` (max 10, 1KB) |
| `X-Fallback-Detail` | **Opt-in**: `platform/model keyN=outcome t=start+dur msg=summary; …` (2KB) |
| `Retry-After` | Seconds until soonest cooldown expiry (429 exhaustions) |
| `X-FreeLLM-Cache` | `HIT` / `MISS` / `OFF` (response cache) |
| `X-FreeLLM-Compress` | Compression pipeline metadata |

---

## 7. Dashboard Analytics Pages

| Page | Data Source |
|------|-------------|
| **Analytics** | `requests` + `request_hourly` + lifetime totals; response-cache stats from `GET /api/cache/stats` |
| **Models** | Per-model latency, tokens, success rate, cost savings |
| **Keys** | Per-key health, usage, cooldowns, revalidation history |
| **Logs** | `server_logs` ring + persisted (filter by level, provider, search) |

---

## 8. Key Functions (server-logs.ts)

| Function | Purpose |
|----------|---------|
| `recordLogEntry(options)` | Single ingest point (console tap, providerLog, boot preload) |
| `recordConsoleLine(level, args)` | Called by log-redaction wrapper |
| `providerLog(level, message, meta)` | Structured + stdout mirror |
| `initServerLogs()` | Force seed/preload (route calls on first poll) |
| `queryLogs(query)` | Filtered, paginated, cursor-based |
| `levelCounts()` | Dashboard badges |
| `currentMaxId()` | Cursor ceiling |
| `clearLogs()` | Empty both tiers (ID counter preserved) |
| `resetServerLogsForTest()` | Test cold-start simulation |

---

## 9. Key Functions (request-log.ts)

| Function | Purpose |
|----------|---------|
| `logRequest(platform, modelId, keyId, status, inTokens, outTokens, latencyMs, error, ttfbMs, requestedModel, servedModel, caller, failureAttribution)` | Insert request row + update `request_hourly` and lifetime totals |
| `persistRequestAttempts(trace)` | Batch insert attempt trail, keyed to the terminal row |

---

## 10. Environment Variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `RESPONSE_CACHE` | `0` | Enable response cache (opt-in) |
| `REQUEST_MAX_TOKENS_BUDGET` | `0` (off) | Per-request token ceiling |
| `FALLBACK_TIME_BUDGET_MS` | `45000` | Retry budget (affects exhaustion) |
| `MAX_CONSECUTIVE_UPSTREAM_FAILS` | `0` (off) | Circuit breaker threshold |
| `FALLBACK_MAX_ATTEMPTS` | `20` | Failover hop cap (1–100; setting `fallback_max_attempts` wins) |
| `FALLBACK_DETAIL_HEADER` | `0` | Opt-in X-Fallback-Detail |
| `COOLDOWN_PROBE_DISABLED` | `0` | Kill switch for probe job |

---

## 11. Privacy & Security

- **No PII in logs**: Request bodies never logged. Only metadata (model, platform, tokens, latency, redacted errors).
- **Redaction first**: Console wrapper redacts before `server-logs` ever sees the line.
- **Single-user design**: No multi-tenant log isolation needed.
- **Local-first**: Logs never leave the machine unless operator configures external log shipper.

---

## 12. Tables

```sql
-- Server logs (warn/error only, persists across restarts)
CREATE TABLE server_logs (
  id INTEGER PRIMARY KEY,
  level TEXT CHECK(level IN ('warn','error')),
  source TEXT, provider TEXT, model TEXT, event TEXT, request_id TEXT,
  message TEXT, created_at_ms INTEGER
);

-- Per-request analytics
CREATE TABLE requests (
  id INTEGER PRIMARY KEY,
  platform TEXT, model_id TEXT, key_id INTEGER,
  request_type TEXT, status TEXT,
  input_tokens INTEGER, output_tokens INTEGER,
  latency_ms INTEGER, ttfb_ms INTEGER,
  error TEXT, created_at TEXT,
  requested_model TEXT, served_model TEXT,
  client_ip TEXT, client_user_agent TEXT, client_agent TEXT,
  caller TEXT, model_db_id INTEGER, media_model_db_id INTEGER,
  failure_attribution TEXT, attempts_request_id INTEGER
);

-- Per-attempt trail
CREATE TABLE request_attempts (
  id INTEGER PRIMARY KEY,
  request_id INTEGER REFERENCES requests(id) ON DELETE CASCADE, ordinal INTEGER,
  platform TEXT, model_id TEXT, key_ordinal INTEGER, key_label TEXT,
  outcome TEXT, start_offset_ms INTEGER, duration_ms INTEGER,
  error_summary TEXT
);

-- Hourly aggregates (updated by logRequest in the same transaction)
CREATE TABLE request_hourly (
  hour TEXT PRIMARY KEY,
  total_requests INTEGER, success_count INTEGER, error_count INTEGER,
  input_tokens INTEGER, output_tokens INTEGER
);
```
