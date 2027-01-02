import { nextMonthResetAt } from '../services/key-budget.js';
import { benchCloudflareAccount } from '../services/cloudflare-daily-quota.js';
// One shared provider retry/fallback loop for every OpenAI-, Responses- and
// Anthropic-shaped chat surface (routes/proxy.ts legacy /completions and
// /chat/completions, routes/responses.ts, routes/anthropic.ts). Each surface
// used to carry its own ~150-line copy of the attempt loop, and the copies had
// drifted (a 403 that was benched for a day on three surfaces but only 90s on
// /v1/responses; an exhaustion body that returned a 400 for a provider-invalid
// request on three surfaces but always 429 on /v1/messages; a Retry-After that
// was honored everywhere except /v1/responses). This module is the single
// source of truth for the parts that MUST behave identically — cooldown
// selection, per-key failure bookkeeping, exhaustion status — while each
// surface keeps its own request/stream translation as a thin `dispatch` adapter.
//
// Almost pure control-flow + accounting: no Express, no wire-format knowledge.
// The per-surface bytes (SSE framing, error-body shape, context handoff, group
// routing) live in the caller's hooks. The one side effect beyond bookkeeping is
// the fire-and-forget key revalidation kicked off on an upstream 401 (below).

import type { RouteResult } from '../services/router.js';
import {
  recordRateLimitHit,
  recordModelFailure,
  recordSuccess,
  hasOtherUsableKey,
  routableKeyIdsForModel,
  formatResetEta,
  formatPausedKeysMessage,
  isProviderMomentAttributionEnabled,
  NO_KEY_QUEUE,
} from '../services/router.js';
import { safeHeaderValue } from './header-value.js';
import { logVisionBlocked } from './vision-gate.js';
import { blockCause } from './block-cause.js';
import type { BaseBlockCause, BlockCause } from './block-cause.js';
import {
  recordRequest,
  recordTokens,
  setCooldown,
  capCooldownMs,
  getAccountRefusal,
  getPaymentRequiredRefusal,
  getActiveCooldownsForKeys,
  getCooldownDecisionForLimit,
  getSoonestCooldownExpiry,
  getPausedKeysSummary,
  summarizePausedRoutes,
  type PausedKeysSummary,
  type PausedRoute,
  getPaymentRequiredCooldownMs,
  getModelForbiddenCooldownMs,
  learnLimitFromError,
  learnContextWindowFromError,
  nextDailyReset,
  pacificMidnight,
  PAYMENT_REQUIRED_COOLDOWN_MS,
  MAX_KEY_CONCURRENCY_WAIT_MS,
  type CooldownDecision,
  type CooldownSource,
} from '../services/ratelimit.js';
import {
  isRetryableError,
  isRateLimitSignal,
  isKeyAuthError,
  isClientAbortError,
  isHedgeAbortError,
  isDailyQuotaExhaustedError,
  isPaymentRequiredError,
  isModelNotFoundError,
  isModelAccessForbiddenError,
  isBareForbiddenError,
  isAccountSuspendedError,
  isAccountRefusalError,
  isProviderBadRequestError,
  isProviderDegradedError,
  isProviderLevelError,
  isModelScopedOverloadError,
  isProviderMomentFailure,
  isContextTooLargeError,
  isBodySizeLimitError,
  isTimeoutErrorText,
  isStreamTruncatedError,
  isMethodNotAllowedError,
  isHostConnectionError,
  isKeyScopedFailure,
  isAccountScopedModelNotFound,
} from './error-classify.js';
import { sanitizeProviderErrorMessage, summarizeAttemptError } from './error-redaction.js';
import { benchForTools, clearToolRejections, noteToolRejection, toolCapabilityKey } from './tool-capability.js';
import { parseProviderReportedSize } from './provider-size-parser.js';
import { checkKeyHealth, markKeyHealthyFromRequest } from '../services/health.js';
import { noteModelRetirementSignal } from '../services/model-retirement.js';
import { providerLog } from './server-logs.js';
import { getDb, getSetting } from '../db/index.js';
import { customEndpointKeyIds } from '../services/custom-endpoint.js';
import { newBreaker, recordBreakerFailure, getFallbackMaxAttempts, DEFAULT_FALLBACK_MAX_ATTEMPTS } from './guardrails.js';
import { getRequestTrace, newRequestTrace, runWithRequestTrace, type AttemptOutcome, type AttemptTraceRecord, type RequestTrace } from './attempt-trace.js';
import { logRequest, persistRequestAttempts } from './request-log.js';
import { withKeyProxy, withModelEgress } from './proxy.js';
import { runWithUpstreamWatch, type UpstreamStreamWatch } from './upstream-watch.js';
import { getEndpointTimeBudgetMs } from './ttfb-budget.js';
import { learnOutputCapFromError, learnedOutputCap } from './output-cap.js';

// Every surface caps failover hops at the same number. The cap itself is
// operator-tunable (#2494): the fallback_max_attempts setting (then the
// FALLBACK_MAX_ATTEMPTS env var) overrides this default, validated to
// [1, 100] in lib/guardrails.ts. This constant remains the default value.
export const FALLBACK_MAX_RETRIES = DEFAULT_FALLBACK_MAX_ATTEMPTS;

// ── Model-level failure benching ─────────────────────────────────────────────
// A model that keeps failing upstream (429/5xx/empty-stream/timeout, a 403 for
// its tier) must not keep being picked by auto-routing. Key- and
// account-scoped failures (402, a suspended plan, an invalid key) never count:
// they say nothing about the model (#2271). Every dead-end attempt wastes
// seconds of user-visible latency. The per-key cooldown above benches the *key*; this
// is the model-level counterpart — a sliding window of failures *across keys*
// that benches the whole MODEL once the streak is convincing. The window counts
// across keys, so the bench must span keys too: benching only the key that
// happened to fail last leaves every sibling key serving the same sick model
// until each one trips its own streak. Recovery stays automatic: the bench is
// 'heuristic', the only source the cooldown-probe job may clear early, and it
// re-validates each benched key once half the bench has been served (the probe
// exercises the credential, not the model, so a model still sick behind a good
// key simply re-trips the streak). Client-cancels never reach
// recordRetryableFailure (the loop returns on isClientAbortError before this
// bookkeeping), so they don't count.
export const MODEL_FAILURE_WINDOW_MS = 15 * 60 * 1000;   // sliding window: 15 min
export const MODEL_FAILURE_THRESHOLD = 3;         // failures within window
export const MODEL_FAILURE_COOLDOWN_MS = 10 * 60 * 1000; // bench duration: 10 min
const modelFailureTimestamps = new Map<number, number[]>(); // model_db_id → times

/** Record one retryable upstream failure for a model. Once the sliding window
 *  holds ≥ MODEL_FAILURE_THRESHOLD failures, bench the model on EVERY key that
 *  can route to it so the model sinks out of routing until upstream heals, then
 *  reset the counter (one bench per streak). */
function noteModelFailure(route: RouteResult, now: number): void {
  const window = (modelFailureTimestamps.get(route.modelDbId) ?? [])
    .filter(t => now - t < MODEL_FAILURE_WINDOW_MS);
  window.push(now);
  modelFailureTimestamps.set(route.modelDbId, window);
  if (window.length < MODEL_FAILURE_THRESHOLD) return;
  // Fall back to the failing key alone when the model's key set can't be read
  // (model row gone, DB unavailable) — a narrower bench beats none.
  const keyIds = routableKeyIdsForModel(route.modelDbId);
  const targets = keyIds.length > 0 ? keyIds : [route.keyId];
  const benchUntil = now + MODEL_FAILURE_COOLDOWN_MS;
  const active = getActiveCooldownsForKeys(targets, now);
  for (const keyId of targets) {
    // Never SHORTEN an existing bench: a provider-stated reset or an escalated
    // ladder step outlasting this window knows more than this heuristic does,
    // and overwriting it would also drop its non-probeable provenance.
    const current = active.get(keyId)
      ?.find(c => c.platform === route.platform && c.modelId === route.modelId);
    if (current && current.expiresAtMs >= benchUntil) continue;
    setCooldown(route.platform, route.modelId, keyId, MODEL_FAILURE_COOLDOWN_MS, 'heuristic');
  }
  modelFailureTimestamps.delete(route.modelDbId);
}

/** A served request is the strongest counter-evidence: clear the failure
 *  window so a recovered model is not benched for a stale streak. */
function clearModelFailure(route: RouteResult): void {
  modelFailureTimestamps.delete(route.modelDbId);
}

/** Bench one key on every enabled model of its platform it can route to (the
 *  route's own model is benched by the caller). For KEY-level verdicts only —
 *  an account suspension, an empty shared wallet, a daily check-in — never for
 *  a model-level one or a generic 402 (#2309).
 *  Also rules the key out on those models for the rest of THIS request via
 *  skipKeys, so the next hop cannot land on the same account.
 *  Never throws: an unreadable catalog leaves the narrower per-route bench in
 *  place.
 */
function benchKeyAcrossPlatform(
  route: RouteResult,
  durationMs: number,
  source: CooldownSource,
  skipKeys: Set<string>,
  reason: string,
): void {
  let modelIds: string[] = [];
  try {
    const db = getDb();
    // A custom endpoint's models belong to one of its keys but every key on
    // the same base_url routes them (#619), so a sibling key's bench must
    // cover them too.
    const ownerIds = route.platform === 'custom' ? [...customEndpointKeyIds(db, route.keyId)] : [route.keyId];
    modelIds = (db.prepare(
      `SELECT model_id FROM models WHERE platform = ? AND enabled = 1 AND (key_id IS NULL OR key_id IN (${ownerIds.map(() => '?').join(', ')}))`,
    ).all(route.platform, ...ownerIds) as { model_id: string }[]).map(r => r.model_id);
  } catch (dbErr: any) {
    console.warn(`[FallbackLoop] could not list ${route.platform} models to bench key ${route.keyId}: ${dbErr?.message ?? dbErr}`);
    return;
  }
  let benched = 0;
  for (const modelId of modelIds) {
    if (modelId === route.modelId) continue;
    setCooldown(route.platform, modelId, route.keyId, durationMs, source);
    skipKeys.add(`${route.platform}:${modelId}:${route.keyId}`);
    benched++;
  }
  console.warn(`[FallbackLoop] ${route.platform} key ${route.keyId} ${reason}; benched it on ${benched + 1} model(s) for ${durationMs < 120_000 ? `${Math.round(durationMs / 1000)}s` : `${Math.round(durationMs / 60_000)}min`}`);
}

/** HuggingFace's free-tier router credit is one wallet for every model (#1239). */
export function isSharedWallet402Platform(platform: string): boolean {
  return platform === 'huggingface';
}

function shouldBenchPaymentRequiredAcrossPlatform(route: RouteResult, err: any): boolean {
  return isApinexCheckinRequired(route.platform, err) || isSharedWallet402Platform(route.platform);
}

// ── Dead-key streaks: 402 (#2490) and bare 403 (#2429) ───────────────────────
// A generic 402 benches only the route that failed (#2309): a wallet that is
// merely low still serves a smaller prompt or a cheaper sibling model. But a
// wallet that is EMPTY 402s on every model, and per-route benching then walks
// the key's whole catalog one dead hop at a time (one custom key: 491 x 402 on
// 380 models in 16.5 h, 0 successes). A 403 with no reason is the same puzzle:
// one gated model, or a banned key that answers "Forbidden" on all of them. So
// count each key's failures of each kind: once one key has
// KEY_STREAK_MIN_ERRORS of them on at least KEY_STREAK_MIN_MODELS distinct
// models within KEY_STREAK_WINDOW_MS, with no success on that key in between,
// bench the key on every model of its platform like an account-level verdict.
// Any success on the key resets both streaks, so a key that still serves
// anything keeps the per-route default.
// The streak must also span KEY_STREAK_MIN_SPAN_MS: one large request can hop
// across five expensive (or tier-gated) models in a second (or a wave of
// parallel requests can) before a working model would have served it, and that
// burst alone must not bench a working key for a day.
// The two kinds never add up: a low wallet plus a few gated models is a normal
// working key, and neither half is proof on its own.
export const KEY_STREAK_WINDOW_MS = 60 * 60 * 1000;  // sliding window: 1 h
export const KEY_STREAK_MIN_ERRORS = 5;               // failures within window
export const KEY_STREAK_MIN_MODELS = 3;               // distinct models among them
export const KEY_STREAK_MIN_SPAN_MS = 10 * 60 * 1000; // first to last failure: 10 min
type KeyStreaks = Map<number, { at: number; modelId: string }[]>; // key id → failures
const keyCreditStreaks: KeyStreaks = new Map();
const keyForbiddenStreaks: KeyStreaks = new Map();

/** Record one per-route failure for a key and escalate to a key-wide bench once
 *  the streak is convincing (see above). */
function noteKeyStreakFailure(
  streaks: KeyStreaks,
  route: RouteResult,
  decision: CooldownDecision,
  skipKeys: Set<string>,
  now: number,
): void {
  const streak = (streaks.get(route.keyId) ?? [])
    .filter(e => now - e.at < KEY_STREAK_WINDOW_MS);
  streak.push({ at: now, modelId: route.modelId });
  streaks.set(route.keyId, streak);
  if (streak.length < KEY_STREAK_MIN_ERRORS) return;
  const models = new Set(streak.map(e => e.modelId)).size;
  if (models < KEY_STREAK_MIN_MODELS) return;
  if (now - streak[0]!.at < KEY_STREAK_MIN_SPAN_MS) return;
  streaks.delete(route.keyId);
  const [verdict, status] = streaks === keyCreditStreaks ? ['is out of credits', '402'] : ['looks banned', 'bare 403'];
  benchKeyAcrossPlatform(route, decision.durationMs, decision.source, skipKeys,
    `${verdict} (${streak.length} x ${status} on ${models} models, no success)`);
}

/** A served request on a key proves it is neither broke nor banned: its 402 and
 *  bare-403 streaks start over. Called by every success path that books
 *  failures through applyCooldownForError (the fallback loop and fusion). */
export function clearKeyStreaks(keyId: number): void {
  keyCreditStreaks.delete(keyId);
  keyForbiddenStreaks.delete(keyId);
}

/** Drop every key's streaks. Module state outlives a test case. */
export function resetKeyStreaks(): void {
  keyCreditStreaks.clear();
  keyForbiddenStreaks.clear();
}

/**
 * The cooldown for one failed attempt, shared by the fallback loop and the
 * fusion panel so both book a failure the same way: bench the model+key with
 * cooldownDecisionForError, extend a Workers AI daily-neurons verdict to the
 * whole Cloudflare account, and extend an ACCOUNT verdict (a suspended plan,
 * an empty shared wallet) to the key's other models on the platform. Returns
 * the decision so the caller can reuse its duration and provenance.
 */
export function applyCooldownForError(route: RouteResult, err: any, skipKeys: Set<string>, now: number = Date.now()): CooldownDecision {
  const decision = cooldownDecisionForError(route, err);
  setCooldown(route.platform, route.modelId, route.keyId, decision.durationMs, decision.source);
  // Workers AI's daily neurons pool is per ACCOUNT: bench every model on every
  // token of the same account with this route's own duration and provenance.
  if (route.platform === 'cloudflare') benchCloudflareAccount(route.apiKey, err, decision.durationMs, decision.source);
  // A suspended ACCOUNT fails every model behind the key identically. The
  // per-route cooldown above benches only the model that happened to be
  // tried, so the next request picks the platform's next model and pays the
  // same round trip again — on a platform with a large catalog that is the
  // whole failover budget, every request, until each model has tripped
  // separately. Bench the key across the platform's catalog in one go.
  if (isAccountSuspendedError(err)) {
    benchKeyAcrossPlatform(route, decision.durationMs, decision.source, skipKeys, 'reports the account suspended');
  } else if (isPaymentRequiredError(err) && shouldBenchPaymentRequiredAcrossPlatform(route, err)) {
    // Default: a 402 cools only the route that failed (#2309: ElectronHub
    // "this request would exceed remaining balance" still serves a smaller
    // prompt on sibling models). Cross-model bench is for account gates:
    // APINex daily check-in, and shared-wallet providers (HuggingFace, #1239).
    benchKeyAcrossPlatform(route, decision.durationMs, decision.source, skipKeys,
      isApinexCheckinRequired(route.platform, err) ? 'requires daily website check-in' : 'is out of credits (402)');
  } else if (isPaymentRequiredError(err) && decision.source === 'credit') {
    // A per-route 402 still counts toward the key's empty-wallet streak
    // (#2490): many models, no success, and the whole key is benched.
    noteKeyStreakFailure(keyCreditStreaks, route, decision, skipKeys, now);
  } else if (isBareForbiddenError(err)) {
    // Same for a 403 that gives no reason (#2429): the model bench above, plus
    // a count toward the key's own streak.
    noteKeyStreakFailure(keyForbiddenStreaks, route, decision, skipKeys, now);
  }
  return decision;
}

// ── Wall-clock retry budget ──────────────────────────────────────────────────
// Serial failover has no time bound of its own: the observed worst case was a
// 38.8s TTFB over 11 attempts, and the theoretical worst is maxRetries x the
// per-attempt HTTP timeout. The budget is checked before STARTING each retry
// and, when abortInFlight is available, while waiting for its first byte.
// Successful endpoint TTFB history can widen the configured base budget.
// The first attempt always runs, and so does the FIRST retry: when
// attempt 0 alone consumes the whole budget (a slow-failing model), refusing
// attempt 1 would make failover structurally impossible for exactly the
// requests that need it (#751). The budget stops attempts >= 2 only.
// 0 disables the budget entirely.
// Precedence mirrors the response cache: the settings-table value wins when
// present (runtime-tunable), then the env var, then the default.
export const DEFAULT_FALLBACK_TIME_BUDGET_MS = 45_000;

// #1642: streaming surfaces hold reasoning-only output uncommitted so a dead
// attempt fails over invisibly, but the client hears nothing meanwhile and
// idle-watchdog clients (Claude Code) hang up. Once an attempt has been
// reasoning this long it has proven alive, so it commits (headers, status and
// X-Routed-Via for THIS attempt) and keeps the stream audibly alive; a later
// failure takes the surface's normal mid-stream error path.
export const REASONING_HOLD_MAX_MS = 15_000;
// Share of the wall-clock budget an aborted attempt must have been silent for
// before the hedge abort counts as provider health rather than bad luck. An
// attempt late in a ladder inherits only the scraps of the budget its
// predecessors left, and killing it proves nothing about that route; one that
// owned most of the window and still sent no first byte is stalled. Kept a
// fraction rather than a constant because the budget IS the declared patience
// — raising FALLBACK_TIME_BUDGET_MS should raise the evidence bar with it.
export const HEDGE_BENCH_MIN_SILENT_FRACTION = 0.75;
export const FALLBACK_TIME_BUDGET_SETTING = 'fallback_time_budget_ms';

export function getFallbackTimeBudgetMs(): number {
  let stored: string | undefined;
  try {
    stored = getSetting(FALLBACK_TIME_BUDGET_SETTING);
  } catch {
    stored = undefined; // DB not ready — never throw on the proxy hot path
  }
  const candidates = [stored, process.env.FALLBACK_TIME_BUDGET_MS];
  for (const raw of candidates) {
    if (raw === undefined || raw.trim() === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return DEFAULT_FALLBACK_TIME_BUDGET_MS;
}

// #1960: per-attempt silent window. A streaming upstream that answers with
// SSE headers and then sends NOTHING was bounded only by the provider's
// first-byte watchdog (max(chat timeout, 90s stall), #584), so one dead route
// could eat the whole retry budget. A streaming attempt whose open upstream
// stream sends no bytes at all within this window is aborted and treated as a
// retryable stall (benched lightly, like any timeout); the loop then moves to
// the next route while budget remains.
//
// Slow is not stalled, so the cap is deliberately narrow (lib/upstream-watch.ts):
//  - it arms only when a real upstream SSE body opens, never for adapters that
//    fake a stream from a blocking call, and never on non-streaming requests;
//  - ANY body byte cancels it for the rest of the attempt: SSE keep-alive
//    comments, role-only chunks and reasoning deltas all count, and it never
//    applies between tokens;
//  - a platform that declared a first-byte patience above the standard 60s
//    chat timeout (NVIDIA NIM 180s prefill, CheapLLM, Radeon, custom relays,
//    Cloudflare GLM, PROVIDER_TIMEOUT_<PLATFORM> raised) keeps its own
//    watchdog and is never capped.
// The 60s default equals that standard chat timeout, which #584 already treats
// as "how slow may the first token be". Reasoning models mostly stream their
// thinking (DeepSeek R1 hosts take 60-120s to the first ANSWER token but send
// reasoning deltas within seconds, and those count); ones that think silently
// (Gemini Pro without thought summaries) usually answer inside 60s. Same
// precedence as the budget: setting → env → default; 0 disables.
export const DEFAULT_ATTEMPT_SILENT_MS = 60_000;
// Declared first-byte patience above this marks a platform as deliberately
// slow; such attempts are exempt from the cap (see above).
export const STANDARD_FIRST_BYTE_PATIENCE_MS = 60_000;
export const ATTEMPT_SILENT_SETTING = 'fallback_attempt_silent_ms';

export function getAttemptSilentMs(): number {
  let stored: string | undefined;
  try {
    stored = getSetting(ATTEMPT_SILENT_SETTING);
  } catch {
    stored = undefined; // DB not ready — never throw on the proxy hot path
  }
  const candidates = [stored, process.env.FALLBACK_ATTEMPT_SILENT_MS];
  for (const raw of candidates) {
    if (raw === undefined || raw.trim() === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return DEFAULT_ATTEMPT_SILENT_MS;
}

// Mutable per-request skip state threaded through the loop and mutated by
// recordRetryableFailure / recordAuthFailure. skipKeys entries are
// "platform:modelId:keyId"; skipModels holds model_db_ids ruled out for the
// rest of this request; skipPlatforms holds platforms ruled out wholesale
// (#788) — every model and every key of them — for the rest of this request.
// observedTotalTokens is the provider-reported REQUESTED size parsed from the
// first 413 / context-length body of this request, used to inflate the
// routing estimate on the next attempt so models whose tpm_limit /
// context_window can't fit it are skipped before they fire (#507). All four
// are request-scoped only: nothing here outlives the response, so a provider
// that blipped once is a fresh candidate on the very next request.
export interface FallbackState {
  skipKeys: Set<string>;
  skipModels: Set<number>;
  skipPlatforms: Set<string>;
  // Highest REQUESTED token count seen so far this request across all 413 /
  // context-length rejections. Max wins (never decreases): a smaller later
  // reading is the same request, not a smaller one.
  observedTotalTokens?: number;
  observedInputTokens?: number;
  // The surface's own size estimate for this request (input + output reserve).
  // Set right after newFallbackState(); lets a size rejection that names no
  // window still teach the model's ceiling (#1717).
  estimatedTotalTokens?: number;
  // The request carries `tools` (#1230). Set by the surface right after
  // newFallbackState(); lets the failure/success paths learn which models
  // reject tool calls in practice. Unset means "not a tool request".
  wantsTools?: boolean;
  // Models (tool-capability keys) that answered provider_bad_request to THIS
  // tool request. Counted once per request however many keys were tried.
  toolRejects?: Set<string>;
  // Per-request tally of DISTINCT models that answered model_not_found, keyed
  // by platform (#1218): a stale catalog misses on every sibling model in a
  // row, and the per-model skip can't see the pattern. From
  // MODEL_NOT_FOUND_PLATFORM_LIMIT distinct misses the platform joins
  // skipPlatforms for the rest of the request.
  modelNotFoundPlatforms: Map<string, Set<number>>;
  // DISTINCT models per platform that answered "this model is overloaded" on
  // this request. From BUSY_MODELS_PLATFORM_LIMIT on, the platform goes last:
  // it is tried again only when no other provider can serve (#2779).
  busyPlatforms: Map<string, Set<number>>;
}

/** Total for the next dispatch. Input-only observations still need output space. */
export function fallbackRoutingTokens(state: FallbackState, estimatedTotal: number, outputReserve: number): number {
  return Math.max(
    estimatedTotal,
    state.observedTotalTokens ?? 0,
    state.observedInputTokens == null ? 0 : state.observedInputTokens + Math.max(0, outputReserve),
  );
}

export function newFallbackState(): FallbackState {
  return { skipKeys: new Set<string>(), skipModels: new Set<number>(), skipPlatforms: new Set<string>(), modelNotFoundPlatforms: new Map(), busyPlatforms: new Map() };
}

// DISTINCT model_not_found hops on one platform, within one request, before the
// whole platform is ruled out: a healthy catalog never misses three different
// models in a single failover chain — a stale/broken one does it routinely
// (NavyAI: 24 models tried in one session, 0 ok, #1218). 3 keeps one fluke
// removal from condemning a provider.
export const MODEL_NOT_FOUND_PLATFORM_LIMIT = 3;

// One busy Gemini says nothing about its siblings (#1757), so the first
// overload still moves to a sibling model. Two different busy models on one
// platform mean the provider is short of capacity right now, and each refusal
// can take 15 s: a third one used up the whole 45 s budget with other
// providers never tried (#2779).
export const BUSY_MODELS_PLATFORM_LIMIT = 2;

/** Pick the next route with busy platforms held back, and fall back to them
 *  when no other provider can serve this request. */
function routeAroundBusyPlatforms(state: FallbackState, route: () => RouteResult): RouteResult {
  const held = [...state.busyPlatforms]
    .filter(([platform, models]) => models.size >= BUSY_MODELS_PLATFORM_LIMIT && !state.skipPlatforms.has(platform))
    .map(([platform]) => platform);
  if (held.length === 0) return route();
  for (const platform of held) state.skipPlatforms.add(platform);
  try {
    return route();
  } catch {
    for (const platform of held) state.skipPlatforms.delete(platform);
    return route();
  } finally {
    for (const platform of held) state.skipPlatforms.delete(platform);
  }
}

// Milliseconds until the next UTC midnight — when most providers' daily free
// allocations reset. Floored at one minute so a hit seconds before midnight
// still records a real bench instead of a no-op.
export function msUntilNextUtcMidnight(now = Date.now()): number {
  const d = new Date(now);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(next - now, 60_000);
}

/** Gemini daily quotas reset at midnight Pacific, including DST transitions.
 * https://ai.google.dev/gemini-api/docs/rate-limits */
export function msUntilNextPacificMidnight(now = Date.now()): number {
  return Math.max(pacificMidnight(now, 1) - now, 60_000);
}

/**
 * The one true cooldown-duration selection after a retryable upstream failure:
 *   - 402 out-of-credits  → a full day (PAYMENT_REQUIRED_COOLDOWN_MS), cut short
 *     at the 1st of the month, when monthly free credit renews (#2779)
 *   - 403 model-not-on-tier → a full day (MODEL_FORBIDDEN_COOLDOWN_MS), because a
 *     tier/subscription gate won't clear on the next minute window (issue #256).
 *     Both honour the operator's cooldown ceiling (#952): relay endpoints emit
 *     these for transient reasons, and a day is then far too long.
 *   - a 429 that says the DAILY free allocation is spent (Cloudflare "used up
 *     your daily free allocation of 10,000 neurons") → benched until the next
 *     UTC midnight, or the provider's own documented reset (nextDailyReset).
 *     The old transient 90s cooldown made the router re-pick a
 *     dead-for-the-day provider all day long. An explicit
 *     provider Retry-After wins over the midnight heuristic: rolling daily
 *     windows (Groq RPD "try again in 7m12s" with a Retry-After header) reset
 *     well before midnight, and the provider knows its own reset time best.
 *     Gemini daily violations instead wait until midnight Pacific; a shorter
 *     RetryInfo can refer to a simultaneous per-minute violation.
 *   - anything else → the transient/daily escalation ladder, honoring the
 *     provider's Retry-After as a floor (getCooldownDurationForLimit).
 */
export function cooldownForError(route: RouteResult, err: any): number {
  return cooldownDecisionForError(route, err).durationMs;
}

/**
 * cooldownForError plus the provenance tag the cooldown-probe recovery job
 * keys off (see CooldownSource in services/ratelimit.ts): 402 → 'credit' and
 * 403 → 'tier' (a key-validation probe passing proves nothing about credits or
 * tier, so those are never probed); a daily-quota bench → 'authoritative' (the
 * expiry is the provider's own reset time, whether from Retry-After or the
 * UTC-midnight convention — a fact, not a guess); everything else defers to
 * getCooldownDecisionForLimit, which tags 'authoritative' only when an explicit
 * Retry-After actually determined the expiry.
 */
export const APINEX_CHECKIN_URL = 'https://apinex.bond/';
export const APINEX_CHECKIN_MESSAGE =
  `APINex Free requires a daily website visit. Open ${APINEX_CHECKIN_URL} and sign in to claim the daily check-in. ` +
  'FreeLLMAPI will retry after a short cooldown, or you can resume the APINex key in the Keys dashboard after visiting.';

/** HTTP 402 on APINex Free can mean a missing website check-in, not empty credits. */
export function isApinexCheckinRequired(platform: string, err: any): boolean {
  return platform === 'apinex' && err?.status === 402 &&
    /daily check-?in required/i.test(String(err?.message ?? ''));
}

export function cooldownDecisionForError(route: RouteResult, err: any): CooldownDecision {
  // Account-wide check-in gate. Persist its provenance, keep the existing
  // cross-model bench, but re-attempt on real client traffic after 15 minutes.
  // Never clear a proven 402 merely because /balance validated the key.
  if (isApinexCheckinRequired(route.platform, err)) return { durationMs: 15 * 60_000, source: 'checkin' };
  if (isPaymentRequiredError(err)) return { durationMs: getPaymentRequiredCooldownMs(), source: 'credit' };
  // An invalid key (401, or a 403 that says so): the loop books it through
  // recordAuthFailure and never gets here, but fusion books every retryable
  // failure through this function, and a key-invalid 403 is retryable (403s
  // are). Same bench as recordAuthFailure, not the day-long tier bench.
  if (isKeyAuthError(err)) return { durationMs: AUTH_FAILURE_COOLDOWN_MS, source: 'heuristic' };
  // Before the model-forbidden check: a suspended account is a 403 too, but
  // it is the KEY that is out, for as long as an empty balance would be, and
  // likewise not capped by the operator ceiling (#2400).
  if (isAccountSuspendedError(err)) return { durationMs: PAYMENT_REQUIRED_COOLDOWN_MS, source: 'credit' };
  if (isModelAccessForbiddenError(err)) return { durationMs: getModelForbiddenCooldownMs(), source: 'tier' };
  if (isDailyQuotaExhaustedError(err)) {
    if (route.platform === 'google') {
      // RetryInfo can describe a simultaneous per-minute violation. It cannot
      // reopen a daily allowance before the Pacific reset (#1339).
      return { durationMs: Math.max(msUntilNextPacificMidnight(), err?.retryAfterMs ?? 0), source: 'authoritative' };
    }
    const now = Date.now();
    const reset = nextDailyReset(route.platform, now);
    return {
      durationMs: err?.retryAfterMs ?? (reset === null ? msUntilNextUtcMidnight(now) : Math.max(reset - now, 60_000)),
      source: 'authoritative',
    };
  }
  return getCooldownDecisionForLimit(
    route.platform,
    route.modelId,
    route.keyId,
    { rpd: route.rpdLimit, tpd: route.tpdLimit },
    err?.retryAfterMs,
    // Only a real 429/rate-limit error may feed the null-limits exhaustion
    // heuristic; a timeout or 5xx is retryable but says nothing about quota,
    // so it stays on the short transient bench instead of the ladder (#592).
    { quotaSignal: isRateLimitSignal(err) },
  );
}

// ── Truncated-stream streak (#1218) ──────────────────────────────────────────
// A stream that answers 200, sends partial SSE, then dies without [DONE] /
// finish_reason ("stream ended unexpectedly") is retried normally — one
// truncation is common on flaky free gateways. But the same route producing
// them back-to-back is a sick edge: bench it briefly so the ladder stops
// re-paying the round trip. Success on the route resets the streak.
export const TRUNCATION_STREAK_LIMIT = 3;
// 5 min vs the ordinary 90s transient bench: the streak must add REAL distance
// over the default or it changes nothing — the escalation ladder already gives
// a single truncation 90s.
export const TRUNCATION_BENCH_MS = 5 * 60 * 1000;
const truncationStreaks = new Map<string, number>(); // "platform:modelId:keyId"

export function resetTruncationStreaks(): void {
  truncationStreaks.clear();
}

// ── Empty-completion streak (issue #751) ─────────────────────────────────────
// The skipBench exemption below assumes an empty 'length' completion is
// REQUEST behavior (this turn's max_tokens spent on hidden reasoning). A
// model+key that produces them consecutively is broken, not unlucky — with an
// unconditional exemption it stayed penalty-free forever while failing every
// request routed to it. At the streak limit the exemption lifts and the
// failure takes the normal cooldown/penalty/limit-learning path (and counts
// toward the breaker). Format violations (skipModelForRequest) never accrue:
// they are model behavior for THIS request's response_format, not key health.
export const EMPTY_COMPLETION_STREAK_LIMIT = 3;
const emptyCompletionStreaks = new Map<string, number>(); // "platform:modelId:keyId"

export function resetEmptyCompletionStreaks(): void {
  emptyCompletionStreaks.clear();
}

// ── Repeated model_not_found streak (issue #2402) ─────────────────────────────
// A model the provider no longer serves to THIS key answers 404 on every
// request, and nothing persisted it: the model was skipped for one request,
// benched ~90s by the transient ladder, and routed again on the next request,
// forever. Count consecutive model_not_found answers on one route
// (platform:model:key) and, at the limit, bench the route for a day.
//
// Per key, not per model: Google serves gemini-2.5-flash-lite only to projects
// that used Gemini 2.5 before (#2466), so an old key keeps serving the model
// while a new key 404s on it.
//
// Three guards keep a provider's bad minute from benching a whole catalog:
//  - only a real 404/410, or wording that names the MODEL as missing, feeds the
//    streak; a 4xx that merely says "not found" about something else does not,
//    nor does an OpenRouter request-shape 404 ("No endpoints found that
//    support tool use");
//  - the day bench needs proof the KEY is alive: it served some other request
//    after this streak's first miss. A provider (or a relay with a wrong base
//    path) that 404s everything serves nothing, so its models keep the short
//    ladder benches and come back when the provider does;
//  - the bench honours the operator's cooldown ceiling (#952).
// A model the retirement path (#634) has just switched off is not counted.
// The bench is 'heuristic', so the cooldown-probe job lifts it once half of it
// has been served and the key still validates; a model still missing then
// benches again after another streak.
export const MODEL_NOT_FOUND_STREAK_LIMIT = 3;
export const MODEL_NOT_FOUND_BENCH_MS = 24 * 60 * 60 * 1000;
const modelNotFoundStreaks = new Map<string, { count: number; keySuccessSeq: number }>(); // "platform:modelId:keyId"
// Served requests per key, counted so a streak can tell whether its key served
// anything after its first miss (a sequence, not a clock: two events in the
// same millisecond must still order).
const keySuccessSeq = new Map<number, number>();

export function resetModelNotFoundStreaks(): void {
  modelNotFoundStreaks.clear();
  keySuccessSeq.clear();
}

/** OpenRouter-style 404s that are about the REQUEST's shape or the account's
 *  policy, not the model being gone: "No endpoints found that support tool
 *  use", "... that support image input", "... that can handle the requested
 *  parameters", "... matching your data policy". A client that always sends
 *  tools would otherwise bench a model that serves plain chat perfectly.
 *  Narrow on purpose: "No endpoints found for <model>" is the delisted /
 *  moved-to-paid wording and must keep feeding the streak. */
function isRequestShapeNotFoundError(err: any): boolean {
  return /no endpoints found (?:that|matching)\b/i.test(String(err?.message ?? ''));
}

const STATED_MISSING_STATUS = /\bapi error (?:404|410)\b|\(http (?:404|410)\)/i;
const MODEL_MISSING_WORDING = /\b(?:model not found|no model found|unknown model|model does not exist|no such model|no endpoints found for)\b/i;

/** Evidence that the provider does not serve this model to this key: a 404 or
 *  410, or wording that names the model as missing. isModelNotFoundError also
 *  accepts any 4xx that says "not found", which may be about a tool, a file or
 *  some other part of the request; that is enough to skip the model for one
 *  request, but not to bench it for a day. */
function isModelMissingEvidence(err: any): boolean {
  if (!isModelNotFoundError(err) || isRequestShapeNotFoundError(err)) return false;
  if (err?.status === 404 || err?.status === 410) return true;
  const msg = String(err?.message ?? '');
  return STATED_MISSING_STATUS.test(msg) || MODEL_MISSING_WORDING.test(msg);
}

/** Advance (or break) the route's model_not_found streak and bench the route
 *  for a day once the streak is convincing (see above). */
function noteModelNotFound(route: RouteResult, err: any, retiredNow: boolean): void {
  const nk = `${route.platform}:${route.modelId}:${route.keyId}`;
  if (retiredNow || !isModelMissingEvidence(err)) {
    modelNotFoundStreaks.delete(nk);
    return;
  }
  const keySeq = keySuccessSeq.get(route.keyId) ?? 0;
  const streak = modelNotFoundStreaks.get(nk) ?? { count: 0, keySuccessSeq: keySeq };
  streak.count++;
  modelNotFoundStreaks.set(nk, streak);
  if (streak.count < MODEL_NOT_FOUND_STREAK_LIMIT) return;
  // No request served on this key since the first miss: the provider may be
  // down as a whole. Keep the count and decide on a later miss.
  if (keySeq <= streak.keySuccessSeq) return;
  modelNotFoundStreaks.delete(nk);
  const durationMs = capCooldownMs(MODEL_NOT_FOUND_BENCH_MS);
  setCooldown(route.platform, route.modelId, route.keyId, durationMs, 'heuristic');
  providerLog(
    'warn',
    `[FallbackLoop] ${route.platform} ${route.modelId} key ${route.keyId}: model not found ${streak.count} times in a row while the key serves other requests; benched this key on the model for ${Math.round(durationMs / 60_000)} min`,
    { provider: route.platform, model: route.modelId, event: 'model_not_found_bench' },
  );
}

/** Drop every model's sliding failure window. Module state outlives a test
 *  case, so without this a case inherits the previous one's failure counts and
 *  trips the threshold early — clearing `rate_limit_cooldowns` alone does not
 *  reach it. */
export function resetModelFailureWindows(): void {
  modelFailureTimestamps.clear();
}

/** Operator clear (#952): drop every model's failure window and report how many
 *  models were mid-streak. The benches those streaks produced are ordinary
 *  cooldown rows and go with clearAllCooldowns. */
export function clearModelFailureWindows(): number {
  const count = modelFailureTimestamps.size;
  modelFailureTimestamps.clear();
  // The per-key 402 (#2490) and bare-403 (#2429) streaks are router pressure
  // too, and so are the model_not_found streaks (#2402).
  resetKeyStreaks();
  modelNotFoundStreaks.clear();
  return count;
}

// Advance (or break) the streak for this failure and report whether the
// skipBench exemption still holds. Called exactly once per retryable failure,
// from recordRetryableFailure; the loop reuses its returned decision for the
// breaker so the two consumers can never disagree.
function consumeSkipBenchExemption(route: RouteResult, err: any): boolean {
  const key = `${route.platform}:${route.modelId}:${route.keyId}`;
  if (err?.skipBench !== true) {
    // A normally-penalized failure breaks the streak: the cooldown ladder is
    // already handling whatever is wrong with this model+key.
    emptyCompletionStreaks.delete(key);
    return false;
  }
  // A reasoning-only empty turn (#2519) skips its model too, but it is the
  // very failure this streak exists for, so it still accrues.
  if (err?.skipModelForRequest === true && err?.reasoningOnly !== true) return true;
  const streak = (emptyCompletionStreaks.get(key) ?? 0) + 1;
  emptyCompletionStreaks.set(key, streak);
  return streak < EMPTY_COMPLETION_STREAK_LIMIT;
}

// Rule out the entrance a route came through for the rest of this request: for
// a custom endpoint, every model row behind that relay (every relay shares the
// one 'custom' platform id, so a platform-wide skip would take the healthy
// relays with it); for a catalog platform, the whole provider, since it exposes
// a single entrance. A custom row with no endpoint scope cannot name its relay,
// so it skips only itself.
function skipEntranceForRequest(route: RouteResult, state: FallbackState): void {
  if (route.endpointScope) {
    // The row that just failed is always skipped, even when the listing below
    // comes back empty (row deleted mid-request) or the DB read fails.
    state.skipModels.add(route.modelDbId);
    try {
      const sameRelay = getDb().prepare('SELECT id FROM models WHERE platform = ? AND endpoint_scope = ?')
        .all(route.platform, route.endpointScope) as { id: number }[];
      for (const row of sameRelay) state.skipModels.add(row.id);
    } catch (dbErr: any) {
      console.warn(`[FallbackLoop] could not list ${route.platform} models for endpoint ${route.endpointScope}: ${dbErr?.message ?? dbErr}`);
    }
  } else if (route.platform === 'custom') {
    state.skipModels.add(route.modelDbId);
  } else {
    state.skipPlatforms.add(route.platform);
  }
}

/**
 * Apply the full per-key failure bookkeeping shared by every surface after a
 * retryable failure:
 *   - rule out the WHOLE model for the rest of the request on a 404 (removed
 *     upstream) or 403 (off this key's tier) — a sibling key would fail it the
 *     same way (PR #111 / issue #256);
 *   - bench this model+key via cooldownForError;
 *   - demote the model in the scorer ONLY when the failure exhausted it — i.e.
 *     no sibling key can still serve it (#454 gate). skipKeys already contains
 *     the just-failed key here, preserving #479's "count budget across keys"
 *     semantics: hasOtherUsableKey excludes both the failed key and skipKeys;
 *   - learn a provider-reported ceiling (e.g. a Groq 413 "TPM: Limit 30000")
 *     from the error body so the next pre-check fails over before the 413.
 *
 * Reasoning-truncation exemption: an error thrown with `skipBench: true` (a
 * reasoning model that spent the whole max_tokens budget on hidden reasoning,
 * finish_reason 'length') still fails over — the key is skipped for THIS
 * request — but is NOT a provider-health signal, so no cooldown, no model
 * penalty, and no limit-learning are recorded. Benching those was costing
 * healthy models a 90s cooldown + a scorer penalty per truncated turn. The
 * exemption is streak-bounded (#751): from the EMPTY_COMPLETION_STREAK_LIMITth
 * consecutive empty completion on the same model+key it stops applying, until
 * a success (or a normally-penalized failure) resets the streak.
 *
 * Returns whether the skipBench exemption held for this failure, so the loop
 * can keep the breaker in lockstep with the bench decision.
 *
 * Callers add the just-failed key to skipKeys via this function (do not pre-add).
 */
export function recordRetryableFailure(route: RouteResult, err: any, state: FallbackState, now: number = Date.now()): boolean {
  // `skipModelForRequest: true` = the failure is MODEL behavior, not key
  // state (ignored response_format, JSON truncated at max_tokens): a sibling
  // key would reproduce it exactly, so rule out the whole model for this
  // request instead of burning one failover hop per key.
  // Context-too-large is MODEL-level too: a sibling key serves the same model
  // with the same context window (and, for Groq-style per-key TPM 413s, the
  // same tier ceiling), so it would reject the same request identically.
  // A model-scoped overload also affects sibling keys: skip directly to a
  // different model while keeping the rest of the provider available.
  // A 403 that is really the ACCOUNT (an empty wallet worded as a 403, a
  // suspended plan) is not the model's tier: a sibling key is another account
  // and may serve this model, so it must not rule the model out (#2271).
  // A model withheld from this key's account only ("no longer available to new
  // users", #2466) stays open to sibling keys: they may be older accounts.
  if ((isModelNotFoundError(err) && !isAccountScopedModelNotFound(err)) || (isModelAccessForbiddenError(err) && !isKeyScopedFailure(err)) || isContextTooLargeError(err) || isModelScopedOverloadError(err) || err?.skipModelForRequest === true) {
    state.skipModels.add(route.modelDbId);
  }
  if (isModelScopedOverloadError(err) && !route.endpointScope) {
    const busy = state.busyPlatforms.get(route.platform) ?? new Set<number>();
    busy.add(route.modelDbId);
    state.busyPlatforms.set(route.platform, busy);
  }
  // A stale CATALOG (not a single dead model) answers model-not-found on every
  // sibling model in a row: NavyAI served 24 models over one session, 0 ok,
  // each re-paying a 2.5–10s round trip (#1218). The per-model skip above
  // can't see the pattern — each miss is a different model. Count DISTINCT
  // model_not_found hops per platform within one request; from the threshold,
  // rule the whole platform out for the rest of the request: the catalog (or
  // the key's access to it) is broken, and the next PROVIDER is the better
  // hop. Same request-scoped lifetime as skipModels (#111/#256 semantics).
  // Custom relays are exempt: every relay shares the one platform id 'custom'
  // (#651), so three misses spread over three different relays would rule out
  // every healthy relay too. Their misses stay per-model.
  if (isModelNotFoundError(err) && !isAccountScopedModelNotFound(err) && !route.endpointScope) {
    const seen = state.modelNotFoundPlatforms.get(route.platform) ?? new Set<number>();
    seen.add(route.modelDbId);
    state.modelNotFoundPlatforms.set(route.platform, seen);
    if (seen.size >= MODEL_NOT_FOUND_PLATFORM_LIMIT) {
      state.skipPlatforms.add(route.platform);
    }
  }
  // A model-level 404/410 that says the model is GONE (not merely missing right
  // now) outlives this request: persist it once the evidence is strong enough,
  // or the retired model burns a fallback slot on every request forever (#634).
  // The trace object identifies the request, so one request's failover across
  // sibling keys counts as the single observation it is.
  const retiredNow = noteModelRetirementSignal(route, err, getRequestTrace());
  // Provider-reported request size (#507): if the just-failed attempt was a
  // size-related rejection that names the request's real token count, latch it
  // onto the request state. The route() closure on the next attempt picks it
  // up and feeds it as the routing estimate, so the existing tpm_limit /
  // context_window gates in router.ts skip low-ceiling models on retry
  // instead of letting them fire and 413 again. Only fires on a size-class
  // error — the parser is conservative and returns null for opaque bodies
  // (every non-supported platform, the bare "Request Entity Too Large"
  // Groq shape, and the github limit-only case), so behavior is unchanged
  // when there's nothing to latch. Max wins so a smaller later reading of
  // the same request can't drop the estimate.
  // A byte cap on the body (#2489) measured no tokens: a "Requested N bytes"
  // must never be read as a token count.
  if ((isContextTooLargeError(err) || isProviderBadRequestError(err)) && !isBodySizeLimitError(err)) {
    const reported = parseProviderReportedSize(route.platform, err?.message);
    if (reported != null) {
      const field = reported.kind === 'input' ? 'observedInputTokens' : 'observedTotalTokens';
      state[field] = Math.max(state[field] ?? 0, reported.tokens);
    }
  }
  state.skipKeys.add(`${route.platform}:${route.modelId}:${route.keyId}`);
  // #788: provider-level failures (5xx / timeout / transport / degraded) mean
  // the PROVIDER is sick, not this key — every key AND every model of that
  // platform would fail identically. Rule out the whole platform for this
  // request so the loop moves to the NEXT provider instead of burning one
  // failover hop per key. Key-scoped failures (auth/quota) stay on the
  // single-key path, and the per-key cooldown below is still the only thing
  // that outlives the request.
  //
  // Custom relays are exempt (#2023): every relay shares the one platform id
  // 'custom' (#651), so one relay's 5xx/timeout must not rule out different
  // endpoints for the rest of the request. Their failure isolation stays
  // key-scoped (state.skipKeys and benchKey).
  if (isProviderLevelError(err) && route.platform !== 'custom') {
    state.skipPlatforms.add(route.platform);
  }
  // 405 Method Not Allowed: the relay's gate refused the POST (login page, WAF,
  // wrong base path) — a fact about that ENTRANCE, not about the model's health
  // and not about the payload. Rule the entrance out for the rest of the
  // request without widening the routing API: for a custom endpoint, expand the
  // relay into the existing per-model skip set (every model row behind that
  // endpoint would answer the POST the same way, and every relay shares the one
  // 'custom' platform id, so a platform-wide skip would take the healthy relays
  // with it); for a catalog platform, the whole provider, since it exposes a
  // single entrance. A custom row with no endpoint scope cannot name its relay,
  // so it skips only itself. No cooldown and exempt from the breaker: a 405 is
  // deterministic about THIS entrance, it says nothing about the model's health
  // or the rest of the pool — keeping the relay out of the NEXT request is
  // endpoint-level cooling, a separate follow-up.
  if (isMethodNotAllowedError(err)) {
    skipEntranceForRequest(route, state);
    return true;
  }
  // An adapter's own "cannot serve this" rejection (#1876: Gizmo asked for
  // tools or images, a catalog id outside an adapter's tested allow-list) is a
  // fact about the request or the model id, not the key's health. Skip the
  // model for this request only: no cooldown, so the same key keeps serving
  // ordinary requests.
  if (err?.providerRejection === 'request' || err?.providerRejection === 'model') {
    state.skipModels.add(route.modelDbId);
    return false;
  }
  // Too big for this model is a fact about the REQUEST, not the model's
  // health: it still serves every smaller request. Skip it for this request
  // (above) and learn the reported ceiling so the router sizes it out next
  // time, but no cooldown and no penalty. Benching it let one oversized agent
  // turn (Claude Code ships ~16k tokens of tool schemas) sink every small-TPM
  // model it touched, so later ordinary requests found the pool rate limited.
  if (isContextTooLargeError(err)) {
    // A byte cap on the body (#2489: "Request body exceeds 512KB") belongs to
    // the entrance, which refuses the same bytes for every model behind it, so
    // rule the whole entrance out instead of walking its models one hop each.
    // The window learner below ignores it: the model never read the prompt.
    if (isBodySizeLimitError(err)) skipEntranceForRequest(route, state);
    learnLimitFromError(route.modelDbId, err);
    const refusedTokens = Math.max(state.estimatedTotalTokens ?? 0, state.observedTotalTokens ?? 0, state.observedInputTokens ?? 0);
    learnContextWindowFromError(route.modelDbId, err, refusedTokens > 0 ? refusedTokens : undefined);
    return false;
  }
  // A max_tokens above this model's output ceiling (Claude Code asks for
  // 128000; Groq gpt-oss and Ollama Cloud's Nemotron stop at 65536) is the
  // request's shape, not the model's health and not missing tool support, so
  // it stays off the cooldown, penalty and tool-rejection books. A ceiling
  // learned just now makes the same route usable again at once (the next
  // attempt is clamped to it); one that was already applied and still got
  // rejected rules the model out for this request.
  const capBefore = learnedOutputCap(route.platform, route.modelId, route.endpointScope);
  const ceiling = learnOutputCapFromError(route, err);
  if (ceiling != null) {
    if (capBefore == null || ceiling < capBefore) {
      state.skipKeys.delete(`${route.platform}:${route.modelId}:${route.keyId}`);
    } else {
      state.skipModels.add(route.modelDbId);
    }
    return false;
  }
  if (consumeSkipBenchExemption(route, err)) return true;
  // Also benches the key across the platform for an account verdict (a
  // suspended plan, a shared-wallet empty 402): see applyCooldownForError.
  const decision = applyCooldownForError(route, err, state.skipKeys, now);
  // A truncated stream (200 + partial SSE, no [DONE]/finish_reason) on the
  // SAME route repeatedly is a sick edge, not bad luck — but a single one is
  // common enough on flaky free gateways that benching on first sight would
  // over-fire. Streak-bounded like empty completions (#751): N truncations in
  // a row on this platform+model+key bench the route for one cooldown window;
  // a success resets the streak (recordUpstreamSuccess).
  if (isStreamTruncatedError(err)) {
    const tk = `${route.platform}:${route.modelId}:${route.keyId}`;
    const streak = (truncationStreaks.get(tk) ?? 0) + 1;
    if (streak >= TRUNCATION_STREAK_LIMIT) {
      truncationStreaks.delete(tk);
      setCooldown(route.platform, route.modelId, route.keyId, TRUNCATION_BENCH_MS, 'heuristic');
      console.warn(`[FallbackLoop] ${route.platform} ${route.modelId} key ${route.keyId}: ${streak} consecutive truncated streams — benching the route for ${Math.round(TRUNCATION_BENCH_MS / 1000)}s`);
    } else {
      truncationStreaks.set(tk, streak);
    }
  } else {
    // Any other failure class on this route breaks the truncation streak: the
    // cooldown ladder is already handling whatever that is.
    truncationStreaks.delete(`${route.platform}:${route.modelId}:${route.keyId}`);
  }
  // Repeated model_not_found on this route (#2402): see noteModelNotFound.
  noteModelNotFound(route, err, retiredNow);
  // A 400 "bad request" answer to a request that carries `tools` is how a
  // model that does not really support tool calling shows up (#1230). The 90s
  // transient cooldown above forgets it, so remember it per model+endpoint;
  // after a few distinct requests the router tries that model last for tool
  // requests (lib/tool-capability.ts). Only the final classification counts:
  // context-too-large, model-not-found and degraded 400s are other problems.
  if (state.wantsTools === true && classifyAttemptError(err) === 'provider_bad_request') {
    const tk = toolCapabilityKey(route.platform, route.modelId, route.endpointScope);
    const seen = (state.toolRejects ??= new Set<string>());
    if (!seen.has(tk)) {
      seen.add(tk);
      noteToolRejection(tk, now);
    }
  }
  // A suspended account (benched across the platform above) also rules the
  // platform out for the rest of this request: a sibling key would be a
  // different account, but with the budget already spent on this one the next
  // PROVIDER is the better hop. An empty wallet (402) leaves the platform in
  // play: a sibling key is a different wallet and may well have credits.
  if (isAccountSuspendedError(err)) {
    if (route.platform !== 'custom') {
      state.skipPlatforms.add(route.platform);
    }
  } else if (!isPaymentRequiredError(err) && isHostConnectionError(err) && route.platform !== 'custom') {
    // #2080: a reset / refused / unresolvable connection is the provider's
    // HOST, and every model of the platform sits behind that host. The platform
    // is already ruled out for THIS request above (isProviderLevelError), but
    // the per-route cooldown benches only the model that was tried, so the
    // next request picked the platform's next model and hit the same dead
    // connection again: one wasted hop per model per request, which reads as
    // "it keeps switching models inside the provider instead of switching
    // provider". Bench this key on the platform's other models for the same
    // short transient window. setCooldown never shortens a longer hold, and
    // the cooldown probe lifts the bench early once the host answers again.
    // Custom relays are exempt like the platform skip above (#2023): every
    // relay shares the platform id 'custom', so this would bench other hosts.
    benchKeyAcrossPlatform(route, decision.durationMs, decision.source, state.skipKeys,
      `could not connect (${summarizeAttemptError(err?.message) || 'network error'})`);
  }
  // #1347 (PR 1): a provider-moment failure (429 / 5xx / timeout / transport)
  // is the provider's bad minute, not model evidence. When attribution is
  // enabled it still steers the key via the cooldown above, but leaves the
  // model's books (failure window, penalties) untouched — so one slow minute
  // stops sinking a healthy model out of routing.
  // APINex check-in is a key/account eligibility gate, not a sick model.
  // Do not sink model reliability or rank merely because nobody visited the site.
  // #2271: the same holds for every KEY- or ACCOUNT-scoped failure (an empty
  // wallet, a suspended plan, an invalid key). Counting them let three broke
  // keys bench the model on a healthy fourth key for MODEL_FAILURE_COOLDOWN_MS,
  // and demote it in the scorer. The key benches above still apply.
  const notModelEvidence = isKeyScopedFailure(err) || isApinexCheckinRequired(route.platform, err) ||
    (isProviderMomentAttributionEnabled() && isProviderMomentFailure(err));
  if (!notModelEvidence) {
    // Model-level failure benching: a model failing across keys (or repeatedly
    // on one key) must sink out of routing instead of being re-picked every
    // request.
    noteModelFailure(route, now);
  }
  // Model-level penalty only when no sibling key can still serve (#454).
  if (!notModelEvidence && !hasOtherUsableKey(route.modelDbId, route.keyId, state.skipKeys)) {
    // A 429 rate limit carries the heavier demotion; ordinary upstream
    // failures (5xx/timeout/empty stream) get a lighter one so the model sinks
    // gradually instead of being banished on a single blip. A 402 never gets
    // here: it is the account's balance, not the model's health.
    if (isRateLimitSignal(err)) {
      recordRateLimitHit(route.modelDbId);
    } else {
      recordModelFailure(route.modelDbId);
    }
  }
  learnLimitFromError(route.modelDbId, err);
  return false;
}

// ── Upstream 401 handling (key-fatal, not request-fatal) ─────────────────────
// A 401 means THIS key is bad, not this model or this request. The old behavior
// (non-retryable → 502) stranded the provider's healthy sibling key and every
// other provider in the chain, and left the bad key in rotation failing traffic
// until the next 5-minute health cycle. Now the loop skips the key, benches the
// model+key long enough to cover the health cycle, and kicks an immediate
// targeted revalidation so a confirmed-bad key flips to status 'invalid' (and
// out of routing) within seconds instead of minutes.
export const AUTH_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;

// Dedupe window for the fire-and-forget revalidation: many concurrent requests
// hitting the same bad key must not stampede the provider's validate endpoint.
const REVALIDATION_DEDUPE_MS = 30_000;
const lastRevalidation = new Map<number, number>();

function triggerKeyRevalidation(platform: string, keyId: number): void {
  const now = Date.now();
  const last = lastRevalidation.get(keyId) ?? 0;
  if (now - last < REVALIDATION_DEDUPE_MS) return;
  lastRevalidation.set(keyId, now);
  console.warn(`[FallbackLoop] Upstream 401 from ${platform} key ${keyId}; revalidating it now instead of waiting for the health cycle`);
  void checkKeyHealth(keyId).catch(err => {
    console.error(`[FallbackLoop] Immediate revalidation of key ${keyId} failed:`, err?.message);
  });
}

/**
 * Bookkeeping for an auth-fatal (401 / invalid key) attempt: skip the key for
 * this request, bench the model+key for the health-cycle window, and start an
 * immediate revalidation. Deliberately NO model penalty and NO limit-learning —
 * a bad key says nothing about the model's health.
 */
export function recordAuthFailure(route: RouteResult, state: FallbackState): void {
  state.skipKeys.add(`${route.platform}:${route.modelId}:${route.keyId}`);
  setCooldown(route.platform, route.modelId, route.keyId, AUTH_FAILURE_COOLDOWN_MS);
  triggerKeyRevalidation(route.platform, route.keyId);
}

/**
 * The success-side accounting every surface runs after a completed attempt:
 * count the request + its tokens against the model+key's rate-limit windows and
 * clear the model's 429 penalty. `rateLimitTokens` is whatever the surface metered
 * (the provider's usage.total_tokens for non-stream, an estimate for stream).
 */
export function recordUpstreamSuccess(route: RouteResult, rateLimitTokens: number, state?: FallbackState): void {
  // A tool-carrying request that was served proves two things (#1230): this
  // model does handle tools, and the request itself was well-formed, so the
  // models that answered it with a 400 earlier in this chain are the ones at
  // fault. Defer those for tool requests without waiting for more evidence.
  if (state?.wantsTools === true) {
    const winner = toolCapabilityKey(route.platform, route.modelId, route.endpointScope);
    clearToolRejections(winner);
    for (const tk of state.toolRejects ?? []) if (tk !== winner) benchForTools(tk);
  }
  recordRequest(route.platform, route.modelId, route.keyId);
  recordTokens(route.platform, route.modelId, route.keyId, rateLimitTokens);
  recordSuccess(route.modelDbId);
  // A served request proves the model+key can complete: the empty-completion
  // streak (#751) starts over.
  emptyCompletionStreaks.delete(`${route.platform}:${route.modelId}:${route.keyId}`);
  // A served request is the strongest evidence the route's edge is alive:
  // the truncated-stream streak (#1218) starts over too.
  truncationStreaks.delete(`${route.platform}:${route.modelId}:${route.keyId}`);
  // And so does the repeated-model_not_found streak (#2402): the route just
  // served this exact model, so it is not missing. The key served a request,
  // which is the proof a sibling model's streak waits for.
  modelNotFoundStreaks.delete(`${route.platform}:${route.modelId}:${route.keyId}`);
  keySuccessSeq.set(route.keyId, (keySuccessSeq.get(route.keyId) ?? 0) + 1);
  // A served request is the strongest possible evidence the model works, so
  // clear any model-level failure streak that could bench it later.
  clearModelFailure(route);
  // ...and that the key is neither broke nor banned: its 402 (#2490) and
  // bare-403 (#2429) streaks start over.
  clearKeyStreaks(route.keyId);
  // A served request is the strongest possible evidence the key works, so clear
  // any stale 'error' status left by an earlier transport blip instead of waiting
  // for the next health pass to make the key routable again.
  markKeyHealthyFromRequest(route.keyId);
}

// ── Attempt trail ─────────────────────────────────────────────────────────────
// One record per dispatched-and-failed attempt, so the final exhaustion error
// can show the client WHAT was tried instead of only the last error. Key ids
// are internal DB integers; the trail shows a per-request ordinal (key1, key2…)
// instead, which is stable, readable, and leaks nothing.

export type AttemptErrorClass =
  | 'auth'
  | 'out_of_credits'
  | 'daily_quota_exhausted'
  | 'model_not_found'
  | 'forbidden'
  | 'account_refused'
  | 'context_too_large'
  | 'provider_bad_request'
  | 'method_not_allowed'
  | 'empty_completion'
  | 'format_ignored'
  | 'invalid_tool_arguments'
  | 'timeout'
  | 'rate_limited'
  | 'upstream_error'
  | 'error';

export interface AttemptRecord {
  platform: string;
  modelId: string;
  keyOrdinal: number;
  errorClass: AttemptErrorClass;
}

export function classifyAttemptError(err: any): AttemptErrorClass {
  if (isKeyAuthError(err)) return 'auth';
  if (isPaymentRequiredError(err)) return 'out_of_credits';
  // A suspended key or account (#2350) is benched until a known time like a
  // tier 403, whatever status carried it: Groq's restricted organization is a
  // 400, and booking it as provider_bad_request would blame the caller's
  // request and mark the model as unable to take tools.
  if (isAccountSuspendedError(err)) return 'forbidden';
  // On the text the request log keeps, so that the next request, which reads it
  // from there (getAccountRefusal), reaches the same verdict.
  if (isAccountRefusalError({ status: err?.status, message: sanitizeProviderErrorMessage(err?.message) })) return 'account_refused';
  if (isDailyQuotaExhaustedError(err)) return 'daily_quota_exhausted';
  if (isModelNotFoundError(err)) return 'model_not_found';
  if (isModelAccessForbiddenError(err)) return 'forbidden';
  // Before the bad-request check: OpenAI-compat context errors arrive as
  // "API error 400: This model's maximum context length is …", which the
  // generic provider_bad_request rule would otherwise swallow.
  if (isContextTooLargeError(err)) return 'context_too_large';
  // A DEGRADED-function 400 (NVIDIA NIM, #522) is provider health, not request
  // shape — keep it out of provider_bad_request so the trail reads honestly.
  if (isProviderDegradedError(err)) return 'upstream_error';
  // Before the bad-request check: a 405 is the upstream's ENTRANCE refusing the
  // POST (login page / WAF / wrong base path), not a shape rejection of the
  // payload — the trail must name it as such instead of a bare 'error'.
  if (isMethodNotAllowedError(err)) return 'method_not_allowed';
  if (isProviderBadRequestError(err)) return 'provider_bad_request';
  const msg = (err?.message ?? '').toLowerCase();
  if (msg.includes('empty completion')) return 'empty_completion';
  if (msg.includes('ignored response_format') || msg.includes('truncated json')) return 'format_ignored';
  // Before the generic classes so the trail names the real cause rather than
  // booking a schema violation as a bare 'error'.
  if (msg.includes('invalid tool arguments')) return 'invalid_tool_arguments';
  if (isTimeoutErrorText(msg)) return 'timeout';
  if (msg.includes('429') || msg.includes('rate limit') || msg.includes('too many requests') || msg.includes('quota')) return 'rate_limited';
  const status = typeof err?.status === 'number' ? err.status : 0;
  if (status >= 500 || msg.includes('500') || msg.includes('502') || msg.includes('503') || msg.includes('unavailable') || msg.includes('internal server error')) return 'upstream_error';
  return 'error';
}

const TRAIL_MAX_SHOWN = 10;
const TRAIL_HEADER_MAX_LENGTH = 1024;

// ── Detailed failover trace header (opt-in) ──────────────────────────────────
// X-Fallback-Trail already tells a caller WHICH hops burned and WHY, but not
// how long they cost. That is the part an agent cannot reconstruct: a request
// answered in 40s reads identically whether one provider stalled for 39s or
// four failed fast. The per-hop timings and the redacted provider message are
// already collected for the request_attempts table; this exposes them on the
// response so the caller sees them without a dashboard round trip.
//
// Off by default. It widens what an already-loopback-ish surface reveals —
// hop timings plus provider error text — so it is opt-in like the discovery
// aliases, not something a default install starts emitting. Precedence matches
// the failover budget above: settings-table value, then env var, then off.
export const EXPOSE_FALLBACK_DETAIL_SETTING = 'expose_fallback_detail_header';

// Ten hops of "platform/model keyN=class t=…+…ms msg=…" with a capped message
// each. Kept well under the 8 KB total header budget that proxies commonly
// enforce, since this rides alongside X-Fallback-Trail's own 1 KB.
const DETAIL_HEADER_MAX_LENGTH = 2048;
// summarizeAttemptError caps at 200; the header wants a tighter budget so ten
// hops still fit. The full text remains in request_attempts either way.
const DETAIL_SUMMARY_MAX_LENGTH = 120;

export function isFallbackDetailHeaderEnabled(): boolean {
  let stored: string | undefined;
  try {
    stored = getSetting(EXPOSE_FALLBACK_DETAIL_SETTING);
  } catch {
    stored = undefined; // DB not ready — never throw on the proxy hot path
  }
  for (const raw of [stored, process.env.FALLBACK_DETAIL_HEADER]) {
    if (raw === undefined || raw.trim() === '') continue;
    const value = raw.trim().toLowerCase();
    return value === '1' || value === 'true';
  }
  return false;
}

/**
 * One `platform/model keyN=outcome t=<start>+<duration>ms msg=<summary>` segment
 * per hop, `; `-joined — the same leading shape as X-Fallback-Trail so the two
 * headers line up when read together.
 *
 * The summary is the already-redacted `errorSummary`, never `err.message`. Its
 * semicolons become commas because `; ` is the record separator; nothing else
 * is escaped, which keeps the value readable, and `safeHeaderValue` handles any
 * non-ASCII on the way out.
 */
export function formatAttemptDetail(records: AttemptTraceRecord[]): string {
  const shown = records.slice(0, TRAIL_MAX_SHOWN).map(r => {
    const parts = [
      `${r.platform}/${r.modelId}`,
      `key${r.keyOrdinal}=${r.outcome}`,
      `t=${r.startOffsetMs}+${r.durationMs}ms`,
    ];
    if (r.errorSummary) {
      parts.push(`msg=${r.errorSummary.slice(0, DETAIL_SUMMARY_MAX_LENGTH).replace(/;/g, ',')}`);
    }
    return parts.join(' ');
  });
  const extra = records.length - shown.length;
  return shown.join('; ') + (extra > 0 ? `; +${extra} more` : '');
}

export function formatAttemptTrail(attempts: AttemptRecord[]): string {
  const shown = attempts
    .slice(0, TRAIL_MAX_SHOWN)
    .map(a => `${a.platform}/${a.modelId} key${a.keyOrdinal}: ${a.errorClass}`);
  const extra = attempts.length - shown.length;
  return shown.join('; ') + (extra > 0 ? `; +${extra} more` : '');
}

/**
 * Set the failover diagnostics headers every surface stamps on its responses:
 * X-Fallback-Attempts (how many hops failed before this response) and
 * X-Fallback-Trail (what each hop was and why it failed). Until now the trail
 * only reached clients inside exhaustion error MESSAGES — a request that
 * eventually succeeded gave no hint that it burned five hops first, which is
 * exactly the case an operator wants to notice. Values go through
 * safeHeaderValue so a non-ASCII or control-laden model id can neither inject
 * header lines nor make Node reject the response outright (#619).
 *
 * When EXPOSE_FALLBACK_DETAIL_SETTING is on, X-Fallback-Detail joins them with
 * per-hop timings and the redacted provider message. Every caller runs inside
 * the request's AsyncLocalStorage scope, so the trace is readable here without
 * threading it through all five surfaces.
 *
 * Note what the detail header can and cannot contain: at flush time the trace
 * holds exactly the hops that already FAILED, each with final timings. The hop
 * currently being served is recorded only after dispatch returns — after
 * res.json(), or after the whole stream has finished — so its duration is not
 * knowable while headers are still open, on either path.
 */
export function setFallbackHeaders(
  res: { setHeader(name: string, value: string): void; headersSent?: boolean },
  failedAttempts: number,
  trail: AttemptRecord[] | undefined,
): void {
  if (res.headersSent) return;
  if (failedAttempts > 0) res.setHeader('X-Fallback-Attempts', String(failedAttempts));
  if (trail && trail.length > 0) {
    const value = trail
      .slice(0, TRAIL_MAX_SHOWN)
      .map(a => `${a.platform}/${a.modelId} key${a.keyOrdinal}=${a.errorClass}`)
      .join('; ') + (trail.length > TRAIL_MAX_SHOWN ? `; +${trail.length - TRAIL_MAX_SHOWN} more` : '');
    // Ten hops of "platform/model keyN=class" outgrow the default cap, so the
    // trail gets its own budget.
    res.setHeader('X-Fallback-Trail', safeHeaderValue(value, TRAIL_HEADER_MAX_LENGTH));
  }

  // Checked before the setting so the overwhelmingly common no-failover request
  // never pays for a settings read.
  const records = getRequestTrace()?.records;
  if (records && records.length > 0 && isFallbackDetailHeaderEnabled()) {
    res.setHeader('X-Fallback-Detail', safeHeaderValue(formatAttemptDetail(records), DETAIL_HEADER_MAX_LENGTH));
  }
}

export interface ExhaustionBody {
  status: number;
  type: string;
  message: string;
  // Coarse class of the exhaustion, for surfaces that need to remap `type` to
  // their own wire vocabulary (the Anthropic route maps 'auth' → 'api_error',
  // 'unavailable' → 'overloaded_error', 'context_too_large' →
  // 'request_too_large', 'model_not_found' → 'not_found_error', 'upstream' →
  // 'api_error').
  kind: 'auth' | 'bad_request' | 'rate_limit' | 'unavailable' | 'context_too_large' | 'model_not_found' | 'upstream' | 'account_refused' | 'payment_required';
  // Machine-readable code for the OpenAI-compatible error object.
  code?: string;
  // 429 exhaustions only: epoch ms of the earliest moment any benched candidate
  // becomes available again (soonest cooldown expiry). Rendered in the error
  // body and as a Retry-After header (seconds, ceil) by setExhaustionHeaders.
  retryAtMs?: number;
  // 429 exhaustions only: distinct enabled keys currently paused by provider
  // free-limit cooldowns, when > 0.
  pausedKeyCount?: number;
  // 429 exhaustions only: whether all paused keys return in the same minute.
  allReturnSameMinute?: boolean;
  // Blocking cause, set on 429 exhaustions only (never on the 422
  // no_vision_model gate). Additive only: existing clients keep reading the
  // unchanged `code` and `type`.
  cause?: BlockCause;
  causeDetail?: BaseBlockCause;
}

/**
 * The OpenAI-compatible `error` object for an exhaustion body — shared by every
 * OpenAI-shaped surface so the wire shape (message/type/code/retryAtMs) cannot
 * drift between them.
 */
export function exhaustionErrorPayload(body: ExhaustionBody): { message: string; type: string; code?: string; retryAtMs?: number; pausedKeyCount?: number; allReturnSameMinute?: boolean; cause?: BlockCause; cause_detail?: BaseBlockCause } {
  const payload: { message: string; type: string; code?: string; retryAtMs?: number; pausedKeyCount?: number; allReturnSameMinute?: boolean; cause?: BlockCause; cause_detail?: BaseBlockCause } = {
    message: body.message,
    type: body.type,
  };
  if (body.code) payload.code = body.code;
  if (body.retryAtMs != null) payload.retryAtMs = body.retryAtMs;
  if (body.pausedKeyCount != null) payload.pausedKeyCount = body.pausedKeyCount;
  if (body.allReturnSameMinute != null) payload.allReturnSameMinute = body.allReturnSameMinute;
  if (body.cause) payload.cause = body.cause;
  if (body.causeDetail) payload.cause_detail = body.causeDetail;
  return payload;
}

/**
 * Stamp the standard retry headers for an exhaustion body: a Retry-After of
 * ceil((retryAtMs - now) / 1000) seconds when the body carries a concrete
 * retry time. Callers must only invoke this before headers are flushed (i.e.
 * never on a committed SSE stream).
 */
export function setExhaustionHeaders(
  res: { setHeader(name: string, value: string): void; headersSent?: boolean },
  body: ExhaustionBody,
  now = Date.now(),
): void {
  if (res.headersSent) return;
  // These must be stamped before the early return: a route with no concrete
  // retry time still has a distinct blocking cause to report.
  if (body.cause) res.setHeader('X-Block-Cause', body.cause);
  if (body.causeDetail) res.setHeader('X-Block-Cause-Detail', body.causeDetail);
  if (body.retryAtMs == null) return;
  res.setHeader('Retry-After', String(Math.max(0, Math.ceil((body.retryAtMs - now) / 1000))));
}

export interface ExhaustionContext {
  attempts?: AttemptRecord[];
  // True when the wall-clock retry budget stopped the loop before maxRetries.
  timedOut?: boolean;
  budgetMs?: number;
  // Set (to the failure count) when the circuit-breaker guardrail stopped the
  // loop; renders as a 503 instead of a rate-limit exhaustion.
  breakerFails?: number;
  // The routes this request tried or could have used. Set when routing ran dry,
  // so the paused-keys message leaves out keys that cannot serve it (#2653).
  pausedRoutes?: readonly PausedRoute[];
}

/** Paused keys and retry time for a 429: this request's own routes when known,
 *  otherwise every paused key. */
function pausedKeysFor(routes: readonly PausedRoute[] | undefined): { paused: PausedKeysSummary; retryAtMs?: number } {
  if (routes) {
    const paused = summarizePausedRoutes(routes);
    return { paused, retryAtMs: paused.soonestResumeAtMs ?? undefined };
  }
  const paused = getPausedKeysSummary();
  return { paused, retryAtMs: paused.soonestResumeAtMs ?? getSoonestCooldownExpiry() ?? undefined };
}

// Attempt classes that mean "this candidate is unavailable until a KNOWN time"
// — a rate-limit window, a benched daily allocation, an out-of-credits key
// (day bench), or a tier-forbidden model (day bench). When EVERY attempt is in
// this family the pool recovers by itself, so the honest exhaustion is a 429
// with a concrete retry time. Anything else in the mix (a 5xx, a timeout, a
// vanished model) means waiting is not a promise, so the mixed case renders a
// 502 instead. A refused account or plan (#2706) is in the set only for a mixed
// chain, where waiting for the others does help; on its own it never recovers
// and gets its own answer (accountRefusedBody).
const UNAVAILABLE_UNTIL_KNOWN_TIME: ReadonlySet<AttemptErrorClass> = new Set([
  'rate_limited',
  'daily_quota_exhausted',
  'out_of_credits',
  'forbidden',
  'account_refused',
]);

// Classes that do not recover from waiting out a rate-limit window on their own
// (#2706, #2780). When the attempt cap or budget stops the loop with candidates
// left (!pausedRoutes), render a retryable 502 instead of a 429 rate limit.
const NON_RECOVERING_CLASSES: ReadonlySet<AttemptErrorClass> = new Set([
  'account_refused',
  'out_of_credits',
]);

/**
 * The shared exhaustion response body — the single failure-kind → terminal-
 * status ladder every surface renders. Aggregated over the per-attempt failure
 * classes (most-specific first):
 *   - Every attempt failed auth (401/invalid key) → 502 provider_error saying the
 *     PROVIDER keys are bad — distinct from a rate-limit exhaustion, and never
 *     'authentication_error' (which would wrongly blame the CLIENT's key).
 *   - Every attempt died on a context/prompt-too-large rejection → 413: no
 *     candidate can fit this request; retrying cannot help, shrinking it can.
 *   - Every attempt got a model-not-found/gone from its provider → 404: the
 *     model has been removed upstream everywhere we route it. (No 410 — the
 *     catalog keeps no removal tombstones, so "verifiably existed before" is
 *     not determinable here.)
 *   - A chain that died on a DEGRADED-function 400 (NVIDIA NIM, #522) → 503:
 *     provider capacity, not a bad request.
 *   - A request every routed provider rejected as invalid → 400
 *     invalid_request_error, not a misleading rate-limit exhaustion.
 *   - Circuit-breaker stop → 503 (the pool looks unhealthy; retry later).
 *   - Every attempt unavailable-until-known-time (rate limits, benched
 *     quotas/credits/tiers) → 429 rate_limit_error with `retryAtMs` (soonest
 *     cooldown expiry) for a matching Retry-After header.
 *   - Mixed/other upstream failures (5xx, timeouts, transport errors) → 502
 *     provider_error: the UPSTREAMS failed. Never 500 — that status is
 *     reserved for our own bugs.
 * All bodies carry the attempt trail (what was tried, per attempt) and, where
 * meaningful, the soonest-cooldown-reset hint.
 */
export function exhaustedRetryError(lastError: any, maxRetries?: number, ctx?: ExhaustionContext): ExhaustionBody {
  const safeLastError = sanitizeProviderErrorMessage(lastError?.message);
  const attempts = ctx?.attempts ?? [];
  const trail = attempts.length > 0 ? ` Attempt trail: ${formatAttemptTrail(attempts)}.` : '';
  const budgetNote = ctx?.timedOut
    ? ` (stopped early: retry time budget ${Math.round((ctx.budgetMs ?? 0) / 1000)}s exceeded)`
    : '';
  const everyAttempt = (cls: AttemptErrorClass | ReadonlySet<AttemptErrorClass>): boolean =>
    attempts.length > 0 && attempts.every(a => (cls instanceof Set ? cls.has(a.errorClass) : a.errorClass === cls));

  if (isApinexCheckinRequired('apinex', lastError) &&
      attempts.length > 0 && attempts.every(a => a.platform === 'apinex' && a.errorClass === 'out_of_credits')) {
    return {
      kind: 'rate_limit', status: 429, type: 'rate_limit_error', code: 'provider_checkin_required',
      message: `${APINEX_CHECKIN_MESSAGE}${budgetNote}${trail}`,
    };
  }

  if (everyAttempt('auth')) {
    return {
      kind: 'auth',
      status: 502,
      type: 'provider_error',
      code: 'provider_authentication_failed',
      message: `All ${attempts.length} attempted provider key(s) failed authentication${budgetNote}. ` +
        'The configured upstream API key(s) look invalid or expired; they are being revalidated now and will be marked invalid automatically. ' +
        `Check the provider keys in the dashboard.${trail} Last error: ${safeLastError}`,
    };
  }

  // Aggregate diagnoses before the lastError-shape ones below: when EVERY
  // attempt failed the same way, that unanimity is stronger evidence than the
  // shape of whichever error happened to come last.
  if (everyAttempt('context_too_large')) {
    return {
      kind: 'context_too_large',
      status: 413,
      type: 'invalid_request_error',
      code: 'context_length_exceeded',
      message: `The request is too large for every routed candidate: all ${attempts.length} attempt(s) were rejected as ` +
        `over the model's context/size limit${budgetNote}. Shorten the prompt or history, or ` +
        `add keys from more providers in Keys.${trail} Last error: ${safeLastError}`,
    };
  }

  if (everyAttempt('model_not_found')) {
    return {
      kind: 'model_not_found',
      status: 404,
      type: 'invalid_request_error',
      code: 'model_not_found',
      message: `Every routed provider reports the model as not found or removed upstream (${attempts.length} attempt(s))` +
        `${budgetNote}. The catalog entry looks stale; pick another model or call /v1/models for the available list.` +
        `${trail} Last error: ${safeLastError}`,
    };
  }

  // A chain that died on a DEGRADED-function 400 (NVIDIA NIM, #522) is a
  // provider-capacity outage, not a bad request: render 503 so clients retry
  // later instead of "fixing" a request that was never broken.
  if (isProviderDegradedError(lastError)) {
    return {
      kind: 'unavailable',
      status: 503,
      type: 'service_unavailable',
      code: 'provider_degraded',
      message: `The routed provider reported the model's hosted deployment as temporarily degraded${budgetNote}. ` +
        `This is a provider-side condition; retry later or route to another provider.${trail} Last error: ${safeLastError}`,
    };
  }

  // 400 only when the trail agrees with the last error: EVERY attempt was a
  // provider-side request rejection (or the legacy no-trail shape). A mixed
  // trail — stale models, an empty wallet, a rate limit, and one bad-request
  // hop that happened to come last — is not evidence the caller's request is
  // invalid, and rendering it as one sent users debugging their own payload
  // (#1239: 5× provider_bad_request + 3× out_of_credits read as "All routed
  // providers rejected the request as invalid"). Those fall through to the
  // mixed 502 below, whose message names the class breakdown.
  if (isProviderBadRequestError(lastError) && (attempts.length === 0 || everyAttempt('provider_bad_request'))) {
    return {
      kind: 'bad_request',
      status: 400,
      type: 'invalid_request_error',
      code: 'provider_rejected_request',
      message: `All routed providers rejected the request as invalid${budgetNote}.${trail} Last error: ${safeLastError}`,
    };
  }

  // Every attempt was refused with 405 Method Not Allowed: the upstream
  // ENTRANCES refused the POST itself (login page / WAF / wrong base path), so
  // the request payload was never judged. The terminal status stays the generic
  // 502 `upstream_failed` — the upstream pool failed us — but the body must not
  // tell the caller to "retry" a deterministic entrance refusal, nor imply the
  // request shape was at fault; the trail already names the class.
  if (everyAttempt('method_not_allowed')) {
    return {
      kind: 'upstream',
      status: 502,
      type: 'provider_error',
      code: 'upstream_failed',
      message: `All ${attempts.length} routed attempt(s) were refused with HTTP 405 (Method Not Allowed) by their ` +
        `upstream entrance${budgetNote}. The relay's chat endpoint or a gateway in front of it does not accept ` +
        `this POST (a login/WAF page or a wrong base path), not a problem with the request payload. ` +
        `Switch the relay or check its base URL.${trail} Last error: ${safeLastError}`,
    };
  }

  // Circuit-breaker guardrail stop. Checked after the aggregate and bad-request
  // diagnoses, which are more specific about WHY the pool is failing.
  if (ctx?.breakerFails) {
    const breakerEta = formatResetEta(getSoonestCooldownExpiry());
    const breakerEtaNote = breakerEta ? ` Soonest cooldown reset ${breakerEta}.` : '';
    return {
      kind: 'unavailable',
      status: 503,
      type: 'service_unavailable',
      code: 'upstream_unhealthy',
      message: `Failover stopped early by the circuit-breaker guardrail: ${ctx.breakerFails} consecutive upstream ` +
        `failure${ctx.breakerFails === 1 ? '' : 's'} (max_consecutive_upstream_fails). The enabled pool looks ` +
        `unhealthy right now, so the remaining candidates were skipped instead of burning quota on them.` +
        `${breakerEtaNote}${trail} Last error: ${safeLastError}`,
    };
  }

  // 429 only when EVERY candidate is unavailable until a known time (or the
  // caller gave us no per-attempt classes to aggregate — the legacy shape).
  // Refused accounts and out-of-credit routes alone never recover by waiting
  // out a rate-limit window (#2706, #2780). They get here only when the attempt
  // cap or the time budget stopped the loop with candidates left, which is the
  // mixed 502 below: the next request goes on from there.
  const stoppedAmongRefusals = everyAttempt(NON_RECOVERING_CLASSES) && !ctx?.pausedRoutes;
  if (attempts.length === 0 || (everyAttempt(UNAVAILABLE_UNTIL_KNOWN_TIME) && !stoppedAmongRefusals)) {
    const { paused, retryAtMs } = pausedKeysFor(ctx?.pausedRoutes);
    const message = formatPausedKeysMessage(paused.pausedKeyCount, retryAtMs, {
      timedOut: ctx?.timedOut,
      budgetMs: ctx?.budgetMs,
      allReturnSameMinute: paused.allReturnSameMinute,
    });
    return {
      kind: 'rate_limit',
      status: 429,
      type: 'rate_limit_error',
      code: 'rate_limit_exceeded',
      ...(retryAtMs != null ? { retryAtMs } : {}),
      ...(paused.pausedKeyCount > 0 ? { pausedKeyCount: paused.pausedKeyCount, allReturnSameMinute: paused.allReturnSameMinute } : {}),
      message,
    };
  }

  // Mixed/other upstream failures (5xx, timeouts, transport errors, or a mix of
  // those with rate limits): the upstream pool failed us, so say 502 — not 429
  // (which would promise recovery-by-waiting the attempts don't support) and
  // not 500 (which would blame our own code).
  //
  // The breakdown names how many attempts fell in each class so a mixed trail
  // reads as what it is. When SOME hops were provider-side request rejections
  // the body must not promise the request was fine either — it says which
  // providers rejected it and leaves the verdict to the reader.
  const breakdown = formatClassBreakdown(attempts);
  const someBadRequest = attempts.some(a => a.errorClass === 'provider_bad_request');
  const verdict = someBadRequest
    ? 'Most of these failures are provider-side (stale models, exhausted credits or quotas), but some providers ' +
      'also rejected the request shape. Check the attempt trail before changing your request.'
    : 'This is a provider-side failure, not a problem with your request. Retry or check provider status.';
  return {
    kind: 'upstream',
    status: 502,
    type: 'provider_error',
    code: 'upstream_failed',
    message: `All ${attempts.length} routed attempt(s) failed with upstream provider errors${breakdown}${budgetNote}. ` +
      `${verdict}${trail} Last error: ${safeLastError}`,
  };
}

/** " (provider_bad_request ×5, out_of_credits ×3)" — the per-class tally of a
 *  mixed trail, most frequent first; empty when there is nothing to tally. */
function formatClassBreakdown(attempts: readonly AttemptRecord[]): string {
  if (attempts.length === 0) return '';
  const counts = new Map<AttemptErrorClass, number>();
  for (const a of attempts) counts.set(a.errorClass, (counts.get(a.errorClass) ?? 0) + 1);
  const parts = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([cls, n]) => `${cls} ×${n}`);
  return ` (${parts.join(', ')})`;
}

// ── Refused accounts and plans (#2706) ───────────────────────────────────────
// Aion wants a verified card, TokenReply a Plus plan, VoidAI a linked Discord
// account. The user has to act, so the answer names the provider and quotes it.
//
// 400 and not 403, although the type says permission_error: coding agents read a
// 403 as a problem with their OWN login. Claude Code answers "Please run /login",
// and Codex resends it five times before it shows the message. A 400 is final for
// both and is shown as it is (same choice as noProviderKeyError, #2569).
const ACCOUNT_REFUSED_STATUS = 400;
const REFUSALS_MAX_SHOWN = 3;

function quoteProviderReasons(reasons: readonly string[]): { quotes: string[]; extra: number } {
  const quotes = reasons.slice(0, REFUSALS_MAX_SHOWN).map(raw => {
    const text = sanitizeProviderErrorMessage(raw);
    const [, provider, reason] = /^(.{1,60}?) API error \d{3}: (.+)$/.exec(text) ?? [undefined, 'The provider', text];
    return `${provider} says: "${reason}"`;
  });
  return { quotes, extra: reasons.length - quotes.length };
}

export function accountRefusedBody(refusals: readonly string[]): ExhaustionBody {
  const { quotes, extra } = quoteProviderReasons(refusals);
  return {
    kind: 'account_refused',
    status: ACCOUNT_REFUSED_STATUS,
    type: 'permission_error',
    code: 'provider_account_action_required',
    message: `The provider refuses this account or plan, so a retry does not help. ${quotes.join(' ')}` +
      `${extra > 0 ? ` (+${extra} more)` : ''} Do what the provider asks, then reset the cooldown under ` +
      'Router pressure on the Models page to use the model at once, or pick another model.',
  };
}

/**
 * Payment-required / insufficient-credits dead end (#2780): like
 * accountRefusedBody, uses an actionable 400 (no Retry-After, no key_quota
 * 429) that quotes the provider's redacted reason rather than implying waiting
 * for a rate limit will restore access.
 */
export function paymentRequiredBody(reasons: readonly string[]): ExhaustionBody {
  const { quotes, extra } = quoteProviderReasons(reasons);
  return {
    kind: 'payment_required',
    status: ACCOUNT_REFUSED_STATUS,
    type: 'permission_error',
    code: 'provider_payment_required',
    message: `The provider requires credits or a paid plan for this model, so waiting for a rate limit will not restore access. ${quotes.join(' ')}` +
      `${extra > 0 ? ` (+${extra} more)` : ''} Add credits or switch plans on the provider, then reset the cooldown under ` +
      'Router pressure on the Models page to retry at once, or pick another model.',
  };
}

type RefusalKind = 'account_refused' | 'payment_required';

/** One refused or out-of-credit attempt of the current request, with the provider's (redacted) words. */
interface RefusedAttempt {
  kind: RefusalKind;
  modelDbId: number;
  route: PausedRoute;
  reason: string;
}

const routeKey = (r: PausedRoute): string => `${r.platform}:${r.modelId}:${r.keyId}`;

/** A diagnostics line that waiting cannot change, as long as its cooldowns turn
 *  out to be refusals or credit benches. Our own rate windows and caps never pass. */
function hasNothingToWaitFor(line: string): boolean {
  if (line.endsWith(': ruled out earlier this request')) return true;
  const reasons = /key\(s\) — (.*)$/.exec(line)?.[1];
  if (reasons?.split(', ').every(r => /^(?:cooldown|already-failed-this-request|no-resolved-provider|decrypt-error):\d+$/.test(r))) return true;
  return ['config', 'too_large', 'no_vision', 'no_tools', 'no_structured'].includes(classifyRoutingDiagLine(line));
}

/**
 * The account/plan refusals or payment-required errors behind a routing dead
 * end, when they are the only thing in the way; null when any candidate could
 * still serve this request later, so that a rate limit in the chain keeps its
 * 429. Works the same for the request that failed (`attempts`) and for those
 * that find the bench already in place.
 */
function refusalsBehindDeadEnd(
  routeErr: any,
  attempts: readonly RefusedAttempt[],
): { kind: RefusalKind; reasons: string[] } | null {
  if (!Array.isArray(routeErr?.diagnostics) || !routeErr.diagnostics.every(hasNothingToWaitFor)) return null;
  const known = new Map(attempts.map(a => [routeKey(a.route), { kind: a.kind, reason: a.reason }]));
  const routes: PausedRoute[] = [
    ...attempts.map(a => a.route),
    // A refusal (or a 402 whose wording also trips a model-level skip) can rule
    // the model out without trying its other keys, and one of those may still
    // be usable or on an ordinary rate limit.
    ...attempts.flatMap(({ modelDbId, route }) =>
      routableKeyIdsForModel(modelDbId).map(keyId => ({ platform: route.platform, modelId: route.modelId, keyId }))),
    ...(routeErr.pausedRoutes ?? []),
  ];
  const reasons = new Set<string>();
  const kinds = new Set<RefusalKind>();
  for (const route of routes) {
    const entry = known.get(routeKey(route));
    if (entry) {
      kinds.add(entry.kind);
      reasons.add(entry.reason);
      continue;
    }
    const accountReason = getAccountRefusal(route.platform, route.modelId, route.keyId);
    if (accountReason !== null) {
      kinds.add('account_refused');
      reasons.add(accountReason);
      continue;
    }
    const paymentReason = getPaymentRequiredRefusal(route.platform, route.modelId, route.keyId);
    if (paymentReason !== null) {
      kinds.add('payment_required');
      reasons.add(paymentReason);
      continue;
    }
    return null;
  }
  if (reasons.size === 0) return null;
  return {
    kind: kinds.size === 1 && kinds.has('payment_required') ? 'payment_required' : 'account_refused',
    reasons: [...reasons],
  };
}

// ── Routing exhaustion (zero attempts ran) ───────────────────────────────────
// When routeRequest gives up before ANY upstream was tried, the only evidence
// is its per-candidate diagnostics. Map them onto the same honest-terminal-
// status taxonomy the attempt ladder uses:
//   - nothing configured at all (empty chain, or every candidate lacks a
//     provider/usable key) → see noProviderKeyError.
//   - every candidate rejected the request as too big for its context/TPM
//     window → 413.
//   - at least one candidate is merely rate-limited/on cooldown (and the rest
//     are at worst unconfigured/too-small) → 429 with the soonest cooldown
//     expiry as retryAtMs.
//   - anything else (capability filters like vision/tools, mixed reasons) →
//     the router's status (429) with a generic routing_exhausted code.
type RoutingDiagClass = 'config' | 'too_large' | 'time_bound' | 'monthly_budget' | 'no_vision' | 'no_tools' | 'no_structured' | 'other';

function classifyRoutingDiagLine(line: string): RoutingDiagClass {
  const l = line.toLowerCase();
  // First: a model id may itself contain 'rpm'/'tpm'-like substrings.
  if (l.endsWith(': no vision support')) return 'no_vision';
  if (l.endsWith(': no tool-calling support')) return 'no_tools';
  if (l.endsWith(': platform drops response_format')) return 'no_structured';
  // "< estimated" first: the tpm_limit-too-small line also contains 'tpm',
  // which would otherwise misread as a transient window.
  if (l.includes('< estimated')) return 'too_large';
  const monthlyReasons = l.match(/key\(s\) — (.*)$/)?.[1];
  if (monthlyReasons?.split(', ').every(reason => /^monthly-budget-cap:\d+$/.test(reason))) return 'monthly_budget';
  // A model with one key that cannot serve it (for example, no provider for its address) and one
  // that is only cooling down still has capacity that recovers by itself:
  // time-bound, not config. Without this, "no-resolved-provider:1, cooldown:1"
  // read as config, and an image request whose only vision model was
  // rate-limited came back as no_vision_model (#2061).
  if (monthlyReasons?.split(', ').some(reason => TIME_BOUND_REASON.test(reason) && !reason.startsWith('monthly-budget-cap'))) return 'time_bound';
  if (/no provider registered|no enabled\+healthy key|no usable key|decrypt-error|no-resolved-provider/.test(l)) return 'config';
  if (TIME_BOUND_REASON.test(l)) return 'time_bound';
  return 'other';
}
const TIME_BOUND_REASON = /cooldown|rpm|rpd|tpm|tpd|provider-daily-cap|provider-minute-cap|provider-daily-token-cap|key-concurrency|monthly-budget-cap/;

/**
 * Suffix for an exhaustion that ended because routing ran dry AFTER at least
 * one attempt (#2080). Without it, "All 1 routed attempt(s) failed" reads as a
 * failover that never moved to another provider, when in fact no other route
 * was left: the failed provider was ruled out for the request, and every
 * remaining candidate was unconfigured, on cooldown or unable to serve it. The
 * router's own summary says which; a strict pin says why only one model's
 * providers were eligible.
 */
export function failoverDeadEndNote(routeErr: any, strictPinnedModel?: string): string {
  const raw = typeof routeErr?.message === 'string' ? routeErr.message.trim() : '';
  // Drop the router's generic advice: the trail before this note already
  // says what failed, and "add more API keys" is not the point here.
  const summary = raw
    .replace(/^All models exhausted[:.]?\s*/i, '')
    .replace(/\s*Add more API keys or wait for rate limits to reset\.\s*/i, ' ')
    .trim();
  const reason = summary ? `: ${/[.!?]$/.test(summary) ? summary : `${summary}.`}` : '.';
  const pin = strictPinnedModel
    ? ` The request pinned model '${sanitizeProviderErrorMessage(strictPinnedModel)}', so failover only uses providers ` +
      `that serve that model; send model "auto" to let a different model take over.`
    : '';
  return ` Failover stopped because no other route could take the request${reason}${pin}`;
}

/**
 * How to report that no provider key can serve a request. A missing key is not
 * fixed by waiting, and coding agents resend a 503 (Codex up to 30 times) before
 * they show its message, so it is a 400 (#2569). A key that is only failing its
 * health check can come back by itself: that stays a retryable 503. So does a key
 * that worked before and now has a rejected check: only the third in a row turns
 * it off. A key that never worked is a wrong key, and waiting does not fix it.
 */
export function noProviderKeyError(): Pick<ExhaustionBody, 'kind' | 'status' | 'type' | 'code'> {
  const mayRecover = getDb().prepare("SELECT 1 FROM api_keys WHERE enabled = 1 AND (status = 'error' OR (status = 'invalid' AND last_healthy_at IS NOT NULL)) LIMIT 1").get() !== undefined;
  return mayRecover
    ? { kind: 'unavailable', status: 503, type: 'service_unavailable', code: 'no_providers_configured' }
    : { kind: 'bad_request', status: 400, type: 'invalid_request_error', code: 'no_providers_configured' };
}

/** "3 other vision models were skipped: 2 without tool support, 1 too small for this request." */
function skippedVisionModelsNote(classes: readonly RoutingDiagClass[]): string | undefined {
  const count = (cls: RoutingDiagClass) => classes.filter(c => c === cls).length;
  const reasons = ([
    [count('no_tools'), 'without tool support'],
    [count('no_structured'), 'without JSON output support'],
    [count('too_large'), 'too small for this request'],
  ] as const).filter(([n]) => n > 0);
  if (reasons.length === 0) return undefined;
  const total = reasons.reduce((sum, [n]) => sum + n, 0);
  return `${total} other vision model${total === 1 ? ' was' : 's were'} skipped: ${reasons.map(([n, why]) => `${n} ${why}`).join(', ')}.`;
}

export function routingExhaustionBody(routeErr: any): ExhaustionBody {
  const diag: string[] = Array.isArray(routeErr?.diagnostics) ? routeErr.diagnostics : [];
  const message: string = routeErr?.message ?? 'No model available to route this request';
  const classes = diag.map(classifyRoutingDiagLine);

  // Only an all-APINex check-in bench may receive this actionable code.
  // Mixed routes (including real RPM limits) keep the normal exhaustion verdict.
  if (diag.length > 0 && diag.every(line =>
    /^apinex\//i.test(line) && /checkin-required:\d+/.test(line) &&
    !/\b(?:cooldown|provider-minute-cap|rpm\/rpd-limit|tpm\/tpd-limit):\d+/.test(line)
  )) {
    return {
      kind: 'rate_limit', status: 429, type: 'rate_limit_error', code: 'provider_checkin_required',
      message: APINEX_CHECKIN_MESSAGE,
    };
  }

  if (diag.length === 0 || classes.every(c => c === 'config')) {
    return {
      ...noProviderKeyError(),
      message: diag.length === 0
        ? 'No provider key or enabled model is set up for this request yet. Add keys from more providers in Keys.'
        : 'No provider key is set up for any provider that has this model. Add keys from more providers in Keys.',
    };
  }

  // An image request (in the latest turn or in re-sent history) whose chain
  // holds no vision model that could be routed to: every candidate was either
  // text-only or had no usable key. Nothing will recover by waiting, so this is
  // the 422 the up-front gate gives, not a 429 (#2061). Reached when the gate
  // passed on catalog-wide capacity but THIS request's chain (a profile, a
  // model group, a tier alias) has no servable vision model, and on surfaces
  // without a gate of their own.
  if (classes.includes('no_vision') && classes.every(c => c === 'no_vision' || c === 'config')) {
    const skipped = classes.filter(c => c === 'no_vision').length;
    return {
      kind: 'bad_request',
      status: 422,
      type: 'invalid_request_error',
      code: 'no_vision_model',
      message: `This request includes an image, but none of your available models support vision (${skipped} text-only model${skipped === 1 ? '' : 's'} skipped). `
        + 'Add keys from more providers in Keys or remove the image.',
    };
  }

  if (classes.includes('no_tools') && classes.every(c => c === 'no_tools' || c === 'config')) {
    return {
      kind: 'bad_request',
      status: 422,
      type: 'invalid_request_error',
      code: 'no_tools_model',
      message: 'This request needs tool calling, but none of your available models support tools. Add keys from more providers in Keys.',
    };
  }

  if (classes.includes('no_structured') && classes.every(c => c === 'no_structured' || c === 'config')) {
    return {
      kind: 'bad_request',
      status: 422,
      type: 'invalid_request_error',
      code: 'routing_exhausted',
      message: 'This request needs structured JSON output, but none of your available providers support it. Add keys from more providers in Keys.',
    };
  }

  if (classes.every(c => c === 'too_large' || c === 'config') && classes.includes('too_large')) {
    return {
      kind: 'context_too_large',
      status: 413,
      type: 'invalid_request_error',
      code: 'context_length_exceeded',
      message: 'This request is too large for your available models. Shorten the conversation or add keys from more providers in Keys.',
    };
  }

  if (classes.every(c => c === 'no_vision' || c === 'no_tools' || c === 'no_structured' || c === 'too_large' || c === 'config')) {
    return {
      kind: 'bad_request',
      status: 422,
      type: 'invalid_request_error',
      code: 'routing_exhausted',
      message: 'None of your available models support all requirements for this request (vision, tools, or context size). Add keys from more providers in Keys.',
    };
  }

  if (classes.includes('monthly_budget') && classes.every(c => c === 'monthly_budget' || c === 'config' || c === 'too_large')) {
    return {
      kind: 'rate_limit', status: 429, type: 'rate_limit_error', code: 'quota_exceeded',
      retryAtMs: Date.parse(nextMonthResetAt()),
      message: 'Monthly key budget is used up. Raise the cap or add keys from more providers in Keys.',
    };
  }

  if (classes.some(c => c === 'time_bound') && classes.every(c => c !== 'other')) {
    const { paused, retryAtMs } = pausedKeysFor(routeErr?.pausedRoutes);
    // On an image request, text-only models are filtered first, so the other
    // capability lines are all vision models. Name them: their keys look healthy
    // on the Keys page, and waiting does not make them usable (#2653).
    const isImageRequest = classes.includes('no_vision');
    const note = isImageRequest ? skippedVisionModelsNote(classes) : undefined;
    const prefix = !isImageRequest
      ? undefined
      : note
        ? 'The vision-capable models that fit this request are rate-limited:'
        : 'All vision-capable models are rate-limited:';
    return {
      kind: 'rate_limit',
      status: 429,
      type: 'rate_limit_error',
      code: 'rate_limit_exceeded',
      ...(retryAtMs != null ? { retryAtMs } : {}),
      ...(paused.pausedKeyCount > 0 ? { pausedKeyCount: paused.pausedKeyCount, allReturnSameMinute: paused.allReturnSameMinute } : {}),
      message: formatPausedKeysMessage(paused.pausedKeyCount, retryAtMs, {
        prefix,
        note,
        allReturnSameMinute: paused.allReturnSameMinute,
      }),
    };
  }

  // Capability filters or mixed reasons: keep the router's verdict (429) but
  // stamp a machine-readable code so clients can tell it from a plain
  // rate-limit exhaustion.
  return {
    kind: 'rate_limit',
    status: typeof routeErr?.status === 'number' ? routeErr.status : 429,
    type: 'rate_limit_error',
    code: 'routing_exhausted',
    message,
  };
}

/** Log the router's per-candidate disposition for a zero-attempt exhaustion.
 *  Lives in the loop, not the surfaces: routing gave up before any upstream was
 *  tried, so nothing else records WHY the pool was empty, and an opaque
 *  routing_error is indistinguishable from a genuinely dry pool (issue _1).
 *  Every surface used to be responsible for logging this itself and only
 *  routes/proxy.ts ever did, so /v1/messages, /v1/responses and the inbound
 *  wires logged nothing. The loop owns the format; surfaces only name
 *  themselves via FallbackHooks.logIdentity. */
function logRoutingExhaustion(routeErr: any, identity?: FallbackHooks['logIdentity']): void {
  const disposition: string[] = Array.isArray(routeErr?.diagnostics) ? routeErr.diagnostics : [];
  const surface = identity?.surface ?? 'unidentified surface';
  const req = identity?.requestId ? ` req=${identity.requestId.replace(/-/g, '').slice(0, 6)}` : '';
  const requested = identity?.requestedModel ? ` requested=${identity.requestedModel}` : '';
  console.warn(
    `[FallbackLoop] ${surface} routing exhausted (no upstream tried)${req}${requested} ` +
    `candidates=${disposition.length}` +
    (disposition.length ? `:\n  ${disposition.join('\n  ')}` : ''),
  );
}

// What a surface's dispatch() returns to signal the response is finished and the
// loop must stop:
//   'done'      — the attempt succeeded and the full response was sent.
//   'committed' — a stream already flushed real bytes to the client, then hit a
//                 mid-stream error the surface surfaced honestly; no failover is
//                 possible, so stop without recording another retry.
export type DispatchOutcome = 'done' | 'committed';

/** Per-attempt handles the loop hands to dispatch. */
export interface DispatchContext {
  /**
   * Cancel this attempt's time-budget hedge. Idempotent and always safe to
   * call, including when hedging is not armed at all. See FallbackHooks.dispatch.
   */
  disarmHedge(): void;
}

// Per-request exhaustion metadata handed to the exhaustion hooks, so each
// surface can stamp X-Fallback-Attempts on error responses (previously
// success-only) without re-deriving the count.
export interface ExhaustionInfo {
  attempts: AttemptRecord[];
  timedOut: boolean;
}

export interface FallbackHooks {
  // True when the request carries an image. Drives the vision-specific block
  // causes; the rule comes from this flag, never from diagnostic text.
  requireVision?: boolean;
  // Defaults to getFallbackMaxAttempts() (fallback_max_attempts setting →
  // FALLBACK_MAX_ATTEMPTS env → FALLBACK_MAX_RETRIES = 20).
  maxRetries?: number;
  // Base wall-clock retry budget override, mostly for tests. Defaults to
  // getFallbackTimeBudgetMs() (setting → env → 45s; 0 disables).
  // Successful endpoint TTFB history can widen this floor.
  timeBudgetMs?: number;
  // Circuit-breaker threshold override, mostly for tests. Defaults to
  // getMaxConsecutiveUpstreamFails() (setting → env → 0 = disabled).
  breakerLimit?: number;
  // When provided, the loop records every failed attempt into THIS array (it
  // is the same array used for exhaustion bodies), so the surface can stamp
  // X-Fallback-Trail on successful responses too.
  attemptLog?: AttemptRecord[];
  // Names this surface in the shared routing-exhaustion diagnostics line the
  // loop logs when route() gave up before any upstream was tried (see
  // logRoutingExhaustion). Absent = the line still fires, without identifying
  // the surface or the request.
  logIdentity?: { surface: string; requestId?: string; requestedModel?: string };
  // The model id the client pinned, set ONLY when that pin routes strictly
  // over the model's own providers (a unified model group) and never reaches
  // a different model. Used to explain a failover that ran out of routes.
  strictPinnedModel?: string;
  // Returns true once the client has hung up. Checked before STARTING each
  // retry: a chain nobody is waiting for must not keep burning provider
  // quota. Surfaces additionally thread a client-disconnect AbortSignal into
  // the provider options (CompletionOptions.signal), so the in-flight
  // attempt's fetch/body/stream is canceled the moment the client goes; the
  // resulting client-abort throw stops the loop without any failure
  // bookkeeping (see the isClientAbortError branch below).
  clientGone?: () => boolean;
  // Fallback-v2 hedging: when provided, the loop starts a per-attempt timer
  // (remaining wall-clock budget) and calls this to ABORT the in-flight
  // upstream instead of just refusing to start the next retry behind a
  // stalled attempt. The surface aborts its composed fetch signal with
  // newHedgeAbortError(); the loop renders timedOut exhaustion, and benches the
  // model+key only when that attempt ate the whole budget by itself (see the
  // isHedgeAbortError branch below). Absent = pre-v2 behavior.
  //
  // The surface MUST abort only the CURRENT attempt's signal and hand the next
  // attempt a fresh one (replace its controller after aborting), because a
  // silent-window abort (see `streaming` below) fails over to another attempt.
  abortInFlight?: () => void;
  // True for a streaming request. Enables the per-attempt silent-window cap
  // (getAttemptSilentMs, #1960): dispatch runs under an upstream stream watch
  // (lib/upstream-watch.ts), and an attempt whose opened upstream stream sends
  // no bytes within the window is aborted and counted as an ordinary retryable
  // stall, so the loop fails over while budget remains. Non-streaming requests
  // never get the cap.
  streaming?: boolean;
  // Per-attempt silent-window override, mostly for tests. Defaults to
  // getAttemptSilentMs() (setting → env → 60s; 0 disables).
  attemptSilentMs?: number;
  // Skip state; recordRetryableFailure / recordAuthFailure (called by the loop)
  // mutate it, and the surface's route() reads it to exclude failed keys/models.
  state: FallbackState;

  /**
   * Pick a route for this attempt. Reads state.skipKeys / state.skipModels /
   * state.skipPlatforms.
   * Throws the router's RouteError when the pool is exhausted before any
   * upstream is tried (caught by the loop → onRoutingExhausted).
   */
  route(attempt: number): RouteResult;

  /**
   * Run one attempt against the chosen route. Return 'done' on success or
   * 'committed' when a stream already sent bytes and handled its own mid-stream
   * error. THROW a (possibly synthetic) provider error — an upstream HTTP error,
   * or an "empty completion" / "unparseable inline tool-call dialect" Error the
   * classifier already treats as retryable — to trigger failover; a
   * non-retryable throw becomes onFatal. A pre-commit failure MUST throw (not
   * return 'committed') so the loop can fail over invisibly. The loop enforces
   * this contract: any other return value is a programming error and fails
   * loudly instead of silently swallowing the request.
   *
   * `ctx.disarmHedge()` cancels the time-budget hedge for THIS attempt. Call it
   * the moment the attempt proves it is alive (first byte / headers flushed):
   * past that point the budget must not cancel it, because the answer is
   * already on its way and killing it would truncate a healthy response for no
   * failover benefit. Streaming surfaces are expected to call it; a
   * non-streaming attempt has nothing to disarm until it returns.
   */
  dispatch(route: RouteResult, attempt: number, ctx: DispatchContext): Promise<DispatchOutcome>;

  /** Trace + log a per-attempt failure (per-surface scope + logRequest args). */
  logFailure(route: RouteResult, err: any, attempt: number): void;

  /** Render a non-retryable provider error (per-surface body/status). `attempt`
   *  is the failing attempt's index = the number of prior fallback hops. */
  onFatal(route: RouteResult, err: any, attempt: number): void;

  /**
   * Render exhaustion when route() threw. `exhaustion` is always the shared
   * honest-status body: built from the attempt trail when at least one attempt
   * ran, or from routeErr's routing diagnostics (routingExhaustionBody) when
   * routing gave up before any upstream was tried. `lastError` is null in the
   * zero-attempt case; `routeErr` is passed for logging/diagnostics.
   */
  onRoutingExhausted(lastError: any, routeErr: any, exhaustion: ExhaustionBody, info: ExhaustionInfo): void;

  /** Render exhaustion after the attempt cap or the time budget was hit. */
  onExhausted(exhaustion: ExhaustionBody, info: ExhaustionInfo): void;
}

/**
 * The shared attempt loop. Owns iteration, the wall-clock retry budget, the
 * routeRequest-exhaustion path, the auth/retryable/fatal classification, the
 * per-failure bookkeeping (recordRetryableFailure / recordAuthFailure), the
 * attempt trail, and the final exhaustion body. Everything surface-specific —
 * request translation, stream framing, error-body shape, context handoff, group
 * routing — lives in the hooks.
 */
export async function runFallbackLoop(hooks: FallbackHooks): Promise<void> {
  // Durable per-attempt trace (P2 #15): every dispatched attempt — including
  // the successful final one — is recorded with timing and outcome, then
  // persisted as one insert batch into `request_attempts`, keyed to the
  // terminal `requests` row of this ladder; the ladder's earlier rows point at
  // that row (requests.attempts_request_id), so each of them shows the same
  // trail without a copy. The trace rides AsyncLocalStorage
  // so logRequest() (called deep inside the surfaces' dispatch closures) can
  // report back the row ids it writes without any surface changing. The flush
  // runs after the loop returns — i.e. after the response is finished — so it
  // never sits on the client's latency path, and it is a no-op when no
  // `requests` row was written (a pure abort writes its own 'canceled' row,
  // so its trace persists too).
  const trace = newRequestTrace();
  try {
    await runWithRequestTrace(trace, () => runFallbackLoopAttempts(hooks, trace));
  } finally {
    persistRequestAttempts(trace);
  }
}

async function runFallbackLoopAttempts(hooks: FallbackHooks, trace: RequestTrace): Promise<void> {
  const maxRetries = hooks.maxRetries ?? getFallbackMaxAttempts();
  const baseBudgetMs = hooks.timeBudgetMs ?? getFallbackTimeBudgetMs();
  // #1960 silent-window cap: streaming surfaces that can abort an attempt.
  const attemptSilentMs = hooks.streaming && hooks.abortInFlight
    ? Math.max(0, hooks.attemptSilentMs ?? getAttemptSilentMs())
    : 0;
  const startedAt = Date.now();
  const attempts: AttemptRecord[] = hooks.attemptLog ?? [];
  const attemptedRoutes: PausedRoute[] = [];
  const refusedAttempts: RefusedAttempt[] = [];
  const keyOrdinals = new Map<string, number>();
  const keyOrdinal = (route: RouteResult): number => {
    const key = `${route.platform}:${route.keyId}`;
    let ord = keyOrdinals.get(key);
    if (ord === undefined) {
      ord = keyOrdinals.size + 1;
      keyOrdinals.set(key, ord);
    }
    return ord;
  };
  let lastError: any = null;

  const annotateBlock = (body: ExhaustionBody, diag?: readonly string[]): ExhaustionBody => {
    const result = blockCause({
      status: body.status,
      requireVision: hooks.requireVision === true,
      diag,
      attempts,
    });
    if (result) {
      body.cause = result.cause;
      if (result.detail) body.causeDetail = result.detail;
    }
    return body;
  };
  const onExhausted = (body: ExhaustionBody, info: ExhaustionInfo): void =>
    hooks.onExhausted(annotateBlock(body), info);
  const onRoutingExhausted = (lastErr: any, routeErr: any, body: ExhaustionBody, info: ExhaustionInfo): void =>
    hooks.onRoutingExhausted(lastErr, routeErr, annotateBlock(body, routeErr?.diagnostics), info);

  // Circuit-breaker guardrail (default off): the Nth consecutive upstream
  // failure aborts the chain with a 503 instead of grinding the remaining
  // candidates of a pool that is failing across the board. Auth failures count
  // too — a wall of dead keys is exactly the "stop early" case. Within one
  // request every recorded failure is consecutive by construction (a success
  // ends the loop), so this is "max upstream failures per request".
  const breaker = newBreaker(hooks.breakerLimit);
  const stopIfBreakerTripped = (): boolean => {
    if (!recordBreakerFailure(breaker)) return false;
    // Tripped after the client already hung up: stop the chain, but there is
    // no socket to render an exhaustion body to (mirrors the loop-top
    // clientGone check).
    if (hooks.clientGone?.()) {
      console.log(`[FallbackLoop] breaker tripped after client disconnect — stopping without rendering (${attempts.length} failed attempt(s))`);
      return true;
    }
    onExhausted(
      exhaustedRetryError(lastError, maxRetries, { attempts, breakerFails: breaker.consecutive }),
      { attempts, timedOut: false },
    );
    return true;
  };

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    // Client disconnect: nobody is waiting for this chain anymore, so stop
    // burning provider quota on retries. Nothing to render — the socket is
    // gone — so return without calling any exhaustion hook.
    if (attempt > 0 && hooks.clientGone?.()) {
      console.log(`[FallbackLoop] client disconnected — stopping failover after ${attempts.length} failed attempt(s)`);
      return;
    }

    let route: RouteResult;
    try {
      route = routeAroundBusyPlatforms(hooks.state, () => hooks.route(attempt));
    } catch (routeErr) {
      // With no candidate to supply an endpoint-specific allowance, retain
      // the original timeout diagnosis when the base budget is already spent.
      if (attempt > 1 && baseBudgetMs > 0 && Date.now() - startedAt >= baseBudgetMs) {
        onExhausted(
          exhaustedRetryError(lastError, maxRetries, { attempts, timedOut: true, budgetMs: baseBudgetMs }),
          { attempts, timedOut: true },
        );
        return;
      }
      const refusals = refusedAttempts.length === attempts.length
        ? refusalsBehindDeadEnd(routeErr, refusedAttempts)
        : null;
      let exhaustion = refusals
        ? (refusals.kind === 'payment_required' ? paymentRequiredBody(refusals.reasons) : accountRefusedBody(refusals.reasons))
        : lastError ? exhaustedRetryError(lastError, undefined, {
            attempts,
            pausedRoutes: Array.isArray((routeErr as any)?.pausedRoutes)
              ? [...attemptedRoutes, ...(routeErr as any).pausedRoutes]
              : undefined,
          })
        : routingExhaustionBody(routeErr);
      // The trail alone reads as "failover never moved to another provider"
      // (#2080). Say why it stopped: no other route was left to try.
      // For rate-limit exhaustions, the concise paused-keys message already
      // explains why nothing else ran (avoid appending "N models skipped" noise),
      // so only add the pinned-model note when relevant.
      if (lastError && !refusals) {
        const base = exhaustion.message.trimEnd();
        const sep = /[.!?]$/.test(base) ? '' : '.';
        if (exhaustion.kind === 'rate_limit') {
          if (hooks.strictPinnedModel) {
            exhaustion = {
              ...exhaustion,
              message: `${base}${sep} This request pinned model '${sanitizeProviderErrorMessage(hooks.strictPinnedModel)}'; use "auto" to allow other models.`,
            };
          }
        } else {
          exhaustion = { ...exhaustion, message: base + sep + failoverDeadEndNote(routeErr, hooks.strictPinnedModel) };
        }
      }
      // Zero attempts ran: log the router's per-candidate disposition, the only
      // record of why the pool was empty. With prior attempts the trail in the
      // exhaustion body already explains the failure.
      if (!lastError) logRoutingExhaustion(routeErr, hooks.logIdentity);
      if (exhaustion.code === 'no_vision_model') {
        logVisionBlocked({
          surface: hooks.logIdentity?.surface ?? 'unidentified surface',
          stage: 'routing',
          requestId: hooks.logIdentity?.requestId,
          candidates: Array.isArray((routeErr as { diagnostics?: unknown })?.diagnostics)
            ? (routeErr as { diagnostics: unknown[] }).diagnostics.length
            : undefined,
        });
      }
      onRoutingExhausted(lastError, routeErr, exhaustion, { attempts, timedOut: false });
      return;
    }

    let hedgeTimer: NodeJS.Timeout | undefined;
    let silentTimer: NodeJS.Timeout | undefined;
    let silentCapFired = false;
    // Once settled (activity, commit, budget abort) the cap never re-arms for
    // this attempt; it arms at most once, on the first opened upstream stream.
    let silentSettled = false;
    try {
    // Every free candidate is gone and this key is at its concurrency cap (#2401): take
    // the request's turn in the key's queue before dispatching. Inside the try/finally on
    // purpose, so every way out of the wait frees the lease.
    if (route.waitForSlot) {
      // One allowance for the whole request, however many keys it queues for, and never
      // past the deadline the calling surface declared.
      const budgetLeft = baseBudgetMs > 0 ? baseBudgetMs - (Date.now() - startedAt) : Infinity;
      const queuedAt = Date.now();
      const granted = await route.waitForSlot(Math.min(budgetLeft, MAX_KEY_CONCURRENCY_WAIT_MS));
      // Nobody is waiting for the answer anymore: don't spend quota on it.
      if (hooks.clientGone?.()) {
        console.log(`[FallbackLoop] client disconnected while queued for a concurrency slot — stopping without dispatching (${attempts.length} failed attempt(s))`);
        return;
      }
      if (!granted) {
        // Our own cap kept this request waiting. That says nothing about the provider or
        // the key, so no cooldown, penalty or failed attempt: route once more without
        // queueing, which answers with whatever is free by now or a plain "busy" 429.
        console.log(`[FallbackLoop] ${route.platform} key ${route.keyId}: no concurrency slot after ${Date.now() - queuedAt}ms`);
        // Nothing was tried, so the first time this does not use up an attempt.
        if (!hooks.state.skipKeys.has(NO_KEY_QUEUE)) attempt--;
        hooks.state.skipKeys.add(NO_KEY_QUEUE);
        continue;
      }
    }
    // Select the endpoint before checking the budget: a slow endpoint may
    // still have time even after the base budget has expired. Recompute from
    // the base for every candidate so its allowance cannot leak to a faster
    // endpoint later in the ladder. The clock still starts at loop entry.
    const budgetMs = attempt > 1
      ? getEndpointTimeBudgetMs(baseBudgetMs, route.platform, route.endpointScope)
      : baseBudgetMs;
    // Attempt 0 and the first retry remain exempt (#751). Routing reserves a
    // lease, so even a candidate rejected here must pass through finally.
    if (attempt > 1 && budgetMs > 0 && Date.now() - startedAt >= budgetMs) {
      onExhausted(
        exhaustedRetryError(lastError, maxRetries, { attempts, timedOut: true, budgetMs }),
        { attempts, timedOut: true },
      );
      return;
    }

    attemptedRoutes.push({ platform: route.platform, modelId: route.modelId, keyId: route.keyId });

    // Per-attempt trace record: pushed exactly once per dispatched attempt, on
    // whichever exit the attempt takes. startOffsetMs/durationMs bracket the
    // dispatch (for a successful stream, durationMs runs until the response
    // finished — that IS the attempt). When the attempt ended on an error, a
    // short REDACTED summary of it rides along — the outcome class alone loses
    // the provider's actual words, which is exactly what the dashboard's
    // drill-down needs to answer "why did this hop fail".
    const attemptStartedAt = Date.now();
    const traceAttempt = (outcome: AttemptOutcome, err?: any): void => {
      trace.records.push({
        ordinal: trace.records.length,
        platform: route.platform,
        modelId: route.modelId,
        keyOrdinal: keyOrdinal(route),
        keyLabel: route.keyLabel ?? null,
        outcome,
        startOffsetMs: attemptStartedAt - startedAt,
        durationMs: Date.now() - attemptStartedAt,
        errorSummary: err != null ? summarizeAttemptError(err?.message) : null,
      });
    };

    // Everything from here to the end of the iteration runs inside a finally that
    // frees the route's in-flight lease. Every exit — success, auth rotation,
    // retryable continue, fatal, breaker trip, contract violation — passes through
    // it, so no path can leak a lease and leave the key's concurrency budget short.
    // Success accounting happens inside dispatch, so the persisted counters are
    // already written by the time the provisional lease goes away.
    // Fallback-v2 hedging: arm a timer for the remaining wall-clock budget so a
    // STALLED attempt is aborted mid-flight (abortInFlight) instead of only
    // refusing to start the next retry behind it. Mirrors the loop-top budget
    // check — attempt 0 and the first retry always run (#751).
    //
    // The timer only covers the silent window. dispatch calls ctx.disarmHedge()
    // as soon as the attempt proves it is alive (first byte / headers flushed),
    // because past that point cancelling would truncate a healthy response and
    // buy nothing: a committed stream can no longer fail over anyway. Slow is
    // not the same as stalled, and only stalled is worth killing.
    const settleSilentCap = () => {
      silentSettled = true;
      if (silentTimer) {
        clearTimeout(silentTimer);
        silentTimer = undefined;
      }
    };
    const disarmHedge = () => {
      if (hedgeTimer) {
        clearTimeout(hedgeTimer);
        hedgeTimer = undefined;
      }
      settleSilentCap();
    };
    if (attempt > 1 && budgetMs > 0 && hooks.abortInFlight) {
      const remaining = budgetMs - (Date.now() - startedAt);
      if (remaining > 0) {
        hedgeTimer = setTimeout(() => {
          hedgeTimer = undefined;
          settleSilentCap(); // one abort per attempt
          console.log(`[FallbackLoop] retry time budget (${budgetMs}ms) expired with no first byte on ${route.platform}/${route.modelId} — aborting stalled upstream`);
          hooks.abortInFlight?.();
        }, remaining);
      }
    }
    // #1960: a streaming attempt also gets the per-attempt silent-window cap
    // (EVERY attempt, including the #751-exempt first two: a stall there burns
    // the budget just the same). It arms when the provider reports an opened
    // upstream stream and is cancelled by the first body byte of any kind, by
    // commit (disarmHedge) or by the budget hedge. `silentCapFired` tells the
    // catch below that this attempt stalled on its own, so it fails over
    // instead of rendering exhaustion. When the budget timer would fire first,
    // it wins (cap skipped) and behaves as before.
    const upstreamWatch: UpstreamStreamWatch | undefined = attemptSilentMs > 0 ? {
      opened: (patienceMs: number) => {
        if (silentSettled || silentTimer) return;
        // A platform that declared a longer first-byte patience (or none at
        // all: 0 = unbounded) keeps its own watchdog.
        if (patienceMs <= 0 || patienceMs > STANDARD_FIRST_BYTE_PATIENCE_MS) {
          silentSettled = true;
          return;
        }
        const remaining = hedgeTimer ? budgetMs - (Date.now() - startedAt) : Infinity;
        if (attemptSilentMs >= remaining) {
          silentSettled = true;
          return;
        }
        silentTimer = setTimeout(() => {
          silentTimer = undefined;
          silentSettled = true;
          if (hedgeTimer) {
            clearTimeout(hedgeTimer);
            hedgeTimer = undefined;
          }
          silentCapFired = true;
          console.log(`[FallbackLoop] no upstream bytes from ${route.platform}/${route.modelId} within the ${attemptSilentMs}ms attempt silent window — aborting stalled upstream and failing over`);
          hooks.abortInFlight?.();
        }, attemptSilentMs);
      },
      activity: settleSilentCap,
    } : undefined;
    let outcome: DispatchOutcome;
    try {
      // #590 (per-key proxy): if THIS key carries its own proxy URL, route the
      // attempt through it (withKeyProxy → proxyFetch reads the ALS store);
      // otherwise the global proxy / direct path applies as before. The URL
      // arrives already decrypted on the route (services/router.ts), so an
      // attempt costs nothing extra — no query, no decrypt.
      // #1947: a model's own route, when it has one, wins over the key's.
      outcome = await withModelEgress(route.egress, () => withKeyProxy(route.proxyUrl, () => runWithUpstreamWatch(upstreamWatch, () => hooks.dispatch(route, attempt, { disarmHedge }))));
    } catch (err: any) {
      // Client-caused abort: the composed fetch signal fired because OUR
      // client hung up mid-attempt (see newClientAbortError). Not a
      // provider-health signal — no cooldown, no penalty, no failure stats,
      // no logFailure 'error' row — and no further attempts either: nobody is
      // waiting, and there is no socket to render anything to. The finally
      // below still frees the in-flight lease.
      if (isClientAbortError(err)) {
        const elapsedMs = Date.now() - startedAt;
        console.log(`[FallbackLoop] client disconnected mid-attempt on ${route.platform}/${route.modelId} — upstream canceled, stopping without benching`);
        // Visibility row (#752): a pure abort used to leave NOTHING in the
        // requests table, so the dashboard showed no trace of the request.
        // Status 'canceled' is neither success nor failure — every stats/
        // scoring query excludes it — and this row is also the parent the
        // attempt-trace batch below keys to.
        logRequest(route.platform, route.modelId, route.keyId, 'canceled', 0, 0, elapsedMs,
          `client disconnected after ${(elapsedMs / 1000).toFixed(1)}s; upstream request canceled`);
        traceAttempt('client_abort');
        return;
      }
      // Time-budget hedge abort: the wall-clock retry budget expired while this
      // attempt was still in flight, and the surface aborted the composed fetch
      // signal (see newHedgeAbortError). The budget is spent either way, so we
      // render timedOut exhaustion exactly like the loop-top budget check does.
      //
      // Whether it also counts as a provider-health signal depends on how much
      // of the silence belongs to THIS attempt. Sharing a budget that earlier
      // attempts already mostly spent says nothing about this route — it was
      // simply last in line, and cancelling it is a scheduling accident. But an
      // attempt that stayed silent for most of the operator's whole declared
      // patience on its own produced no first byte over that entire window,
      // and that is a stalled upstream. Left unbenched it stays at the head of the route
      // order and re-stalls every subsequent request, burning the full budget
      // each time and starving the healthy routes queued behind it — observed
      // in production as one dead free-tier route 45s-ing every request for
      // hours. Benching costs a short transient cooldown (a timeout is not a
      // rate-limit signal, so cooldownDecisionForError keeps it light) plus the
      // gradual model-level sink, both of which decay on their own if the route
      // recovers.
      // #1960: the per-attempt silent-window cap fired (not the budget). This
      // route stalled on its own — it is an ordinary retryable failure: log
      // it, bench it lightly (a timeout, not a rate-limit signal), and move on
      // to the next route. The loop-top budget check still decides whether a
      // further attempt may start, so an exhausted budget renders the same
      // timedOut exhaustion as before.
      if (isHedgeAbortError(err) && silentCapFired) {
        const stallErr = Object.assign(
          new Error(`upstream stalled: no bytes from ${route.platform}/${route.modelId} within ${attemptSilentMs}ms of the stream opening (attempt silent-window timeout)`),
          { status: 504 },
        );
        hooks.logFailure(route, stallErr, attempt);
        recordRetryableFailure(route, stallErr, hooks.state);
        attempts.push({ platform: route.platform, modelId: route.modelId, keyOrdinal: keyOrdinal(route), errorClass: 'timeout' });
        traceAttempt('timeout', stallErr);
        lastError = stallErr;
        if (stopIfBreakerTripped()) return;
        continue;
      }
      if (isHedgeAbortError(err)) {
        const elapsedMs = Date.now() - startedAt;
        const attemptElapsedMs = Date.now() - attemptStartedAt;
        const ownedWholeBudget = budgetMs > 0
          && attemptElapsedMs >= budgetMs * HEDGE_BENCH_MIN_SILENT_FRACTION;
        if (ownedWholeBudget) {
          hooks.logFailure(route, err, attempt);
          recordRetryableFailure(route, err, hooks.state);
        }
        console.log(`[FallbackLoop] retry time budget expired mid-attempt on ${route.platform}/${route.modelId} after ${(elapsedMs / 1000).toFixed(1)}s — rendering timedOut exhaustion ${ownedWholeBudget ? `and benching the route (silent for the whole ${budgetMs}ms budget)` : 'without benching'}`);
        onExhausted(
          exhaustedRetryError(lastError, maxRetries, { attempts, timedOut: true, budgetMs }),
          { attempts, timedOut: true },
        );
        traceAttempt('timeout', err);
        return;
      }
      hooks.logFailure(route, err, attempt);
      if (isKeyAuthError(err)) {
        // KEY-fatal, not request-fatal: rotate past the bad key and revalidate
        // it immediately instead of 502-ing while healthy routes sit idle.
        recordAuthFailure(route, hooks.state);
        attempts.push({ platform: route.platform, modelId: route.modelId, keyOrdinal: keyOrdinal(route), errorClass: 'auth' });
        traceAttempt('auth', err);
        lastError = err;
        if (stopIfBreakerTripped()) return;
        continue;
      }
      if (isRetryableError(err)) {
        const exempt = recordRetryableFailure(route, err, hooks.state);
        // An in-band provider error that arrives only after the attempt has
        // silently consumed most of the operator's whole budget (#1218 Gap 3:
        // nvidia ran 140.7s before surfacing "Service temporarily overloaded",
        // leaving scraps for the next hop) behaved like a stall for its entire
        // window — the hedge-abort bench would have fired had the abort landed
        // first. Give the late error the same treatment the hedge abort gets:
        // bench the route so the ladder's next hop keeps a usable budget,
        // instead of re-stalling on this route every request. Errors that
        // arrive EARLY (the common Groq tool_use_failed shape) stay unbenced —
        // a fast verdict costs the ladder nothing.
        const errStr = err?.message ?? '';
        if (
          budgetMs > 0
          && typeof errStr === 'string' && errStr.includes('in-band provider error')
          && Date.now() - attemptStartedAt >= budgetMs * HEDGE_BENCH_MIN_SILENT_FRACTION
        ) {
          setCooldown(route.platform, route.modelId, route.keyId, TRUNCATION_BENCH_MS, 'heuristic');
          console.warn(`[FallbackLoop] ${route.platform}/${route.modelId}: in-band provider error after ${((Date.now() - attemptStartedAt) / 1000).toFixed(1)}s silent — benching the route ${Math.round(TRUNCATION_BENCH_MS / 1000)}s (#1218 Gap 3)`);
        }
        const errorClass = classifyAttemptError(err);
        if (errorClass === 'account_refused') {
          refusedAttempts.push({
            kind: 'account_refused',
            modelDbId: route.modelDbId,
            route: { platform: route.platform, modelId: route.modelId, keyId: route.keyId },
            reason: sanitizeProviderErrorMessage(err?.message),
          });
        } else if (errorClass === 'out_of_credits' && !isApinexCheckinRequired(route.platform, err)) {
          refusedAttempts.push({
            kind: 'payment_required',
            modelDbId: route.modelDbId,
            route: { platform: route.platform, modelId: route.modelId, keyId: route.keyId },
            reason: sanitizeProviderErrorMessage(err?.message),
          });
        }
        attempts.push({ platform: route.platform, modelId: route.modelId, keyOrdinal: keyOrdinal(route), errorClass });
        traceAttempt(errorClass, err);
        lastError = err;
        // A still-exempt skipBench failure (format ignored, hidden-reasoning
        // truncation under the streak limit) is model behavior, not provider
        // health — recordRetryableFailure skipped the cooldown/penalty for it,
        // and it must not count toward the "pool looks unhealthy" breaker
        // either: three prose answers to a json_schema request say nothing
        // about whether candidate four is up. Once the empty-completion streak
        // lifts the exemption (#751), the failure counts everywhere.
        if (!exempt && stopIfBreakerTripped()) return;
        continue;
      }
      traceAttempt(classifyAttemptError(err), err);
      hooks.onFatal(route, err, attempt);
      return;
    }

    // Enforce the dispatch contract: 'done'/'committed' mean the response is
    // finished. Anything else (a stray `return` in an adapter) would silently
    // swallow the request, so fail loudly. Deliberately OUTSIDE the try/catch:
    // the violation message embeds route.modelId, and a model id containing a
    // digit run like "2503" would match a retryable-error substring and make
    // the loop re-dispatch the buggy adapter until exhaustion. Routing straight
    // to onFatal renders an immediate 502 with no retryability classification.
    if (outcome !== 'done' && outcome !== 'committed') {
      const violation = new Error(
        `fallback-loop dispatch contract violation on ${route.platform}/${route.modelId}: ` +
        `expected 'done' or 'committed', got ${JSON.stringify(outcome)}`,
      );
      console.error('[FallbackLoop]', violation.message);
      hooks.logFailure(route, violation, attempt);
      traceAttempt('error', violation);
      hooks.onFatal(route, violation, attempt);
      return;
    }
    // Terminal attempt: 'done' produced the response; 'committed' means the
    // stream had already flushed bytes when the attempt ended (mid-stream
    // error or pre-commit disconnect) — the parent row carries the specifics.
    traceAttempt(outcome === 'done' ? 'ok' : 'committed');
    return;
    } finally {
      if (hedgeTimer) clearTimeout(hedgeTimer);
      if (silentTimer) clearTimeout(silentTimer);
      route.release?.();
    }
  }

  onExhausted(
    exhaustedRetryError(lastError, maxRetries, { attempts }),
    { attempts, timedOut: false },
  );
}
