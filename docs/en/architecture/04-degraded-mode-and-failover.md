**English** · [简体中文](../../zh-cn/architecture/04-degraded-mode-and-failover.md)

# Degraded Mode & Failover — Deep Dive

> **Source:** `server/src/services/degradation.ts`, `server/src/lib/fallback-loop.ts`, `server/src/routes/proxy.ts`, `server/src/services/ratelimit.ts`, `server/src/services/idempotency.ts`

> **Cross-ref:** Client-facing contract for `Idempotency-Key` (header, replay/409/miss, fingerprint, TTL, curl example) lives in [`../api/02-idempotency.md`](../api/02-idempotency.md). This file notes how that replay interacts with failover.

## 1. Degraded-Mode State Machine (f412e97)

### Purpose

When a large share of enabled providers fails simultaneously, per-request probing and bandit exploration just burn retry budget on dead routes. The degraded-mode state machine tracks the **healthy-provider ratio** (driven by the scheduled health pass) and flips the gateway into a degraded state once the ratio stays below a threshold for a sustained period.

### State Machine

```
┌─────────────┐     ratio < threshold for DEGRADED_ENTRY_GRACE_MS     ┌─────────────┐
│   normal    │ ─────────────────────────────────────────────────────▶ │  degraded   │
└─────────────┘                                                       └─────────────┘
      ▲                                                                     │
      │     ratio ≥ threshold for DEGRADED_EXIT_GRACE_MS                  │
      └────────────────────────────────────────────────────────────────────┘
```

### Parameters (env-tunable)

| Variable | Default | Meaning |
|----------|---------|---------|
| `DEGRADED_HEALTHY_RATIO` | 0.5 | Fraction of providers that must have ≥1 usable key |
| `DEGRADED_MIN_PROVIDERS` | 3 | Min enabled providers for evaluation (single-provider deployments don't flap) |
| `DEGRADED_ENTRY_GRACE_MS` | 60,000 | Time below threshold before entering degraded |
| `DEGRADED_EXIT_GRACE_MS` | 120,000 | Time above threshold before exiting (longer = hysteresis) |

### Health Snapshot

```typescript
interface HealthSnapshot {
  healthyProviders: number  // enabled providers with ≥1 key in {healthy, unknown}
  totalProviders: number    // enabled providers with ≥1 key (any status)
  ratio: number             // healthy / total (1 if total=0)
}
```

- `unknown` counts as healthy (unprobed key = usable until probe says otherwise).
- Computed from `api_keys` table on every health pass + on demand (dashboard, router entry).

### Behavioral Changes in Degraded Mode

| Aspect | Normal | Degraded |
|--------|--------|----------|
| Bandit exploration | 10% floor (if enabled) | **Disabled** — sticks to scored order of remaining healthy providers |
| Router | `isDegraded()` checked at route time | Same |
| Health endpoint | Reports `state: 'normal'` | Reports `state: 'degraded', degradedAt: timestamp` |
| Logging | — | `console.warn` on entry, `console.log` on exit |

### API

```typescript
isDegraded(): boolean                    // read-only, used by router
getDegradationStatus(): DegradationStatus // {healthyProviders, totalProviders, ratio, state, degradedAt}
updateDegradationState(now?): DegradationStatus // call after every health pass
resetDegradationState()                  // tests, post-start re-probe
```

---

## 2. Retry Budget & Hedging (1d2226a)

### Wall-Clock Retry Budget

- **Default**: 45 s (`FALLBACK_TIME_BUDGET_MS`, setting `fallback_time_budget_ms`, 0 = disabled).
- **Checked BEFORE starting each retry** (attempt ≥ 1). Attempt 0 always runs; attempt 1 always runs (so failover is structurally possible even when attempt 0 consumes the whole budget).
- **Exhaustion rendering**: `timedOut: true` + `budgetMs` in `ExhaustionContext` → message includes "(stopped early: retry time budget 45s exceeded)" (on the 429 path: "(retry time budget 45s exceeded)").

### Hedging (Abort In-Flight)

> Pre-v2: budget only refused to *start* the next retry. A stalled attempt could run for minutes, blocking the chain.
>
> **v2 (1d2226a)**: When budget expires mid-attempt, `abortInFlight()` cancels the upstream fetch via `AbortController` (threaded as `CompletionOptions.signal`).

```typescript
// In fallback-loop.ts
abortInFlight: () => hedgeAbort.abort(newHedgeAbortError())
```

- `HedgeAbortError` is **non-provider-health** → no cooldown, no penalty, no limit learning. Exception: when the aborted attempt alone ran for ≥75% of the budget (`HEDGE_BENCH_MIN_SILENT_FRACTION`), it is booked as an ordinary retryable failure (cooldown and penalty).
- Renders `timedOut` exhaustion (not a provider failure).
- Streaming surfaces call `ctx.disarmHedge()` on first byte / header flush — past that point the answer is on its way, killing it would truncate a healthy response for no failover benefit.

### Circuit Breaker Guardrail

- `max_consecutive_upstream_fails` (setting `max_consecutive_upstream_fails`, default 0 = disabled).
- Hop cap: `fallback_max_attempts` (setting `fallback_max_attempts` / env `FALLBACK_MAX_ATTEMPTS`, default 20, validated to [1, 100], #2494). The wall-clock budget above remains the real time bound.
- Counts consecutive retryable upstream failures across the attempt loop.
- Trips → `breakerFails` in `ExhaustionContext` → **503 service_unavailable** with "upstream_unhealthy" code.
- "The enabled pool looks unhealthy right now, so the remaining candidates were skipped instead of burning quota on them."

---

## 3. X-Fallback-Detail Header (8cb75ac)

### Purpose

`X-Fallback-Trail` tells **which hops burned and why**. `X-Fallback-Detail` adds **how long they cost** — the part an agent cannot reconstruct (a 40s response: one provider stalled 39s vs four failed fast).

### Format

```
X-Fallback-Detail: platform/model keyN=outcome t=startOffset+durationMs msg=summary; +N more
```

- **Per-hop timings** + redacted provider message.
- **Opt-in**: `FALLBACK_DETAIL_HEADER=1` or setting `expose_fallback_detail_header` (the setting wins).
- **Budget**: 2048 chars total, 120 chars per message summary, max 10 hops shown.
- **Only failed hops**: the currently-serving hop isn't knowable while headers are open (recorded after dispatch returns).

### Example

```
X-Fallback-Detail: google/gemini-2.5-pro key1=rate_limited t=0+1205ms msg=429 Quota exceeded; groq/llama-3.3-70b key2=upstream_error t=1205+3450ms msg=503 Service unavailable; +1 more
```

### Implementation

```typescript
// fallback-loop.ts
formatAttemptDetail(records: AttemptTraceRecord[]): string
// AttemptTraceRecord: {platform, modelId, keyOrdinal, outcome, startOffsetMs, durationMs, errorSummary}

// Set on response (before flush):
if (isFallbackDetailHeaderEnabled() && records?.length) {
  res.setHeader('X-Fallback-Detail', safeHeaderValue(formatAttemptDetail(records), 2048));
}
```

---

## 4. Bare Safe/Unsafe Classification Failover (a961d93)

### Problem

Some relays (today only Kilo) emit a bare `"safe"` or `"unsafe"` classification word as the **entire completion** instead of the requested answer. This is an upstream content filter, not the model's output.

### Fix

```typescript
// proxy.ts, after non-stream completion:
const text = completionTextFromChat(result);
if (!text) { throw empty completion... }

// #809: fail over on relay's bare classification output
if (isUpstreamClassificationOutput(text, route.platform)) {
  throw Object.assign(
    new Error(`empty completion from ${route.displayName} (upstream classification output)`),
    result.choices?.[0]?.finish_reason === 'length' ? { skipBench: true } : {},
  );
}
```

- `isUpstreamClassificationOutput(text, platform)` checks for exact `"safe"` / `"unsafe"` (case-insensitive, trimmed) on the platforms in `CLASSIFICATION_RELAY_PLATFORMS` (today only `kilo`). On any platform it also matches a short in-band relay quota notice ("to prevent abuse of free resources…").
- Treated like an empty completion: **fail over**, `skipBench: true` when `finish_reason === 'length'` (reasoning consumed budget).
- Streaming path: same check on accumulated text at stream end.

---

## 5. Unified Fallback Loop (`lib/fallback-loop.ts`)

### Shared by All Surfaces

| Surface | Route | Dispatch |
|---------|-------|----------|
| `/v1/chat/completions` | `proxy.ts` | SSE streaming + non-stream |
| `/v1/responses` | `responses.ts` | Responses API framing |
| `/v1/messages` | `anthropic.ts` | Anthropic SSE events |
| `/v1/completions` | `proxy.ts` | Legacy text_completion SSE |

### Loop Contract

```typescript
interface FallbackHooks {
  maxRetries?: number;              // default getFallbackMaxAttempts() (20)
  timeBudgetMs?: number;            // default getFallbackTimeBudgetMs()
  breakerLimit?: number;            // default getMaxConsecutiveUpstreamFails()
  attemptLog?: AttemptRecord[];     // mutated, used for X-Fallback-Trail
  state: FallbackState;             // skipKeys, skipModels, skipPlatforms
  clientGone?: () => boolean;       // checked before each retry
  abortInFlight?: () => void;       // hedging (v2)
  route(attempt): RouteResult;      // throws RouteError on synchronous exhaustion
  dispatch(route, attempt, ctx): Promise<'done' | 'committed'>;
  logFailure(route, err, attempt): void;
  onFatal(route, err, attempt): void;           // non-retryable → 502
  onRoutingExhausted(lastError, routeErr, exhaustion, info): void; // zero attempts
  onExhausted(exhaustion, info): void;          // retries exhausted
}
```

### Attempt Classification (recordRetryableFailure)

| Error | Skip Scope | Cooldown | Model Penalty | Limit Learn |
|-------|------------|----------|---------------|-------------|
| 401 invalid key (also a 403 that says the API key is invalid) | key | 5 min | no | no |
| 402 payment required (also an empty wallet sent as 429/403) | **key, every model of the platform** (#1239) | 24h | no (#2271) | no |
| 403 account suspended | **key, every model of the platform**; platform for this request | 24h | no (#2271) | no |
| 403 model forbidden, or the plan does not cover the model | **model** | 24h | light (1)\* | no |
| 403 the account must do something first: link Discord, verify an e-mail address, add a card (#2706) | key | 24h | no | no |
| streak of 402s or of bare 403s on one key (#2490, #2429) | **key, every model of the platform** | 24h | same as the single failure | no |
| 429 daily exhausted | model+key | Retry-After, else next UTC midnight (Gemini: next midnight Pacific, never shorter) | **heavy (3)**\* | yes |
| 429 transient (rpm/tpm) | key | 90s / ladder | heavy (3)\* | yes |
| 5xx / timeout / transport | **platform** (#788) | 90s / ladder | light (1)\* | no |
| empty completion (reasoning only) | **model** (#2519) | exempt when `finish_reason=length` (until 3 in a row) | no | no |
| context too large (also a free-model input cap, #2520) | model | — | no | yes (context window) |
| response_format ignored | model | — | no | no |
| invalid tool arguments | key | — | no | no |

\* Only when no other usable key of the model remains. With provider-moment attribution on (`routing_provider_moment_attribution`), 429 / 5xx / timeout / transport failures get no model penalty.

### Model-Level Failure Benching (#806)

- 3 retryable failures across keys within 15 min → bench model on **all its keys** for 10 min (heuristic, probe-eligible).
- Key- and account-scoped failures (401, 402, account suspended) and APINex check-in do not count: they say nothing about the model (#2271).
- A served request clears the failure window.

### Empty-Completion Streak Limit (#751)

- 3 consecutive reasoning-truncated completions on same model+key → exemption lifts → normal cooldown/penalty/limit-learning applies.
- Reset on success or normally-penalized failure.

### Provider-Level Skip (#788)

- 5xx / timeout / transport / degraded → `skipPlatforms.add(platform)`.
- A 5xx that names one busy model (Google: "This model is currently experiencing high demand") rules out only that model (#1757). After two different busy models on one platform (`BUSY_MODELS_PLATFORM_LIMIT`), the other providers go first, and the busy platform is tried again only when none of them can serve (#2779).
- Whole provider ruled out for this request — loop moves to next provider instead of burning one hop per key.

### Exhaustion Rendering (exhaustedRetryError)

**Most-specific-first aggregation over attempt classes:**

1. **All auth** → 502 `provider_error` (`provider_authentication_failed`) — distinct from rate-limit, never blames client key.
2. **All context_too_large** → 413 `invalid_request_error` (`context_length_exceeded`).
3. **All model_not_found** → 404 `invalid_request_error` (`model_not_found`).
4. **Last error = degraded 400** (NVIDIA NIM) → 503 `service_unavailable` (`provider_degraded`).
5. **All provider_bad_request** (or legacy no-trail, last error = provider bad request) → 400 `invalid_request_error` (`provider_rejected_request`). A mixed trail with only some bad-request hops falls through to 9 — the last hop's shape alone never blames the caller's request (#1239).
6. **All method_not_allowed** (405 from the relay entrance) → 502 `provider_error` (`upstream_failed`), with a message that names the entrance, not the request.
7. **Circuit breaker** → 503 `service_unavailable` (`upstream_unhealthy`).
8. **All UNAVAILABLE_UNTIL_KNOWN_TIME** (rate_limited, daily_quota_exhausted, out_of_credits, forbidden) → 429 `rate_limit_error` (`rate_limit_exceeded`) with `retryAtMs` + `Retry-After`.
9. **Mixed/other** → 502 `provider_error` (`upstream_failed`) — never 500 (our bugs). The message carries a per-class tally (`provider_bad_request ×5, out_of_credits ×3`) and only says "not a problem with your request" when no hop was a provider-side request rejection.

**Refused account or plan (#2706):** when a 403 that says what the user must do is the only thing in the way on every route, the answer is 400 `permission_error` (`provider_account_action_required`). It quotes the provider and has no `Retry-After`. Requests during the 24h bench get the same answer: `getAccountRefusal` reads the reason back from the request log. It is a 400 because coding agents read a 403 as a problem with their own login. In a mixed chain, 8 and 9 apply, and the 429 counts only the other routes.

**Synchronous exhaustion (zero attempts):** `routingExhaustionBody(routeErr)` maps diagnostics to same taxonomy:
- All config (no key, no provider) → 400 `no_providers_configured`, because agents resend a 503 many times before they show it; 503 while an enabled key is only failing its health check
- All too_large (+ config) → 413 `context_length_exceeded`
- Some time_bound, rest config/too_large → 429 with `retryAtMs`
- Else → 429 `routing_exhausted`

---

## 6. Attempt Trail & Headers

### X-Fallback-Attempts

Count of failed hops before this response (on success AND exhaustion).

### X-Fallback-Trail

```
platform/model key1=class; platform/model key2=class; +N more
```

- `class` ∈ `AttemptErrorClass` (auth, out_of_credits, daily_quota_exhausted, model_not_found, forbidden, context_too_large, provider_bad_request, method_not_allowed, empty_completion, format_ignored, invalid_tool_arguments, timeout, rate_limited, upstream_error, error).
- Max 10 shown, 1024 char cap.

### X-Fallback-Detail (opt-in)

See §3 above.

---

## 7. Key Functions (degradation.ts)

| Function | Purpose |
|----------|---------|
| `computeHealthSnapshot()` | Reads `api_keys` → `{healthyProviders, totalProviders, ratio}` |
| `updateDegradationState(now)` | State machine step, called after health pass |
| `isDegraded()` | Router gate |
| `getDegradationStatus()` | Dashboard + health endpoint |
| `resetDegradationState()` | Tests / boot re-probe |

---

## 8. Key Functions (fallback-loop.ts)

| Function | Purpose |
|----------|---------|
| `runFallbackLoop(hooks)` | Main loop |
| `newFallbackState()` | Fresh `{skipKeys, skipModels, skipPlatforms}` |
| `cooldownDecisionForError(route, err)` | Ladder + Retry-After + provenance |
| `recordRetryableFailure(route, err, state, now)` | Full bookkeeping |
| `recordAuthFailure(route, state)` | 401: skip key, 5min bench, trigger revalidation |
| `recordUpstreamSuccess(route, tokens)` | Account + clear streaks + mark key healthy |
| `exhaustedRetryError(lastError, maxRetries, ctx)` | Honest terminal status + body |
| `routingExhaustionBody(routeErr)` | Zero-attempt exhaustion from diagnostics |
| `setFallbackHeaders(res, failedAttempts, trail)` | X-Fallback-Attempts + X-Fallback-Trail |
| `setExhaustionHeaders(res, body)` | Retry-After from `retryAtMs` |
| `formatAttemptTrail(attempts)` | Attempt trail inside exhaustion messages (`keyN: class`); the header value is built in `setFallbackHeaders` |
| `formatAttemptDetail(records)` | X-Fallback-Detail value |
| `isFallbackDetailHeaderEnabled()` | Settings → env → false |
| `getFallbackTimeBudgetMs()` | Settings → env → 45s |
| `msUntilNextUtcMidnight()` | Daily-quota bench when there is no Retry-After (non-Google) |
| `msUntilNextPacificMidnight()` | Daily-quota bench for Google (Gemini resets at midnight Pacific) |

---

## 9. Flow: Request Enters Degraded Gateway

```
request → /v1/chat/completions
  ├─ isDegraded() = true
  │   └─ router: exploration DISABLED, scored order only
  ├─ runFallbackLoop()
  │   ├─ attempt 0: route() → best healthy model
  │   ├─ dispatch() → 429 daily exhausted
  │   │   └─ recordRetryableFailure() → cooldown (authoritative: Retry-After, else next UTC midnight; Gemini: midnight Pacific)
  │   │   └─ skipKeys.add() (daily exhausted = this model+key)
  │   ├─ attempt 1: route() → next healthy (skipKeys honored)
  │   ├─ ... budget check before each retry ...
  │   ├─ budget exceeded mid-attempt 3
  │   │   └─ abortInFlight() → HedgeAbortError
  │   │   └─ loop stops, timedOut exhaustion
  │   └─ onExhausted() → 429 with X-Fallback-Detail + Retry-After
  └─ response headers: X-Fallback-Attempts, X-Fallback-Trail, X-Fallback-Detail
```

---

## 10. Idempotency-Key Replay — Failover Interaction

> Full client contract: [`../api/02-idempotency.md`](../api/02-idempotency.md). This section is the architecture cross-ref.

### Where it sits in the request path

```
request → /v1/chat/completions
  ├─ [BEFORE routing, after the response-cache lookup] Idempotency lookup  (proxy.ts:~2488-2535)
  │   ├─ hit + fingerprint matches  → replay 200 with X-Routed-Via: idempotency (zero cost, no routing)
  │   ├─ hit + fingerprint differs → 409 idempotency_key_conflict (fail fast, no provider hit)
  │   └─ miss / streaming / no key → runFallbackLoop() → provider
  └─ [AFTER success, non-stream only] Persist response if finish_reason !== 'length'
      └─ storeIdempotencyResult(keyHash, fingerprint, 200, body)  (proxy.ts:~3461-3476)
```

The lookup happens **after** the response-cache lookup (a cache `HIT` returns first; the cache is keyed by request content, idempotency is caller-scoped per key hash) and **before** `newFallbackState()` — a replay never enters the fallback loop, never touches `routeRequest`, and never consumes a quota lease.

### What is stored / replayed

- Only a `SHA-256(key)` + `SHA-256(canonical model+messages+temperature/top_p/max_tokens/tools/tool_choice + generation options: stop, parallel_tool_calls, sampling params)` fingerprint are persisted; the raw key is never stored (`hashIdempotencyKey`, `computeIdempotencyFingerprint` in `server/src/services/idempotency.ts:46-70`).
- `response_status` + `response_body` (the sanitized `outboundBody` that the client received) are replayed verbatim. Replays carry no `X-Fallback-*` headers and do not write analytics rows — same zero-cost semantics as a cache `HIT`.
- Streaming (`stream: true`) and truncated turns (`finish_reason === 'length'`) are never stored — consistent with the response cache.

### In-flight NOT deduplicated (95bc46f)

A second request with the same `Idempotency-Key` arriving **while the first is still in flight** does **not** coalesce: only **completed** claims are claimable, so both execute. The second `storeIdempotencyResult` replaces the first. Guarding the window would require a `pending` claim with a short TTL so a crash cannot wedge a key for 24 h — deliberately out of scope (`idempotency.ts:17-20`).

### TTL & expiry

- `IDEMPOTENCY_TTL_MS` (default `24 h`, `idempotencyTtlMs()` in `idempotency.ts:40-42`, `envNum` guard) sets `expires_at_ms = now + ttl`.
- Expired rows are lazily swept per `key_hash` at the next `storeIdempotencyResult` (`DELETE WHERE key_hash = ? AND expires_at_ms <= ?`) plus the `idx_idempotency_claims_expires` index; a lookup where `expires_at_ms <= now` is a `miss`.

### Interaction with degraded mode & hedging

- An `idempotency` replay bypasses `isDegraded()` entirely — it is already a success and does not consult the router's exploration gate.
- A `miss` that then enters the fallback loop is subject to the normal degraded-mode rules (exploration disabled, retry budget, hedging via `abortInFlight`). The `409` path never enters the loop.
- `HedgeAbortError` and other non-provider-health failures that cause `timedOut` exhaustion do not persist a claim for that `Idempotency-Key` — the attempt did not succeed.

See [`../api/02-idempotency.md`](../api/02-idempotency.md) for the header contract, fingerprint details, `409` body, per-field TDD, and a full `curl` retry example.