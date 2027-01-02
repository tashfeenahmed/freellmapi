import { getDb, getSetting as dbGetSetting, setSetting as dbSetSetting } from '../db/index.js';
import type { ModelEgress } from '../lib/proxy.js';
import { getModelEgress } from './model-egress.js';
import { getProvider, hasProvider, resolveProvider } from '../providers/index.js';
import { decrypt } from '../lib/crypto.js';
import { decryptProxyUrl } from '../lib/key-proxy.js';
import {
  canMakeRequest,
  canUseTokens,
  isOnCooldown,
  getCooldownSource,
  canUseProvider,
  canUseProviderMinute,
  canUseProviderTokens,
  canUseKeyConcurrency,
  queueForKeyConcurrency,
  type KeySlotWait,
  acquireLease,
  releaseLease,
  getPausedKeysSummary,
  summarizePausedRoutes,
  type PausedRoute,
  modelWindowUsedFraction,
} from './ratelimit.js';
import {
  BANDIT_PRESETS, DEFAULT_STRATEGY, type PresetStrategy, type RoutingStrategy, type RoutingWeights,
  type KeySelectionStrategy,
  reliabilityPosterior, expectedReliability, sampleBeta,
  speedScore, intelligenceScore, intelligenceComposite, headroomFactor, rateWindowHeadroomFactor,
  rateLimitFactor, combineScore,
  peakAdjustedWeights, taskAdjustedWeights, TASK_WEIGHT_SHARE, isValidPeakHour, isValidTimezone,
  DEFAULT_PEAK_HOURS, type PeakHoursConfig,
  observedSpeedRank, TIMEOUT_LATENCY_CAP_MS,
  type HeadroomThresholds,
} from './scoring.js';
import { TIMEOUT_ERROR_MARKERS, isProviderMomentFailure, isKeyScopedFailure, isContextTooLargeError } from '../lib/error-classify.js';
import { checkMonthlyBudget, reserveMonthlyBudget } from './key-budget.js';
import { cloudflareNeuronsAvailable } from './cloudflare-neurons.js';
import { applyModelWeightOverride, getModelWeightOverrides } from './model-weight-overrides.js';
import { modelsWithOverriddenField, retiredUpstreamSwitchedOffSql } from './model-state.js';
import { parseBudget } from '../lib/budget.js';
import { platformDropsResponseFormat } from '../lib/sampling-params.js';
import { minContextWindowFloor, passesContextWindowFloor } from '../lib/min-context-window.js';
import { isUnifyEnabled, getModelGroups, resolveRequestedIdForDispatch } from './model-groups.js';
import { getActiveProfileId } from './profile-models.js';
import { getClientContext } from '../lib/client-context.js';
import { customEndpointKeyIds } from './custom-endpoint.js';
import { isDegraded } from './degradation.js';
import { modelStatsKey, endpointScopeForBaseUrl } from '../lib/endpoint-scope.js';
import { isToolBenched } from '../lib/tool-capability.js';
import { parseModelScope, scopeAllows } from '../lib/model-scope.js';
import { getKeyQuotaHeadroom, inferQuotaPoolKey } from './provider-quota.js';
import type { BaseProvider } from '../providers/base.js';
import type { Platform } from '@freellmapi/shared/types.js';
import { effectiveGoogleTarget } from '../lib/google-aliases.js';
import type { Db } from '../db/types.js';

class RouteError extends Error {
  status: number;
  // Per-model disposition of the chain at the moment routing gave up: one line
  // per considered model with the reason it could not serve (no key, cooldown,
  // provider cap, rpm/rpd, tpm/tpd, context too small, …). Populated only on the
  // synchronous "all exhausted" throw, where NO upstream was tried and nothing
  // else logs WHY the pool was empty (issue _1: opaque routing_error 429).
  diagnostics?: string[];
  // The routes this request could have used but for a cooldown, so the error
  // counts those keys only and not every paused key in the pool (#2653).
  pausedRoutes?: PausedRoute[];
  constructor(message: string, status: number, diagnostics?: string[], pausedRoutes?: PausedRoute[]) {
    super(message);
    this.status = status;
    this.diagnostics = diagnostics;
    this.pausedRoutes = pausedRoutes;
  }
}

// Human-readable retry ETA from a cooldown expiry timestamp (#423). Null when
// nothing is cooling down or it already lapsed.
export function formatResetEta(soonestResetMs: number | null | undefined, now = Date.now()): string | null {
  if (soonestResetMs == null) return null;
  const deltaMs = soonestResetMs - now;
  if (deltaMs <= 0) return null;
  const secs = Math.round(deltaMs / 1000);
  if (secs < 90) return `~${secs}s`;
  const mins = Math.round(secs / 60);
  if (mins < 90) return `~${mins}m`;
  return `~${Math.round(mins / 60)}h`;
}

/**
 * Plain-English relative return time for client-facing messages
 * (e.g. "in about 6 minutes"). Returns null when unknown or already lapsed.
 */
export function formatRelativeReturnTime(resumeAtMs: number | null | undefined, now = Date.now()): string | null {
  if (resumeAtMs == null) return null;
  const deltaMs = resumeAtMs - now;
  if (deltaMs <= 0) return null;
  const secs = Math.round(deltaMs / 1000);
  if (secs < 45) return 'in under a minute';
  const mins = Math.round(secs / 60);
  if (mins <= 1) return 'in about 1 minute';
  if (mins < 90) return `in about ${mins} minutes`;
  const hours = Math.round(mins / 60);
  if (hours <= 1) return 'in about 1 hour';
  return `in about ${hours} hours`;
}

/**
 * Short, plain-English rate-limit/paused-keys error message for API clients.
 * Always states how many keys are paused (when known), when the first comes
 * back in relative time (when known), and what to do.
 */
export function formatPausedKeysMessage(
  pausedKeyCount: number,
  soonestResumeAtMs: number | null | undefined,
  opts?: { now?: number; prefix?: string; note?: string; timedOut?: boolean; budgetMs?: number; allReturnSameMinute?: boolean },
): string {
  const eta = formatRelativeReturnTime(soonestResumeAtMs, opts?.now);
  const prefix = opts?.prefix ? `${opts.prefix} ` : '';
  const budgetNote = opts?.timedOut && opts.budgetMs
    ? ` (retry time budget ${Math.round(opts.budgetMs / 1000)}s exceeded)`
    : '';
  const action = `${opts?.note ? `${opts.note} ` : ''}Add keys from more providers in Keys.`;

  if (pausedKeyCount === 1) {
    const first = eta
      ? `${prefix}1 key is paused by provider free limits and comes back ${eta}${budgetNote}.`
      : `${prefix}1 key is paused by provider free limits and will come back on its own${budgetNote}.`;
    return `${first} ${action}`;
  }
  if (pausedKeyCount > 1) {
    const first = eta
      ? (opts?.allReturnSameMinute
        ? `${prefix}${pausedKeyCount} keys are paused by provider free limits and come back ${eta}${budgetNote}.`
        : `${prefix}${pausedKeyCount} keys are paused by provider free limits, and the first comes back ${eta}${budgetNote}.`)
      : `${prefix}${pausedKeyCount} keys are paused by provider free limits and will come back on their own${budgetNote}.`;
    return `${first} ${action}`;
  }
  const first = eta
    ? `${prefix}All available keys hit provider free limits, and the first comes back ${eta}${budgetNote}.`
    : `${prefix}All available keys hit provider free limits right now${budgetNote}.`;
  return `${first} ${action}`;
}

const EXHAUSTION_ADVICE = 'Add more API keys or wait for rate limits to reset.';
/** Waiting does not help here (#2596). */
const NO_KEY_ADVICE = 'Turn on or add an API key for it on the Keys page.';

// Roll the per-model diagnostics (see RouteError.diagnostics) up into a short,
// client-safe summary so an exhausted caller learns WHY the pool was empty
// instead of a bare "All models exhausted" (#423). Buckets are aggregate
// counts only — no key material, no per-key detail. Classifies off the whole
// line (model ids can contain ':' so splitting label from reason is unsafe).
export function summarizeExhaustion(
  diag: string[] | undefined,
  soonestResetMs?: number | null,
  now = Date.now(),
  keylessSkipped = 0,
): string {
  const eta = formatResetEta(soonestResetMs, now);
  const etaSuffix = eta ? ` Soonest reset ${eta}.` : '';
  // Models dropped before the walk (#423 follow-up) are reported separately and
  // never counted as "routes checked": they were never candidates, and folding
  // them into the total inflates the pool the caller thinks it has.
  const keylessSuffix = keylessSkipped > 0
    ? ` ${keylessSkipped} model${keylessSkipped === 1 ? '' : 's'} skipped: no key configured for their platform.`
    : '';
  if (!diag || diag.length === 0) {
    return `All models exhausted. ${EXHAUSTION_ADVICE}${etaSuffix}${keylessSuffix}`;
  }

  const counts: Record<string, number> = {};
  const bump = (bucket: string) => { counts[bucket] = (counts[bucket] ?? 0) + 1; };
  for (const line of diag) {
    const l = line.toLowerCase();
    if (l.includes('no provider registered')) bump('unsupported provider');
    else if (/no enabled\+healthy key|no usable key|decrypt-error/.test(l)) bump('no usable key configured');
    else if (l.includes('< estimated')) bump('prompt too large for the model');
    else if (l.includes('no vision support')) bump('model lacks vision');
    else if (l.includes('no tool-calling support')) bump('model lacks tool-calling');
    else if (l.includes('drops response_format')) bump('platform cannot honor response_format');
    else if (/ruled out|already-failed/.test(l)) bump('failed earlier this request');
    else if (/cooldown|rpm|rpd|tpm|tpd|provider-daily-(?:token-)?cap|provider-minute-cap/.test(l)) bump('rate-limited or on cooldown');
    else bump('unavailable');
  }
  // Most actionable buckets first.
  const order = [
    'rate-limited or on cooldown',
    'no usable key configured',
    'prompt too large for the model',
    'model lacks vision',
    'model lacks tool-calling',
    'platform cannot honor response_format',
    'failed earlier this request',
    'unsupported provider',
    'unavailable',
  ];
  const parts = order.filter(b => counts[b]).map(b => `${counts[b]} ${b}`);
  const total = diag.length;
  const advice = counts['no usable key configured'] === total ? NO_KEY_ADVICE : EXHAUSTION_ADVICE;
  return `All models exhausted: ${total} route${total === 1 ? '' : 's'} checked (${parts.join(', ')}). ${advice}${etaSuffix}${keylessSuffix}`;
}

interface KeyRow {
  id: number;
  platform: string;
  label: string | null;
  encrypted_key: string;
  iv: string;
  auth_tag: string;
  status: string;
  enabled: number;
  base_url: string | null;
  // Optional JSON array of model_id strings this key may serve; NULL = every
  // model of its platform (#657).
  model_scope_json: string | null;
  // Encrypted per-key proxy override (#590); all NULL = no override.
  proxy_encrypted: string | null;
  proxy_iv: string | null;
  proxy_auth_tag: string | null;
  // Explicit operator priority within a provider (#2632); lower = tried first.
  priority?: number;
}

// Chain row joined with the model fields the bandit needs to score it.
export interface ChainRow {
  model_db_id: number;
  priority: number;
  enabled: number;
  platform: string;
  model_id: string;
  display_name: string;
  intelligence_rank: number;
  size_label: string;
  monthly_token_budget: string;
  rpm_limit: number | null;
  rpd_limit: number | null;
  tpm_limit: number | null;
  tpd_limit: number | null;
  supports_vision: number;
  supports_tools: number;
  context_window: number | null;
  // Custom models bind to the api_keys row carrying their endpoint (#212);
  // NULL for built-in platforms.
  key_id: number | null;
  // The endpoint this row belongs to ('' for catalog platforms). Two relays can
  // each hold a row for the same model_id, and everything scored or rate-limited
  // per model has to tell them apart (#651).
  endpoint_scope: string;
  /**
   * Ordering TIER, ahead of score. 0 (the default, and what every other chain
   * builder produces) is a normal candidate. A higher number is a fallback that
   * may only serve once every lower tier is exhausted, however good its live
   * numbers are — currently set only for a member reached through a group's
   * auto-derived slug rather than the model id the client actually wrote, where
   * answering on score alone would be a silent substitution (#651).
   */
  match_tier?: number;
  /**
   * The routing preset this row's chain carries (profiles.routing_strategy), or
   * null/absent to inherit the global strategy. Selected together with the chain
   * rows so routeRequest can rank by the chain's own preset without a second
   * query, and without widening routeRequest's signature.
   */
  profile_strategy?: string | null;
  /**
   * Optional routing tier (#2557). When present, the chain is outer-sorted by
   * tier rank and only then by the active strategy inside the tier.
   */
  tier_id?: number | null;
  tier_rank?: number | null;
}

export interface RouteResult {
  provider: BaseProvider;
  modelId: string;
  modelDbId: number;
  apiKey: string;
  keyId: number;
  /**
   * The operator-assigned api_keys.label for this key at route time (#869),
   * null when the key is unlabeled (the column defaults to ''). Deliberately
   * the human label, never the key id and never the credential: it is what the
   * failover ladder can show without leaking either.
   */
  keyLabel: string | null;
  platform: string;
  displayName: string;
  contextWindow: number | null;
  /**
   * The custom endpoint this route belongs to, '' for catalog platforms (#651).
   * Carried on the route so the failure path can attribute a retirement signal
   * to ONE relay instead of every relay serving the same model id.
   */
  endpointScope: string;
  /**
   * This key's own proxy URL, already decrypted, '' when it has none (#590).
   *
   * It rides the route rather than being looked up at dispatch time on
   * purpose: selectKeyForModel already reads the whole api_keys row and
   * already decrypts on it, so the override costs one extra AES-GCM open per
   * ROUTE — not a prepared SELECT plus a decrypt per ATTEMPT, on the hot path
   * of every request. Optional so test doubles and any future construction
   * path simply mean "no override".
   */
  proxyUrl?: string;
  /**
   * This model's own network route (#1947), undefined when it inherits. Read
   * from an in-memory map (services/model-egress.ts), so it costs no query.
   */
  egress?: ModelEgress;
  // Daily limits for this model, so a 429 handler can tell a genuine daily
  // exhaustion (escalate the cooldown) from a transient per-minute spike.
  rpdLimit: number | null;
  tpdLimit: number | null;
  /**
   * Frees the in-flight lease taken when this route was selected. Idempotent.
   *
   * Callers should invoke it once the attempt is finished, however it finished —
   * the shared fallback loop does so from a `finally` so no exit path can leak.
   *
   * Optional, and every call site uses `release?.()`, for a specific reason: the
   * invocation sits in a `finally`, and a TypeError thrown there would *replace*
   * the in-flight provider exception with a useless one, turning a diagnosable
   * 429 into a mystery 500. A route that arrives without it (a test double, a
   * future construction path) should quietly fall back to the lease ageing out
   * rather than destroy the error being propagated.
   */
  release?: () => void;
  /**
   * Present only when `maxConcurrencyPerKey` is set and this key was already at that cap
   * when the route was selected: call it to take this request's turn in the key's queue,
   * passing the time the request has left. Resolves true once a slot is the route's (the
   * dispatch may proceed) and false when the wait ran out, in which case the attempt must
   * not dispatch — treat it as a retryable failure and try the next candidate.
   *
   * Deferred rather than started at selection because routing is synchronous: a candidate
   * that loses the key walk must be able to disappear without a promise left hanging, and
   * the deadline that bounds the wait belongs to the fallback loop, not to the router.
   */
  waitForSlot?: KeySlotWait;
}

// ── Routing token estimate: cap the reserved OUTPUT, not the full max_tokens ──
// A client can request a huge max_tokens (e.g. 32000) it will never actually
// emit. Reserving that full amount against every model's context window and TPM
// budget falsely excludes the entire free pool (TPM 6k-30k) and returns a bogus
// "all models exhausted" 429 with ZERO upstream calls (#470). Providers meter
// ACTUAL tokens, so under-reserving only risks an upstream 429/413 the retry
// loop already handles, whereas over-reserving starves routing. For routing and
// the context-window / TPM filters we therefore reserve at most this many output
// tokens; the INPUT estimate is still counted in full so a genuinely large
// prompt still (correctly) skips a too-small model.
export const OUTPUT_RESERVE_CAP = 2000;

/**
 * Output tokens to reserve for routing/filter purposes: the requested max_tokens
 * clamped to OUTPUT_RESERVE_CAP (default 1000 when the client omitted it, matching
 * the historical fallback). Callers add this to their INPUT estimate before
 * calling routeRequest / routePinnedModel.
 */
export function routingReserveTokens(requestedMaxTokens: number | null | undefined): number {
  const requested = requestedMaxTokens != null && requestedMaxTokens > 0 ? requestedMaxTokens : 1000;
  return Math.min(requested, OUTPUT_RESERVE_CAP);
}

// Round-robin index per platform
const roundRobinIndex = new Map<string, number>();

// ── Dynamic priority: track 429s per model and demote accordingly ──
// Key: model_db_id → { count, lastHit, penalty }
const rateLimitPenalties = new Map<number, { count: number; lastHit: number; penalty: number }>();

// Penalty decays over time so models recover
const PENALTY_PER_429 = 3;        // each 429 adds this many priority positions
const PENALTY_PER_FAIL = 1;       // each non-limit upstream failure (5xx/timeout/empty stream)
const MAX_PENALTY = 10;            // cap so a model doesn't sink forever
const DECAY_INTERVAL_MS = 2 * 60 * 1000; // penalty decays every 2 minutes
const DECAY_AMOUNT = 1;            // remove this much penalty per decay interval

/**
 * Record an upstream failure for a model — increases its penalty so it sinks in
 * priority. Default weight is the LIGHT one for ordinary upstream failures
 * (5xx/timeout/empty stream, +1); callers that know they saw a hard limit
 * signal (a 429) pass the heavier weight — a quota limit is the stronger,
 * longer-lived health cue.
 */
export function recordModelFailure(modelDbId: number, weight = PENALTY_PER_FAIL) {
  const existing = rateLimitPenalties.get(modelDbId);
  const now = Date.now();
  if (existing) {
    const decaySteps = Math.floor((now - existing.lastHit) / DECAY_INTERVAL_MS);
    existing.penalty = Math.max(0, existing.penalty - decaySteps * DECAY_AMOUNT);
    existing.count++;
    existing.lastHit = now;
    existing.penalty = Math.min(existing.penalty + weight, MAX_PENALTY);
  } else {
    rateLimitPenalties.set(modelDbId, { count: 1, lastHit: now, penalty: weight });
  }
}

/**
 * Record a 429 for a model — heavier penalty (priority demotion) than ordinary
 * failures, since a rate-limit signal is the strongest short-term health cue.
 */
export function recordRateLimitHit(modelDbId: number) {
  recordModelFailure(modelDbId, PENALTY_PER_429);
}

/**
 * Record a success for a model — reduces its penalty so it rises back up.
 */
export function recordSuccess(modelDbId: number) {
  const existing = rateLimitPenalties.get(modelDbId);
  if (existing) {
    existing.penalty = Math.max(0, existing.penalty - 1);
    if (existing.penalty === 0) {
      rateLimitPenalties.delete(modelDbId);
    }
  }
}

/**
 * Get the current penalty for a model (with time-based decay).
 * Pure read — does not mutate the entry; decay is applied lazily only when
 * recording a new hit (recordRateLimitHit) so the clock isn't reset on every
 * routing call.
 */
function getPenalty(modelDbId: number): number {
  const entry = rateLimitPenalties.get(modelDbId);
  if (!entry) return 0;

  const elapsed = Date.now() - entry.lastHit;
  const decaySteps = Math.floor(elapsed / DECAY_INTERVAL_MS);
  const decayed = Math.max(0, entry.penalty - decaySteps * DECAY_AMOUNT);
  if (decayed === 0) {
    rateLimitPenalties.delete(modelDbId);
    return 0;
  }
  return decayed;
}

/**
 * Get current penalties for all models (for the API/dashboard).
 */
export function getAllPenalties(): Array<{ modelDbId: number; count: number; penalty: number }> {
  const result: Array<{ modelDbId: number; count: number; penalty: number }> = [];
  for (const [modelDbId, entry] of rateLimitPenalties) {
    const penalty = getPenalty(modelDbId);
    if (penalty > 0) {
      result.push({ modelDbId, count: entry.count, penalty });
    }
  }
  return result.sort((a, b) => b.penalty - a.penalty);
}

/**
 * Operator clear (#952): forget every model's penalty at once and report how
 * many models were carrying one. Pairs with clearAllCooldowns — a pool stuck
 * behind day-long benches also has its models sunk by penalties, and lifting
 * one without the other leaves the router still avoiding them.
 */
export function clearAllPenalties(): number {
  const count = getAllPenalties().length;
  rateLimitPenalties.clear();
  return count;
}

// ── Routing strategy (persisted) ────────────────────────────────────────────
const STRATEGY_KEY = 'routing_strategy';
const CUSTOM_WEIGHTS_KEY = 'routing_custom_weights';
const EXPLORE_KEY = 'routing_explore_enabled';
const PEAK_ADJUST_KEY = 'routing_peak_hours_adjust';
const PEAK_START_KEY = 'routing_peak_start_hour';
const PEAK_END_KEY = 'routing_peak_end_hour';
const PEAK_TZ_KEY = 'routing_peak_timezone';
const COMMUNITY_PRIOR_KEY = 'routing_community_prior';
const COMMUNITY_PRIOR_ENABLED_KEY = 'routing_community_prior_enabled';
// ── Routing settings snapshot ─────────────────────────────────────────────────
// orderChain runs on every failover attempt and used to issue ~10 uncached
// SELECTs on `settings` each time. Reads in this module now go through a short
// TTL snapshot (same 1s the chain cache uses); every setter below invalidates it,
// so a dashboard write is visible to the next read in this process. Writes made
// by other code paths or processes are picked up within the TTL. Bypassed under
// NODE_ENV=test for the same reason as the chain cache (suites write settings via
// raw SQL and route immediately), unless a test opts in.
const SETTINGS_CACHE_TTL_MS = 1_000;
let settingsCache: { db: unknown; at: number; map: Map<string, string | undefined> } | null = null;
let settingsCacheForced = false;

function settingsCacheActive(): boolean {
  return settingsCacheForced || process.env.NODE_ENV !== 'test';
}

function invalidateRouterSettingsCache(): void {
  settingsCache = null;
}

/** Test hook: turn the settings snapshot on under NODE_ENV=test. */
export function setRouterSettingsCacheForTests(on: boolean): void {
  settingsCacheForced = on;
  settingsCache = null;
}

function getSetting(key: string): string | undefined {
  if (!settingsCacheActive()) return dbGetSetting(key);
  const db = getDb();
  const now = Date.now();
  if (!settingsCache || settingsCache.db !== db || now < settingsCache.at || now - settingsCache.at >= SETTINGS_CACHE_TTL_MS) {
    settingsCache = { db, at: now, map: new Map() };
  }
  if (settingsCache.map.has(key)) return settingsCache.map.get(key);
  const value = dbGetSetting(key);
  settingsCache.map.set(key, value);
  return value;
}

function setSetting(key: string, value: string): void {
  dbSetSetting(key, value);
  invalidateRouterSettingsCache();
}

// Headroom guardrail thresholds (#899): the remaining-budget fraction at which
// demotion begins and the score floor at 0 remaining. Stored as decimals
// (0.2 = 20%). Absent/invalid values fall back to the scoring.ts constants so
// existing installs are untouched.
export const HEADROOM_RAMP_START_KEY = 'routing_headroom_ramp_start';
export const HEADROOM_FLOOR_KEY = 'routing_headroom_floor';

export function getHeadroomThresholds(): { rampStart: number | undefined; floor: number | undefined } {
  const read = (key: string): number | undefined => {
    const raw = getSetting(key);
    if (raw === undefined || raw.trim() === '') return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 && n <= 1 ? n : undefined;
  };
  return { rampStart: read(HEADROOM_RAMP_START_KEY), floor: read(HEADROOM_FLOOR_KEY) };
}

// null clears a threshold back to the default; undefined leaves it untouched.
export function setHeadroomThresholds(rampStart?: number | null, floor?: number | null): void {
  const db = getDb();
  const apply = (key: string, value: number | null | undefined): void => {
    if (value === undefined) return;
    if (value === null) {
      db.prepare('DELETE FROM settings WHERE key = ?').run(key); // back to default
      invalidateRouterSettingsCache();
      return;
    }
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new Error(`Invalid value ${value} for ${key} (must be 0..1)`);
    }
    setSetting(key, String(value));
  };
  apply(HEADROOM_RAMP_START_KEY, rampStart);
  apply(HEADROOM_FLOOR_KEY, floor);
}

// ── Minimum reliability floor (#filter) ─────────────────────────────────────
// Operators who keep hitting models/keys with a high error rate can set a floor
// (0..1 decimal, e.g. 0.8 = drop anything observed below 80% success). Only
// models with enough live samples are judged; under-observed ones stay in the
// exploration pool so cold-start models are never silently killed. Absent/invalid
// values disable the filter (existing installs untouched).
export const MIN_RELIABILITY_FLOOR_KEY = 'routing_min_reliability_floor';

export function getMinReliabilityFloor(): number | undefined {
  const raw = getSetting(MIN_RELIABILITY_FLOOR_KEY);
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : undefined;
}

// null clears the floor back to the default (disabled); undefined leaves it untouched.
export function setMinReliabilityFloor(floor?: number | null): void {
  if (floor === undefined) return;
  if (floor === null) {
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(MIN_RELIABILITY_FLOOR_KEY);
    invalidateRouterSettingsCache();
    return;
  }
  if (!Number.isFinite(floor) || floor < 0 || floor > 1) {
    throw new Error(`Invalid value ${floor} for ${MIN_RELIABILITY_FLOOR_KEY} (must be 0..1)`);
  }
  setSetting(MIN_RELIABILITY_FLOOR_KEY, String(floor));
}

// ── Provider-moment failure attribution (opt-in, #1347) ────────────────────
// When on, a failed attempt whose cause is a provider moment (429 / 5xx /
// timeout / transport) is tagged `failure_attribution = 'provider_moment'`
// instead of being scored as model evidence: it still steers the key (the
// cooldown ladder is untouched), but it drops out of the reliability stats
// and the model-level failure penalties. Off by default, so existing
// installs keep the exact current scoring. The env var wins over the
// dashboard setting so a self-host can pin the behaviour without the UI.
export const PROVIDER_MOMENT_ATTRIBUTION_KEY = 'routing_provider_moment_attribution';

export function isProviderMomentAttributionEnabled(): boolean {
  const env = process.env.ROUTER_PROVIDER_MOMENT_ATTRIBUTION;
  if (env !== undefined && env.trim() !== '') {
    const v = env.trim().toLowerCase();
    if (v === '1' || v === 'true' || v === 'on') return true;
    if (v === '0' || v === 'false' || v === 'off') return false;
  }
  return getSetting(PROVIDER_MOMENT_ATTRIBUTION_KEY) === '1';
}

export function setProviderMomentAttribution(enabled: boolean): void {
  if (enabled) {
    setSetting(PROVIDER_MOMENT_ATTRIBUTION_KEY, '1');
  } else {
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(PROVIDER_MOMENT_ATTRIBUTION_KEY);
    invalidateRouterSettingsCache();
  }
  // The stats cache bakes the attribution filter into its SQL, so a toggle
  // must not wait for the cache TTL to change routing.
  refreshStatsCache(getDb(), true);
}

// The failure_attribution value for one attempt error. Route call sites pass
// this straight through to logRequest.
//   'key_scoped'      — the key or its account failed (an empty wallet, a
//                       suspended plan, an invalid key; isKeyScopedFailure).
//                       Always tagged, whatever the switch below says: the
//                       fallback loop already keeps these out of the model's
//                       failure window unconditionally (#2271), and the stats
//                       cache keeps them out of the MODEL's reliability while
//                       still counting them against the key.
//   'request_size'    — the request was too big for the model
//                       (context_too_large, a byte cap; #2520). The model
//                       never read the prompt, so the stats cache keeps
//                       these out of the model's AND the key's reliability.
//                       The context gate already routes later requests of
//                       that size elsewhere.
//   'provider_moment' — only with the #1347 switch on.
//   null              — everything else.
export function failureAttributionFor(err: any): string | null {
  if (isKeyScopedFailure(err)) return 'key_scoped';
  if (isContextTooLargeError(err)) return 'request_size';
  if (!isProviderMomentAttributionEnabled()) return null;
  return isProviderMomentFailure(err) ? 'provider_moment' : null;
}

// ── Task-type weight share (persisted) ─────────────────────────────────────
// #1127 follow-up: the bandit bias applied for a declared/derived task type
// moves `share` of one axis onto the other (code: speed → intelligence; chat:
// the reverse). The default matches the scoring.ts constant; operators can
// tune it 0..1 (0 = bias disabled) without a code change. Absent/invalid
// values fall back to the constant so existing installs are untouched.
export const TASK_WEIGHT_SHARE_KEY = 'routing_task_weight_share';

export function getTaskWeightShare(): number {
  const raw = getSetting(TASK_WEIGHT_SHARE_KEY);
  if (raw === undefined || raw.trim() === '') return TASK_WEIGHT_SHARE;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : TASK_WEIGHT_SHARE;
}

// null clears back to the default; a value outside 0..1 throws.
export function setTaskWeightShare(value: number | null): void {
  if (value === null) {
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(TASK_WEIGHT_SHARE_KEY);
    invalidateRouterSettingsCache();
    return;
  }
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`Invalid value ${value} for ${TASK_WEIGHT_SHARE_KEY} (must be 0..1)`);
  }
  setSetting(TASK_WEIGHT_SHARE_KEY, String(value));
}

/** Chance per request that an unmeasured model gets tried first when the
 *  exploration toggle is on. The bandit's Thompson sampling already explores
 *  automatically; this guarantees a floor so models with no reliability/speed
 *  data still get sampled instead of being starved by prior-heavy rivals. */
export const EXPLORE_CHANCE = 0.1;
/** A model counts as "has data" once its decay-weighted success+failure
 *  pseudo-count reaches this many samples. */
export const EXPLORE_MIN_SAMPLES = 5;
const VALID_STRATEGIES: RoutingStrategy[] = ['priority', 'balanced', 'smartest', 'fastest', 'reliable', 'custom', 'decision'];

export function getRoutingStrategy(): RoutingStrategy {
  const raw = getSetting(STRATEGY_KEY);
  return (raw && VALID_STRATEGIES.includes(raw as RoutingStrategy))
    ? (raw as RoutingStrategy)
    : DEFAULT_STRATEGY;
}

export function setRoutingStrategy(strategy: RoutingStrategy): void {
  if (!VALID_STRATEGIES.includes(strategy)) {
    throw new Error(`Unknown routing strategy: ${strategy}`);
  }
  setSetting(STRATEGY_KEY, strategy);
}

// ── Exploration toggle (persisted) ─────────────────────────────────────────
// Off by default: existing routing behavior unchanged. When on, routeRequest
// gives unmeasured models a guaranteed chance to be tried (EXPLORE_CHANCE) so
// they acquire reliability/speed samples instead of losing every bandit draw.
export function getExploreEnabled(): boolean {
  return getSetting(EXPLORE_KEY) === '1';
}

export function setExploreEnabled(enabled: boolean): void {
  setSetting(EXPLORE_KEY, enabled ? '1' : '0');
}

// ── Peak-hours adjustment (persisted, off by default) ──────────────────────
// Opt-in time-of-day reweighting (#760). Everything about it is operator-set:
// whether it runs at all, the window, and the timezone the window is read in.
// With the flag off, weightsFor returns the presets byte-for-byte, so an
// install that never touches this setting routes exactly as it did before.
export function getPeakHoursConfig(): PeakHoursConfig {
  const startRaw = Number.parseInt(getSetting(PEAK_START_KEY) ?? '', 10);
  const endRaw = Number.parseInt(getSetting(PEAK_END_KEY) ?? '', 10);
  const tzRaw = getSetting(PEAK_TZ_KEY);
  return {
    enabled: getSetting(PEAK_ADJUST_KEY) === '1',
    startHour: isValidPeakHour(startRaw) ? startRaw : DEFAULT_PEAK_HOURS.startHour,
    endHour: isValidPeakHour(endRaw) ? endRaw : DEFAULT_PEAK_HOURS.endHour,
    timezone: isValidTimezone(tzRaw) ? tzRaw : DEFAULT_PEAK_HOURS.timezone,
  };
}

/** Persist any subset of the peak-hours settings. Throws on an out-of-range
 *  hour or an unknown IANA timezone so a bad PUT is rejected at the API rather
 *  than silently stored and then ignored on read. */
export function setPeakHoursConfig(patch: Partial<PeakHoursConfig>): void {
  if (patch.startHour !== undefined && !isValidPeakHour(patch.startHour)) {
    throw new Error('peakStartHour must be an integer between 0 and 23');
  }
  if (patch.endHour !== undefined && !isValidPeakHour(patch.endHour)) {
    throw new Error('peakEndHour must be an integer between 0 and 23');
  }
  if (patch.timezone !== undefined && !isValidTimezone(patch.timezone)) {
    throw new Error('peakTimezone must be a valid IANA timezone name');
  }
  if (patch.enabled !== undefined) setSetting(PEAK_ADJUST_KEY, patch.enabled ? '1' : '0');
  if (patch.startHour !== undefined) setSetting(PEAK_START_KEY, String(patch.startHour));
  if (patch.endHour !== undefined) setSetting(PEAK_END_KEY, String(patch.endHour));
  if (patch.timezone !== undefined) setSetting(PEAK_TZ_KEY, patch.timezone);
}

// ── Key selection strategy (persisted) ─────────────────────────────────────
// Which of a platform's several keys to reach for, once a model has been
// picked. Independent of the routing strategy on purpose (#919): the strategy
// enum drives the MODEL bandit, so putting a key policy in it would make
// choosing a key policy also throw away the model ranking.
//   'auto'            — unchanged: per-key bandit score when there is data,
//                       round-robin otherwise.
//   'least-remaining' — additionally rank by observed remaining quota, roomiest
//                       key first, so the key closest to its cap is held back
//                       instead of being the next one to 429.
const KEY_SELECTION_KEY = 'key_selection_strategy';
const VALID_KEY_SELECTIONS: KeySelectionStrategy[] = ['auto', 'least-remaining', 'round-robin'];
export const DEFAULT_KEY_SELECTION: KeySelectionStrategy = 'auto';

export function getKeySelectionStrategy(): KeySelectionStrategy {
  const raw = getSetting(KEY_SELECTION_KEY);
  return (raw && VALID_KEY_SELECTIONS.includes(raw as KeySelectionStrategy))
    ? (raw as KeySelectionStrategy)
    : DEFAULT_KEY_SELECTION;
}

export function setKeySelectionStrategy(strategy: KeySelectionStrategy): void {
  if (!VALID_KEY_SELECTIONS.includes(strategy)) {
    throw new Error(`Unknown key selection strategy: ${strategy}`);
  }
  setSetting(KEY_SELECTION_KEY, strategy);
}

// ── Custom weights (persisted) ──────────────────────────────────────────────
// User-tuned weight vector for the 'custom' strategy. Stored normalized (sums
// to 1) so the dashboard percentages read cleanly; combineScore would tolerate
// any non-negative vector regardless. Falls back to the balanced preset until
// the user has saved their own.
export function getCustomWeights(): RoutingWeights {
  const raw = getSetting(CUSTOM_WEIGHTS_KEY);
  if (raw) {
    try {
      const w = JSON.parse(raw) as RoutingWeights;
      if (
        [w.reliability, w.speed, w.intelligence].every(v => Number.isFinite(v) && v >= 0) &&
        w.reliability + w.speed + w.intelligence > 0
      ) {
        return { reliability: w.reliability, speed: w.speed, intelligence: w.intelligence };
      }
    } catch { /* corrupt setting → fall through to default */ }
  }
  return { ...BANDIT_PRESETS.balanced };
}

export function setCustomWeights(weights: RoutingWeights): void {
  const { reliability, speed, intelligence } = weights;
  if (![reliability, speed, intelligence].every(v => Number.isFinite(v) && v >= 0)) {
    throw new Error('Custom weights must be non-negative numbers');
  }
  const sum = reliability + speed + intelligence;
  if (sum <= 0) {
    throw new Error('Custom weights must not all be zero');
  }
  setSetting(CUSTOM_WEIGHTS_KEY, JSON.stringify({
    reliability: reliability / sum,
    speed: speed / sum,
    intelligence: intelligence / sum,
  }));
}

// ── Community reliability prior (persisted) ────────────────────────────────
// Aggregated, de-poisoned counts from other self-hosted instances, folded into
// the Beta posterior as a starting balance so a brand-new model isn't blind
// (#685 follow-up). Keyed "platform:model_id" (endpoint-scoped keys use the
// same modelStatsKey form). Local samples dilute it automatically.
//
// Opt-in: priors only reach the posterior when routing_community_prior_enabled
// is on (default off). Server-side only for now — there is deliberately no
// ingestion path yet, so the flag pins the opt-in semantics before one lands.
type CommunityPriorMap = Record<string, { successes: number; failures: number }>;

/** Ceiling on a single prior's effective sample size. Local counts are
 *  decay-weighted (2-day half-life — a busy install still only carries on the
 *  order of a hundred effective samples), so an unbounded, undecayed community
 *  count would drown local evidence forever and collapse the Thompson-sampling
 *  variance to zero. Capping at ~50 pseudo-observations keeps a prior worth
 *  roughly half the local evidence at most: enough to seed a brand-new model,
 *  cheap for real local traffic to override. */
export const COMMUNITY_PRIOR_MAX_SAMPLES = 50;

/** Validate a raw prior map and cap each entry's effective sample size.
 *  Shared by the read path and the write path so a value is bounded no matter
 *  how it entered (fresh set, legacy stored blob, hand-edited settings row).
 *  Invalid entries (negative, all-zero, no ':') are dropped; oversized ones
 *  are rescaled preserving the success/failure ratio (980/20 → 49/1). */
function sanitizeCommunityPriors(priors: unknown): CommunityPriorMap {
  const clean: CommunityPriorMap = {};
  if (!priors || typeof priors !== 'object') return clean;
  for (const [key, v] of Object.entries(priors as Record<string, { successes: number; failures: number }>)) {
    if (
      key.includes(':') &&
      v && typeof v === 'object' &&
      Number.isFinite(v.successes) && v.successes >= 0 &&
      Number.isFinite(v.failures) && v.failures >= 0 &&
      v.successes + v.failures > 0
    ) {
      const total = v.successes + v.failures;
      const scale = total > COMMUNITY_PRIOR_MAX_SAMPLES ? COMMUNITY_PRIOR_MAX_SAMPLES / total : 1;
      const entry = { successes: Math.round(v.successes * scale), failures: Math.round(v.failures * scale) };
      if (entry.successes + entry.failures > 0) clean[key] = entry;
    }
  }
  return clean;
}

// Parsed-prior cache, same 60s shape as the stats cache: routing reads the map
// once per chain entry (and once per key in orderKeysByScore), so hitting
// sqlite + JSON.parse on every lookup is pure waste. Invalidated by the two
// setters and by refreshStatsCache, so tests and future ingestion see writes
// immediately.
let communityPriorCache: { map: CommunityPriorMap; enabled: boolean } | null = null;
let communityPriorCacheTime = 0;

function communityPriorState(): { map: CommunityPriorMap; enabled: boolean } {
  const now = Date.now();
  if (communityPriorCache && now - communityPriorCacheTime < CACHE_TTL_MS) return communityPriorCache;
  let map: CommunityPriorMap = {};
  const raw = getSetting(COMMUNITY_PRIOR_KEY);
  if (raw) {
    try {
      map = sanitizeCommunityPriors(JSON.parse(raw));
    } catch { /* corrupt setting → no priors */ }
  }
  communityPriorCache = { map, enabled: getSetting(COMMUNITY_PRIOR_ENABLED_KEY) === '1' };
  communityPriorCacheTime = now;
  return communityPriorCache;
}

function invalidateCommunityPriorCache(): void {
  communityPriorCache = null;
}

/** Whether stored community priors are folded into the posterior. Default off. */
export function getCommunityPriorEnabled(): boolean {
  return communityPriorState().enabled;
}

export function setCommunityPriorEnabled(enabled: boolean): void {
  setSetting(COMMUNITY_PRIOR_ENABLED_KEY, enabled ? '1' : '0');
  invalidateCommunityPriorCache();
}

/** Community prior for one model, or undefined when none is stored.
 *  Raw read — ignores the enabled flag; routing goes through
 *  activeCommunityPrior, which honors it. */
export function getCommunityPrior(platform: string, modelId: string, endpointScope?: string):
  { successes: number; failures: number } | undefined {
  return communityPriorState().map[modelStatsKey(platform, modelId, endpointScope)];
}

/** Gated read for routing: undefined unless the opt-in flag is on. */
function activeCommunityPrior(platform: string, modelId: string, endpointScope?: string):
  { successes: number; failures: number } | undefined {
  const state = communityPriorState();
  return state.enabled ? state.map[modelStatsKey(platform, modelId, endpointScope)] : undefined;
}

/** Replace the whole community-prior map (e.g. after an aggregation fetch).
 *  Invalid entries are dropped and oversized ones capped, never stored raw. */
export function setCommunityPriors(priors: CommunityPriorMap): number {
  const clean = sanitizeCommunityPriors(priors);
  setSetting(COMMUNITY_PRIOR_KEY, JSON.stringify(clean));
  invalidateCommunityPriorCache();
  return Object.keys(clean).length;
}

/** Active weights plus whether the peak-hours adjustment (#760) changed them.
 *  With the setting off (the default) `weights` is the preset itself and
 *  `adjusted` is false, so nothing about routing moves with the clock.
 *  priority/custom are the operator's explicit choice and are never rewritten. */
function weightsWithPeak(strategy: RoutingStrategy): { weights: RoutingWeights | null; adjusted: boolean } {
  if (strategy === 'priority') return { weights: null, adjusted: false };
  if (strategy === 'custom') return { weights: getCustomWeights(), adjusted: false };
  // 'decision' outside a picked request (display, fusion, background) scores
  // as Balanced, the same preset an unsure or unavailable decision falls to.
  if (strategy === 'decision') return weightsWithPeak('balanced');
  return peakAdjustedWeights(BANDIT_PRESETS[strategy], strategy, getPeakHoursConfig());
}

/** The strategy THIS request routes with. Under 'decision' (#1354) that is the
 *  preset the decision model picked for the request, else Balanced; every
 *  other strategy is used as set. */
export function effectiveRoutingStrategy(): RoutingStrategy {
  const strategy = getRoutingStrategy();
  if (strategy !== 'decision') return strategy;
  return getClientContext().routingStrategy ?? 'balanced';
}

function weightsFor(strategy: RoutingStrategy): RoutingWeights | null {
  return weightsWithPeak(strategy).weights;
}

/** The weight vector routing will use right now for the active strategy, and
 *  whether the peak-hours adjustment moved it. Cheap (settings reads only) —
 *  for the PUT /routing echo, which must not pay for a full score sweep. */
export function getActiveRoutingWeights(): { weights: RoutingWeights | null; adjusted: boolean } {
  return weightsWithPeak(getRoutingStrategy());
}

// ── Analytics stats cache (decay-weighted) ──────────────────────────────────
// Instead of the fork's flat 7-day window (where a model that degrades today
// keeps a stale week-long average), each request is weighted by an exponential
// decay so recent behavior dominates while older data still stabilizes the
// estimate. We aggregate by (model, integer day age) in SQL — at most ~7 rows
// per model — then apply the per-bucket decay weight in JS.
const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const HALF_LIFE_DAYS = 2; // a 2-day-old request counts half as much as a fresh one
const CACHE_TTL_MS = 60 * 1000;

interface ModelStats {
  successes: number;   // decay-weighted pseudo-count
  failures: number;    // decay-weighted pseudo-count
  // Output tokens from successes over the time spent on successes AND timeouts
  // (#619 — see the accumulator below); 0 = no data.
  tokPerSec: number;
  avgTtfbMs: number | null; // null = no first-byte timing yet
  monthlyUsedTokens: number; // calendar-month usage, for the headroom guardrail
  // Decay-weighted requests that actually SAY something about speed: successes
  // plus timeouts. A model can have hundreds of 401s and still no speed signal,
  // so this — not successes + failures — is what gates the observed speed_rank
  // writeback.
  speedSamples: number;
}

// Per-key slice of the same window (#580): reliability/speed observed through
// ONE credential of a model. With unified groups, a model's traffic can span
// several keys whose real quality diverges (expired, quota-drained, region-
// blocked keys fail while siblings are fine) — the rolled-up model bucket
// can't see that, so key selection needs its own buckets.
interface KeyStats {
  successes: number;   // decay-weighted pseudo-count
  failures: number;    // decay-weighted pseudo-count
  tokPerSec: number;   // from successful requests only (0 = no data)
  avgTtfbMs: number | null;
}

// Keyed by modelStatsKey(): "platform:model_id" for catalog models, and
// "custom:model_id@base_url" for a relay model that carries an endpoint scope
// (#651). A single-endpoint install produces the same keys it always did.
let statsCache: Map<string, ModelStats> | null = null;
let keyStatsCache: Map<string, KeyStats> | null = null; // "platform:model_id:key_id"
let statsCacheTime = 0;

function decayWeight(ageDays: number): number {
  return Math.pow(0.5, Math.max(0, ageDays) / HALF_LIFE_DAYS);
}

// SQL predicate for "this row is a timed-out request" (#619). A timeout is an
// error row whose text carries one of the shared timeout markers
// (lib/error-classify.ts), which is also what the failover attempt trail
// classifies on. 'canceled' rows (#752 — client hung up) never reach this
// predicate: the stats query below filters them out entirely, because a
// vanished client says nothing about the model's reliability or speed. The
// markers are hard-coded lowercase identifiers from our own source, never
// user input, so interpolating them into the LIKE list is safe.
const IS_TIMEOUT_SQL = `(status != 'success' AND (${
  TIMEOUT_ERROR_MARKERS.map(m => `LOWER(COALESCE(error, '')) LIKE '%${m}%'`).join(' OR ')
}))`;

/** api_keys.id → endpoint scope, for every custom credential on record (#651). */
function customEndpointScopes(db: Db): Map<number, string> {
  const rows = db.prepare("SELECT id, base_url FROM api_keys WHERE platform = 'custom'")
    .all() as { id: number; base_url: string | null }[];
  return new Map(rows.map(r => [r.id, endpointScopeForBaseUrl(r.base_url)]));
}

export function refreshStatsCache(db: Db, force = false): void {
  if (!force && statsCache && Date.now() - statsCacheTime < CACHE_TTL_MS) return;

  // Re-read the community priors alongside the stats they season, so a forced
  // refresh (tests, admin actions) never routes on a stale prior snapshot.
  invalidateCommunityPriorCache();

  const since = new Date(Date.now() - WINDOW_MS).toISOString();
  // Grouped by (model, key, day age): still a handful of rows per model — key
  // count × ≤7 day buckets — so the finer grain keeps the same one-query,
  // 60s-cached shape. Aggregated two ways below: rolled up per model (ordering)
  // and per key (in-model key selection, #580).
  // #1347 (PR 1): with provider-moment attribution on, tagged rows are the
  // provider's bad minute, not the model — keep them out of every aggregate
  // here (reliability denominator, timeouts, speed) exactly like 'canceled'
  // rows are kept out today.
  const pmExcluded = isProviderMomentAttributionEnabled()
    ? " AND (failure_attribution IS NULL OR failure_attribution <> 'provider_moment')"
    : '';
  // #2271 follow-up: 'key_scoped' failures (an empty wallet, a suspended plan,
  // an invalid key) are evidence about the KEY: counted apart so the per-key
  // aggregate keeps them and the per-model one drops them. Rows logged before
  // the tag existed are NULL and keep counting against the model until they
  // age out of the 7-day window. No backfill: it would fix at most a week of
  // rows, and the stored text is a sanitized message without the structured
  // status the classifier trusts first.
  const buckets = db.prepare(`
    SELECT platform, model_id, key_id,
      CAST((julianday('now') - julianday(created_at)) AS INTEGER) AS age_days,
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS successes,
      SUM(CASE WHEN status <> 'success' AND failure_attribution = 'key_scoped' THEN 1 ELSE 0 END) AS key_scoped,
      SUM(CASE WHEN status <> 'success' AND failure_attribution = 'request_size' THEN 1 ELSE 0 END) AS request_size,
      SUM(CASE WHEN status = 'success' THEN output_tokens ELSE 0 END) AS succ_out,
      SUM(CASE WHEN status = 'success' THEN latency_ms ELSE 0 END) AS succ_lat,
      SUM(CASE WHEN status = 'success' AND ttfb_ms IS NOT NULL THEN ttfb_ms ELSE 0 END) AS succ_ttfb_sum,
      SUM(CASE WHEN status = 'success' AND ttfb_ms IS NOT NULL THEN 1 ELSE 0 END) AS succ_ttfb_cnt,
      SUM(CASE WHEN ${IS_TIMEOUT_SQL} THEN 1 ELSE 0 END) AS timeouts,
      SUM(CASE WHEN ${IS_TIMEOUT_SQL} THEN MIN(MAX(latency_ms, 0), ${TIMEOUT_LATENCY_CAP_MS}) ELSE 0 END) AS timeout_lat
    FROM requests
    WHERE created_at >= ? AND status <> 'canceled'${pmExcluded}
    GROUP BY platform, model_id, key_id, age_days
  `).all(since) as Array<{
    platform: string; model_id: string; key_id: number | null; age_days: number; total: number; successes: number;
    key_scoped: number; request_size: number; succ_out: number; succ_lat: number; succ_ttfb_sum: number; succ_ttfb_cnt: number;
    timeouts: number; timeout_lat: number;
  }>;

  // Accumulate decay-weighted sums per model AND per key.
  //
  // Timeouts (#619) land in the SAME latency/TTFB accumulators as successes,
  // because that is what they are: time spent, nothing produced. Each one adds
  // its capped wall-clock latency to the throughput denominator with zero
  // output tokens, and that same figure as a first-byte sample — which is past
  // TTFB_WORST_MS, so it scores no latency credit. Net effect: a model that
  // times out constantly can no longer keep a stellar speed number just because
  // its handful of successes were quick.
  interface Acc { wSucc: number; wFail: number; wOut: number; wLat: number; wTtfbSum: number; wTtfbCnt: number; wTimeouts: number }
  const emptyAcc = (): Acc => ({ wSucc: 0, wFail: 0, wOut: 0, wLat: 0, wTtfbSum: 0, wTtfbCnt: 0, wTimeouts: 0 });
  // keyLevel: the per-key aggregate also counts key-scoped failures; the
  // per-model one does not (they say nothing about the model). Size
  // rejections (#2520) count in neither: they say nothing about the model or
  // the key, only that the request was too big.
  const addBucket = (a: Acc, w: number, b: (typeof buckets)[number], keyLevel: boolean): void => {
    a.wSucc += w * b.successes;
    a.wFail += w * (b.total - b.successes - b.request_size - (keyLevel ? 0 : b.key_scoped));
    a.wOut += w * b.succ_out;
    a.wLat += w * (b.succ_lat + b.timeout_lat);
    a.wTtfbSum += w * (b.succ_ttfb_sum + b.timeout_lat);
    a.wTtfbCnt += w * (b.succ_ttfb_cnt + b.timeouts);
    a.wTimeouts += w * b.timeouts;
  };
  // Which endpoint each custom credential belongs to, so a request logged
  // against relay A's key lands in relay A's bucket and nowhere else (#651).
  // `requests` has always recorded key_id, so pre-migration history splits
  // correctly too; rows whose key is gone (or that never had one) fall into the
  // un-scoped bucket, which only un-scoped rows read.
  const scopeByKeyId = customEndpointScopes(db);
  const scopeOf = (platform: string, keyId: number | null): string =>
    platform === 'custom' && keyId != null ? (scopeByKeyId.get(keyId) ?? '') : '';

  const acc = new Map<string, Acc>();
  const keyAcc = new Map<string, Acc>();
  for (const b of buckets) {
    const key = modelStatsKey(b.platform, b.model_id, scopeOf(b.platform, b.key_id));
    const w = decayWeight(b.age_days);
    let a = acc.get(key);
    if (!a) acc.set(key, a = emptyAcc());
    addBucket(a, w, b, false);
    if (b.key_id != null) {
      const kk = `${key}:${b.key_id}`;
      let ka = keyAcc.get(kk);
      if (!ka) keyAcc.set(kk, ka = emptyAcc());
      addBucket(ka, w, b, true);
    }
  }

  // Calendar-month token usage per model, for the headroom guardrail.
  const usageRows = db.prepare(`
    SELECT platform, model_id, key_id, COALESCE(SUM(input_tokens + output_tokens), 0) AS used
    FROM requests
    WHERE created_at >= datetime('now', 'start of month')
      AND request_type = 'chat'
    GROUP BY platform, model_id, key_id
  `).all() as Array<{ platform: string; model_id: string; key_id: number | null; used: number }>;
  const usageMap = new Map<string, number>();
  for (const r of usageRows) {
    const key = modelStatsKey(r.platform, r.model_id, scopeOf(r.platform, r.key_id));
    usageMap.set(key, (usageMap.get(key) ?? 0) + r.used);
  }

  const next = new Map<string, ModelStats>();
  for (const [key, a] of acc) {
    next.set(key, {
      successes: a.wSucc,
      failures: a.wFail,
      tokPerSec: a.wLat > 0 ? (a.wOut * 1000) / a.wLat : 0,
      avgTtfbMs: a.wTtfbCnt > 0 ? a.wTtfbSum / a.wTtfbCnt : null,
      monthlyUsedTokens: usageMap.get(key) ?? 0,
      speedSamples: a.wSucc + a.wTimeouts,
    });
  }
  // Models with month usage but no recent window data still need a headroom number.
  for (const [key, used] of usageMap) {
    if (!next.has(key)) {
      next.set(key, { successes: 0, failures: 0, tokPerSec: 0, avgTtfbMs: null, monthlyUsedTokens: used, speedSamples: 0 });
    }
  }

  const nextKeys = new Map<string, KeyStats>();
  for (const [kk, a] of keyAcc) {
    nextKeys.set(kk, {
      successes: a.wSucc,
      failures: a.wFail,
      tokPerSec: a.wLat > 0 ? (a.wOut * 1000) / a.wLat : 0,
      avgTtfbMs: a.wTtfbCnt > 0 ? a.wTtfbSum / a.wTtfbCnt : null,
    });
  }

  statsCache = next;
  keyStatsCache = nextKeys;
  statsCacheTime = Date.now();

  // Natural tail of a recompute: fold what we just measured back into
  // models.speed_rank (#619). Never allowed to break routing — the caches above
  // are already published, and a failed write just means the column keeps its
  // previous value until the next pass.
  if (Date.now() - speedRankWriteTime >= SPEED_RANK_WRITE_INTERVAL_MS) {
    speedRankWriteTime = Date.now();
    try {
      writeObservedSpeedRanks(db);
    } catch (e) {
      console.error('Failed to write observed speed ranks:', e);
    }
  }
}

// ── Observed speed_rank writeback (#619) ────────────────────────────────────
// models.speed_rank is the catalog's hand-assigned speed ordering and drives
// the dashboard's sort-by-speed preset. It was only ever WRITTEN by the seed
// migrations, catalog sync, and an explicit user override — never by anything
// that had actually watched the model run, so a relay model that hangs on half
// its calls kept whatever rank the catalog guessed for it forever.
//
// This folds the live speed axis back into the column, under three rules:
//   - a model needs SPEED_RANK_MIN_SAMPLES decay-weighted speed-bearing
//     requests (successes + timeouts) before we claim to know anything; below
//     that it keeps its catalog value;
//   - a user-set speed_rank override always wins — we skip those models
//     entirely rather than fight applyModelOverrides for the column;
//   - the UPDATE is guarded on the value actually changing, so a steady system
//     writes nothing at all.
//
// A catalog sync re-stamps speed_rank from the catalog; the next pass simply
// re-derives the observed value, which is why this is a periodic write rather
// than a one-shot migration.
export const SPEED_RANK_MIN_SAMPLES = 20;
const SPEED_RANK_WRITE_INTERVAL_MS = 10 * 60 * 1000;
let speedRankWriteTime = 0;

/** Test hook: forget when the last writeback ran so the next refresh does one. */
export function resetSpeedRankWriteback(): void {
  speedRankWriteTime = 0;
}

/**
 * Write an observed speed rank for every model with enough recent samples and
 * no user-set speed_rank override. Returns how many rows actually changed.
 * Reads the stats cache as-is — callers refresh it first (refreshStatsCache
 * calls this from its own tail).
 */
export function writeObservedSpeedRanks(db: Db): number {
  if (!statsCache || statsCache.size === 0) return 0;

  const pinned = modelsWithOverriddenField(db, 'speedRank');
  const rows = db.prepare('SELECT id, platform, model_id, speed_rank, endpoint_scope FROM models')
    .all() as { id: number; platform: string; model_id: string; speed_rank: number; endpoint_scope: string }[];

  const update = db.prepare('UPDATE models SET speed_rank = ? WHERE id = ?');
  let written = 0;
  const tx = db.transaction(() => {
    for (const row of rows) {
      // Overrides are keyed (platform, model_id) — they only exist for
      // catalog-managed rows, which are never endpoint-scoped — while the
      // measured stats are per endpoint, so each relay's copy gets its own
      // observed rank instead of one shared number (#651).
      if (pinned.has(`${row.platform}:${row.model_id}`)) continue;
      const stats = statsCache!.get(modelStatsKey(row.platform, row.model_id, row.endpoint_scope));
      if (!stats || stats.speedSamples < SPEED_RANK_MIN_SAMPLES) continue;
      const rank = observedSpeedRank(speedScore(stats.tokPerSec, stats.avgTtfbMs));
      if (rank === row.speed_rank) continue;
      update.run(rank, row.id);
      written++;
    }
  });
  tx();
  return written;
}

// Composite intelligence (tier-first, rank-as-tiebreaker) lives in scoring.ts
// so the seeding path can reason about the same tier ladder the router scores
// on — see intelligenceComposite there.

// Per-model axis values + the final score. `sampled` chooses Thompson sampling
// (for routing) vs. the expected value (for a stable dashboard display).
interface ScoredEntry {
  axes: { reliability: number; speed: number; intelligence: number };
  headroom: number;
  rateLimit: number;
  score: number;
}

// Enabled + healthy/unknown key count per platform, for pooled-budget scaling.
// This is the SAME filter both /api/fallback endpoints use (issue #456): the
// monthly budget is a PER-KEY free-tier allowance, so N usable keys pool N× the
// capacity. `monthlyUsedTokens` is already summed across all keys, so budget
// must scale to match or the headroom guardrail damps a multi-key model to the
// floor after just one account's worth of tokens.
function usableKeyCountsByPlatform(db: Db, fresh = false): Map<string, number> {
  // Per-request GROUP BY on api_keys; only changes on key writes. Real-time
  // correctness is backed by selectKeyForModel's live per-key checks — a stale
  // count can at worst walk one extra candidate, never route to a dead key.
  // ponytail: 5s TTL instead of write-point invalidation; per-write hooks if that ever matters.
  if (!fresh && cachesEnabled() && keyCountsCache && keyCountsCache.db === db && Date.now() - keyCountsCache.at < KEY_COUNTS_TTL_MS) {
    return keyCountsCache.map;
  }
  const rows = db.prepare(
    "SELECT platform, COUNT(*) AS count FROM api_keys WHERE enabled = 1 AND status IN ('healthy', 'unknown') GROUP BY platform"
  ).all() as { platform: string; count: number }[];
  const map = new Map(rows.map(r => [r.platform, r.count]));
  keyCountsCache = { db, at: Date.now(), map };
  return map;
}
const KEY_COUNTS_TTL_MS = 5_000;
let keyCountsCache: { db: Db; at: number; map: Map<string, number> } | null = null;

function scoreChainEntry(
  entry: ChainRow,
  weights: RoutingWeights,
  intelMin: number,
  intelMax: number,
  sampled: boolean,
  keyCounts: Map<string, number>,
  headroomCfg: HeadroomThresholds,
): ScoredEntry {
  const stats = statsCache?.get(modelStatsKey(entry.platform, entry.model_id, entry.endpoint_scope));
  const successes = stats?.successes ?? 0;
  const failures = stats?.failures ?? 0;

  const community = activeCommunityPrior(entry.platform, entry.model_id, entry.endpoint_scope);
  let reliability: number;
  if (sampled) {
    const { alpha, beta } = reliabilityPosterior(successes, failures, community);
    reliability = sampleBeta(alpha, beta);
  } else {
    reliability = expectedReliability(successes, failures, community);
  }

  const speed = speedScore(stats?.tokPerSec ?? 0, stats?.avgTtfbMs ?? null);
  const intelligence = intelligenceScore(
    intelligenceComposite(entry.size_label, entry.intelligence_rank), intelMin, intelMax,
  );

  // Scale the per-key monthly budget by the usable key count for this platform,
  // matching the pooled `monthlyUsedTokens` aggregate (#456). Math.max(1, …) so a
  // model whose platform currently has no usable key isn't handed a 0 budget.
  const budget = parseBudget(entry.monthly_token_budget) * Math.max(1, keyCounts.get(entry.platform) ?? 1);
  // Tunable headroom thresholds (#899): persisted overrides for when demotion
  // starts and its floor; absent settings keep the scoring.ts defaults. Read
  // ONCE per chain by the caller, not per entry — getSetting is an uncached
  // SELECT, so reading it here cost two extra SQLite round-trips per model per
  // request, the same reason `weights` and `keyCounts` are hoisted.
  const monthlyHeadroom = headroomFactor(stats?.monthlyUsedTokens ?? 0, budget, headroomCfg);

  // The same guardrail, driven by live rpm/rpd/tpm/tpd utilization instead of
  // the monthly budget (#899). Most free tiers publish a daily request or token
  // cap and no monthly figure at all, so without this a model sits at score #1
  // until the request that finally 429s it. Reads a snapshot memoised inside
  // ratelimit.ts, so this costs no query per model per request.
  const windowHeadroom = rateWindowHeadroomFactor(
    modelWindowUsedFraction(
      { platform: entry.platform, modelId: entry.model_id, keyId: entry.key_id },
      { rpm: entry.rpm_limit, rpd: entry.rpd_limit, tpm: entry.tpm_limit, tpd: entry.tpd_limit },
    ),
    headroomCfg,
  );

  // The WORSE of the two, not their product: both express the same "this model
  // is close to burning out" opinion on different meters, and multiplying them
  // would push a model that is low on both to floor², below the floor the
  // operator configured. Taking the binding constraint keeps the floor meaning
  // what it says — the same rule getKeyQuotaHeadroom applies across metrics.
  const headroom = Math.min(monthlyHeadroom, windowHeadroom);
  const rl = rateLimitFactor(getPenalty(entry.model_db_id));

  // Per-model env overrides (#738) scale the final score so a slow or
  // poor-quality model is demoted without being disabled outright — a manual
  // 'priority' chain can still select it.
  const score = applyModelWeightOverride(
    combineScore({ reliability, speed, intelligence, headroom, rateLimit: rl }, weights),
    entry.model_id,
  );
  return { axes: { reliability, speed, intelligence }, headroom, rateLimit: rl, score };
}

/**
 * Drop models whose observed success rate sits below the operator's reliability
 * floor. Under-observed models (fewer than EXPLORE_MIN_SAMPLES live samples)
 * are kept so cold-start models stay in the exploration pool. If the floor would
 * empty the whole chain, the filter is skipped entirely — better a possibly-flaky
 * model than no model at all. #filter.
 */
export function applyReliabilityFloor(chain: ChainRow[]): ChainRow[] {
  const floor = getMinReliabilityFloor();
  if (floor === undefined) return chain;

  const kept: ChainRow[] = [];
  const dropped: ChainRow[] = [];
  for (const e of chain) {
    const stats = statsCache?.get(modelStatsKey(e.platform, e.model_id, e.endpoint_scope));
    const total = (stats?.successes ?? 0) + (stats?.failures ?? 0);
    if (total < EXPLORE_MIN_SAMPLES) {
      kept.push(e); // not enough signal yet — keep exploring
      continue;
    }
    const rel = expectedReliability(
      stats!.successes, stats!.failures,
      activeCommunityPrior(e.platform, e.model_id, e.endpoint_scope),
    );
    if (rel < floor) dropped.push(e);
    else kept.push(e);
  }
  // Safety valve: never leave routing with an empty candidate set.
  return kept.length > 0 ? kept : chain;
}

/** Rank of a row's routing tier (#2557); untiered rows are the last tier. */
const tierRank = (e: ChainRow): number => e.tier_rank ?? Number.MAX_SAFE_INTEGER;

/** Move a row to the front of its own tier: the front of the chain when the
 *  chain has no tiers. */
function moveToTierFront(chain: ChainRow[], idx: number): void {
  const front = chain.findIndex(e => tierRank(e) >= tierRank(chain[idx]));
  chain.splice(front, 0, ...chain.splice(idx, 1));
}

/**
 * Order the enabled fallback chain for routing.
 *  - 'priority' strategy → legacy manual order + 429 penalty (unchanged).
 *  - bandit strategy      → convex score, manual priority as the deterministic
 *                           tiebreaker for (near-)equal scores.
 *
 * `sampled` controls the bandit branch: Thompson sampling (the default) for
 * live routing, where per-call randomness is the exploration the bandit needs;
 * the deterministic expected score (`sampled = false`) for callers that want a
 * STABLE ranking under the chosen strategy — the fusion panel, which should be a
 * faithful reflection of the user's picked strategy, not a re-sampled draw each
 * request. Priority mode is deterministic either way.
 */
function orderChain(chain: ChainRow[], strategy: RoutingStrategy, sampled = true, task?: 'code' | 'chat'): ChainRow[] {
  // Tier first, always: it is the one ordering input that score must not be able
  // to override (see ChainRow.match_tier). Zero for every chain built anywhere
  // else, so this is a no-op outside slug-fallback resolution.
  const matchTier = (e: ChainRow) => e.match_tier ?? 0;
  // Optional routing tiers (#2557) outer-sort the chain. Untiered rows (and
  // chains with no tiers at all) have no tier_rank and fall to the catch-all
  // tier at the end. Tiers always win over match_tier and score.
  let weights = weightsFor(strategy);
  if (!weights) {
    // Legacy priority mode: manual chain order + the 429/failure penalty,
    // ascending.
    //
    // The penalty is denominated in PRIORITY POSITIONS — PENALTY_PER_429 = 3
    // positions per rate limit, PENALTY_PER_FAIL = 1 per upstream failure,
    // capped at MAX_PENALTY = 10 — so adding it to the RAW priority only ever
    // reorders a chain whose neighbours sit within 10 of each other. Nothing
    // guarantees that, and several ordinary paths guarantee the opposite:
    //   - PUT /api/fallback validates `priority` as a bare z.number(), so any
    //     spacing the caller likes (10 / 20 / 30) is persisted verbatim;
    //   - the seed and sort-preset paths number the WHOLE catalog 1..N, while
    //     this chain is only the ENABLED subset (`JOIN models m ON
    //     m.enabled = 1`) — switching models off punches arbitrarily large
    //     holes in the surviving sequence;
    //   - resolveModelGroupCandidates hydrates scattered group members with
    //     whatever COALESCE(fc.priority, 0) they happen to carry.
    // On any of those the penalty was silently INERT: a model 429-ing every
    // single request stayed pinned at the head of the chain forever, and the
    // routing panel's "effective priority" claimed a demotion that never
    // happened.
    //
    // So rank first, then penalize. Sort by the manual priority, re-number the
    // survivors densely 1..N, and add the penalty to THAT rank. Dense ranking
    // is monotonic in priority, so an unpenalized chain comes out in exactly
    // the order the user arranged (tier still dominates as the outer sort key,
    // and the raw priority remains the tiebreaker); the difference is that one
    // penalty position now means what it says — one position.
    return chain
      .map((e, i) => ({ e, i }))
      .sort((a, b) => a.e.priority - b.e.priority || a.i - b.i)
      .map(({ e, i }, rank) => ({ e, i, eff: rank + 1 + getPenalty(e.model_db_id) }))
      .sort((a, b) => tierRank(a.e) - tierRank(b.e) || matchTier(a.e) - matchTier(b.e) || a.eff - b.eff || a.e.priority - b.e.priority || a.i - b.i)
      .map(x => x.e);
  }

  // Task-type bias (#1127): a client-declared/derived task type moves part of
  // one axis onto the other (code: speed → intelligence; chat: the reverse).
  // Applied AFTER the peak-hours adjustment, on the same weights the rest of
  // the chain scores with; opt-in, so absent a signal the preset stands.
  // `fastest`, `reliable` and `custom` are exempt (see TASK_EXEMPT_STRATEGIES),
  // and the share is operator-tunable via settings (0 disables the bias).
  if (task) {
    const adjusted = taskAdjustedWeights(weights, task, strategy, getTaskWeightShare());
    weights = adjusted.adjusted ? adjusted.weights : weights;
  }

  // Reliability floor: drop chronically-failing models before scoring (#filter).
  chain = applyReliabilityFloor(chain);

  const composites = chain.map(e => intelligenceComposite(e.size_label, e.intelligence_rank));
  const intelMin = composites.length ? Math.min(...composites) : 0;
  const intelMax = composites.length ? Math.max(...composites) : 0;
  const keyCounts = usableKeyCountsByPlatform(getDb());
  const headroomCfg = getHeadroomThresholds();

  return chain
    .map(e => ({ e, s: scoreChainEntry(e, weights, intelMin, intelMax, sampled, keyCounts, headroomCfg).score }))
    // Higher score first WITHIN a tier; manual priority breaks ties so the chain
    // still matters.
    .sort((a, b) => tierRank(a.e) - tierRank(b.e) || matchTier(a.e) - matchTier(b.e) || b.s - a.s || a.e.priority - b.e.priority)
    .map(x => x.e);
}

export interface ResolvedChain {
  chain: ChainRow[];
  strategyKey: string;
  /** Set for the global-sort aliases (`auto:smart`, `auto:fast`, …): the
   *  preset their axis maps to. routeRequest re-orders whatever chain it is
   *  handed under the GLOBAL strategy, which silently threw the alias's
   *  ordering away (#1628) — callers must pass this through so the request is
   *  scored under the axis the client asked for. Absent for plain `auto` and
   *  `auto:<chain-name>`, where the operator's global strategy is what governs. */
  strategyOverride?: PresetStrategy;
}

const GLOBAL_SORT_ALIASES: Record<string, string> = {
  smart: 'smart', smartest: 'smart', intelligence: 'smart',
  fast: 'fast', fastest: 'fast', speed: 'fast',
  cheap: 'cheap', cheapest: 'cheap', price: 'cheap', budget: 'cheap',
  reliable: 'reliable', reliability: 'reliable',
  balanced: 'balanced',
};

/** The routing preset each global-sort axis stands for. Shared by the chain
 *  sort in getChainByGlobalSort and by ResolvedChain.strategyOverride, so the
 *  order the alias resolves to and the order routeRequest re-sorts with can
 *  never drift apart. `auto:cheap` is budget-leaning but keeps the balanced
 *  blend — everything in this pool is already free (see the API docs). */
const GLOBAL_AXIS_STRATEGY: Record<string, PresetStrategy> = {
  smart: 'smartest',
  fast: 'fastest',
  cheap: 'balanced',
  reliable: 'reliable',
  balanced: 'balanced',
};

/**
 * The chain auto-routing walks.
 *
 * When a profile is active it IS the chain, empty or not (#1021). Falling
 * through to `fallback_config` on an empty one meant a chain the operator had
 * deliberately built by hand — or had not filled in yet — silently routed over
 * the entire catalog instead, while the same chain addressed by name
 * (`auto:<name>`) correctly refused. `fallback_config` is the chain only for an
 * install with no profile at all.
 */
// Chain cache: the active chain only changes on admin writes (models/profiles/
// fallback_config), not per request — but routeRequest used to re-run the JOIN
// on every request (synchronously, on the event loop). Cache by db+profileId
// with a 1s TTL safety net; a profile switch changes profileId so it takes
// effect immediately. Copy on return: callers like routeRequest splice/unshift.
// Bypassed under NODE_ENV=test: suites write chain tables via raw SQL and route
// immediately afterwards.
let chainCache: { db: Db; profileId: number | null; rows: ChainRow[]; at: number } | null = null;
const CHAIN_CACHE_TTL_MS = 1_000;

function cachesEnabled(): boolean {
  return process.env.NODE_ENV !== 'test';
}

function getActiveChain(db: Db): ChainRow[] {
  const profileId = getActiveProfileId(db);
  if (cachesEnabled() && chainCache && chainCache.db === db && chainCache.profileId === profileId
      && Date.now() - chainCache.at < CHAIN_CACHE_TTL_MS) {
    return chainCache.rows.slice();
  }
  let rows: ChainRow[];
  if (profileId != null) {
    rows = db.prepare(`
      SELECT pm.model_db_id, pm.priority, pm.enabled,
             p.routing_strategy AS profile_strategy,
             pm.tier_id, rt.rank AS tier_rank,
             m.platform, m.model_id, m.display_name, m.intelligence_rank,
             m.size_label, m.monthly_token_budget,
             m.rpm_limit, m.rpd_limit, m.tpm_limit, m.tpd_limit, m.supports_vision,
             m.supports_tools, m.context_window, m.key_id, m.endpoint_scope
      FROM profile_models pm
      JOIN models m ON m.id = pm.model_db_id AND m.enabled = 1
      JOIN profiles p ON p.id = pm.profile_id
      LEFT JOIN routing_tiers rt ON rt.id = pm.tier_id
      WHERE pm.profile_id = ?
      ORDER BY pm.priority ASC
    `).all(profileId) as ChainRow[];
  } else {
    rows = db.prepare(`
      SELECT fc.model_db_id, fc.priority, fc.enabled,
             NULL AS profile_strategy,
             m.platform, m.model_id, m.display_name, m.intelligence_rank,
             m.size_label, m.monthly_token_budget,
             m.rpm_limit, m.rpd_limit, m.tpm_limit, m.tpd_limit, m.supports_vision,
             m.supports_tools, m.context_window, m.key_id, m.endpoint_scope
      FROM fallback_config fc
      JOIN models m ON m.id = fc.model_db_id AND m.enabled = 1
      ORDER BY fc.priority ASC
    `).all() as ChainRow[];
  }
  chainCache = { db, profileId, rows, at: Date.now() };
  return rows.slice();
}

function getChainByProfileName(db: Db, name: string): ChainRow[] | null {
  const profile = db.prepare("SELECT id FROM profiles WHERE LOWER(name) = ?").get(name.toLowerCase()) as { id: number } | undefined;
  if (!profile) return null;

  return db.prepare(`
    SELECT pm.model_db_id, pm.priority, pm.enabled,
           p.routing_strategy AS profile_strategy,
           pm.tier_id, rt.rank AS tier_rank,
           m.platform, m.model_id, m.display_name, m.intelligence_rank,
           m.size_label, m.monthly_token_budget,
           m.rpm_limit, m.rpd_limit, m.tpm_limit, m.tpd_limit, m.supports_vision,
           m.supports_tools, m.context_window, m.key_id, m.endpoint_scope
    FROM profile_models pm
    JOIN models m ON m.id = pm.model_db_id AND m.enabled = 1
    JOIN profiles p ON p.id = pm.profile_id
    LEFT JOIN routing_tiers rt ON rt.id = pm.tier_id
    WHERE pm.profile_id = ?
    ORDER BY pm.priority ASC
  `).all(profile.id) as ChainRow[];
}

function getChainByGlobalSort(db: Db, globalAxis: string): ChainRow[] {
  // A global sort ignores the chain's ORDER, not its enable flags: a model the
  // operator switched off — in the catalog or just for auto routing — stays off
  // here too (#634). Models with no chain row yet (fresh catalog rows) default
  // to in, so the sort still spans the whole catalog.
  const profileId = getActiveProfileId(db);
  const chainEnabled = profileId != null
    ? 'COALESCE(pm.enabled, fc.enabled, 1) = 1'
    : 'COALESCE(fc.enabled, 1) = 1';
  const allEnabled = db.prepare(`
    SELECT m.id as model_db_id, 0 as priority, 1 as enabled,
           m.platform, m.model_id, m.display_name, m.intelligence_rank,
           m.size_label, m.monthly_token_budget,
           m.rpm_limit, m.rpd_limit, m.tpm_limit, m.tpd_limit, m.supports_vision,
           m.supports_tools, m.context_window, m.key_id, m.endpoint_scope
    FROM models m
    LEFT JOIN fallback_config fc ON fc.model_db_id = m.id
    ${profileId != null ? 'LEFT JOIN profile_models pm ON pm.profile_id = ? AND pm.model_db_id = m.id' : ''}
    WHERE m.enabled = 1 AND ${chainEnabled}
  `).all(...(profileId != null ? [profileId] : [])) as ChainRow[];

  const strat = GLOBAL_AXIS_STRATEGY[globalAxis] ?? 'balanced';
  
  return orderChain(allEnabled, strat);
}

/**
 * The active chain, or a client-facing refusal when it has nothing enabled.
 *
 * Mirrors what `auto:<name>` already does for a named chain: say the chain is
 * empty rather than routing the request over models the operator never put in
 * it. Only when a profile is active — a legacy install with none keeps the
 * ordinary "all models exhausted" exhaustion path.
 */
function activeChainOrThrow(db: Db): ChainRow[] {
  const chain = getActiveChain(db);
  if (chain.some(entry => entry.enabled)) return chain;

  const profileId = getActiveProfileId(db);
  if (profileId == null) return chain;

  const profile = db.prepare('SELECT name FROM profiles WHERE id = ?').get(profileId) as { name: string } | undefined;
  const err = new Error(
    `The active fallback chain${profile ? ` '${profile.name}'` : ''} has no enabled models. `
    + 'Enable models for it on the Models page, switch the active chain, or name another one with "auto:<chain>".',
  ) as any;
  err.status = 400;
  throw err;
}

export function resolveRoutingChain(modelString: string | undefined): ResolvedChain {
  const db = getDb();

  if (!modelString || modelString.toLowerCase() === 'auto') {
    return { chain: activeChainOrThrow(db), strategyKey: 'auto' };
  }

  const lower = modelString.toLowerCase();
  if (!lower.startsWith('auto:')) {
    return { chain: activeChainOrThrow(db), strategyKey: 'auto' };
  }

  const suffix = lower.slice('auto:'.length).trim();
  if (!suffix) {
    return { chain: activeChainOrThrow(db), strategyKey: 'auto' };
  }

  // A named profile wins over a sort alias so `auto:reliable` (and
  // `auto:fast`, `auto:smart`, …) can address a chain of that name — the
  // alias table used to short-circuit first and skip the chain's models,
  // priorities, and routing tiers (#2699). No matching profile: fall
  // through to GLOBAL_SORT_ALIASES as before.
  const chain = getChainByProfileName(db, suffix);
  if (chain) {
    const enabledModels = chain.filter(e => e.enabled);
    if (enabledModels.length === 0) {
      const err = new Error(`Profile '${suffix}' has no enabled models. Add models to this profile in the dashboard.`) as any;
      err.status = 400;
      throw err;
    }
    return { chain, strategyKey: `auto:${suffix}` };
  }

  const globalAxis = GLOBAL_SORT_ALIASES[suffix];
  if (globalAxis) {
    const sorted = getChainByGlobalSort(db, globalAxis);
    if (sorted.length === 0) {
      const err = new Error(`No enabled models available for global sort '${suffix}'`) as any;
      err.status = 400;
      throw err;
    }
    return {
      chain: sorted,
      strategyKey: `auto:${globalAxis}`,
      // The caller must score this chain under the alias's preset, not the
      // global one — see ResolvedChain.strategyOverride (#1628).
      strategyOverride: GLOBAL_AXIS_STRATEGY[globalAxis] ?? 'balanced',
    };
  }

  const err = new Error(`Profile '${suffix}' not found. Use 'auto' for the default profile, or call /v1/models for available options.`) as any;
  err.status = 400;
  throw err;
}

// Weights for the in-model key score (#580). Reliability dominates: the point
// of per-key stats is catching a credential that FAILS (expired, drained,
// region-blocked); speed differences between keys of the same platform+model
// are second-order (account-tier throttling) but still worth a nudge.
const KEY_SCORE_WEIGHTS = { reliability: 0.75, speed: 0.25 };

/**
 * Order a model's candidate keys by a Thompson-sampled per-key score, mirroring
 * orderChain's bandit: reliability is a fresh draw from each key's Beta
 * posterior (so exploration is automatic and proportional to uncertainty — a
 * key with no data samples from the uniform prior and still gets traffic),
 * speed is deterministic. Returns null when NO key has recorded data, telling
 * the caller to keep the legacy round-robin rotation (no signal → no ranking).
 */
function orderKeysByScore(entry: ChainRow, keys: KeyRow[]): KeyRow[] | null {
  if (keys.length < 2 || !keyStatsCache) return null;
  const prefix = `${modelStatsKey(entry.platform, entry.model_id, entry.endpoint_scope)}:`;
  if (!keys.some(k => keyStatsCache!.has(prefix + k.id))) return null;

  // The prior is per-model, not per-key: look it up once outside the loop.
  const community = activeCommunityPrior(entry.platform, entry.model_id, entry.endpoint_scope);
  return keys
    .map(k => {
      const stats = keyStatsCache!.get(prefix + k.id);
      const { alpha, beta } = reliabilityPosterior(stats?.successes ?? 0, stats?.failures ?? 0, community);
      const rel = sampleBeta(alpha, beta);
      const spd = speedScore(stats?.tokPerSec ?? 0, stats?.avgTtfbMs ?? null);
      return { k, s: KEY_SCORE_WEIGHTS.reliability * rel + KEY_SCORE_WEIGHTS.speed * spd };
    })
    .sort((a, b) => b.s - a.s || a.k.id - b.k.id)
    .map(x => x.k);
}

/** Headroom assumed for a key the quota tracker has never seen. Neutral on
 *  purpose: an unobserved budget is no reason to prefer a key (it could be
 *  drained) and no reason to avoid one (it could be untouched), so it sorts
 *  between an exhausted key and a fresh one and otherwise keeps its incoming
 *  round-robin position. */
const UNKNOWN_QUOTA_HEADROOM = 0.5;

/**
 * Whether remaining-quota weighting is meaningful for this chain entry: the
 * operator asked for it AND the platform meters its keys separately.
 *
 * An account-scoped pool ('<platform>::account') is ONE budget every key of the
 * account draws down, so "which key has more left" has no answer — every key
 * reports the same number, and reordering on it would only churn the rotation
 * for nothing (#919).
 */
function quotaWeightingApplies(entry: ChainRow): boolean {
  if (getKeySelectionStrategy() !== 'least-remaining') return false;
  return !inferQuotaPoolKey(entry.platform as Platform, entry.model_id).endsWith('::account');
}

/**
 * Re-order an already-ordered candidate list by observed remaining quota,
 * roomiest first (#919 — the issue asks for higher-remaining-first, so the key
 * nearest its cap is tried last, not first).
 *
 * Deliberately a SORT over the caller's list rather than a second walk: the
 * incoming order is the round-robin rotation (or the per-key bandit ranking),
 * and Array#sort is stable, so keys with equal headroom — including the common
 * case of no observations at all — keep exactly the order they would have had.
 * Every gate, the custom-endpoint filter and the skip tally stay in the one
 * walk that follows.
 */
function orderKeysByRemainingQuota(entry: ChainRow, ordered: KeyRow[]): KeyRow[] {
  const headroom = getKeyQuotaHeadroom(entry.platform as Platform);
  if (headroom.size === 0) return ordered;
  // Hoisted out of the comparator: sort calls it O(n log n) times, and the
  // lookup below must not re-derive anything per comparison.
  const room = new Map(ordered.map(k => [k.id, headroom.get(k.id) ?? UNKNOWN_QUOTA_HEADROOM]));
  return [...ordered].sort((a, b) => room.get(b.id)! - room.get(a.id)!);
}

/**
 * Pick a usable key for ONE model and build its RouteResult, or return null if
 * the model has no key that can serve the request right now (all cooled down,
 * over quota, undecryptable, or no provider). Factored out of routeRequest so
 * the fusion panel can HARD-PIN a model: walk that model's keys without ever
 * falling through to a different model (issue #326 — soft preference collapses
 * panel diversity under rate limits). Keys are tried in per-key bandit-score
 * order when any of them has recorded data (#580), else round-robin.
 * Request-level filters (vision/tools/context window) stay in the caller; this
 * only does key selection + accounting pre-checks.
 */
// Key decryption cache: AES-GCM decrypt of every candidate key used to run on
// each routing pass. Keyed by ciphertext — a rotated/updated key changes its
// encrypted_key, so stale entries can never be served and there is no hook to
// wire. ponytail: unbounded Map; a keys page refresh prunes nothing, but one
// entry is ~64 bytes and key counts are human-scale.
const decryptCache = new Map<number, { ct: string; plain: string }>();
function cachedDecrypt(keyId: number, ct: string, iv: string, authTag: string): string {
  const hit = decryptCache.get(keyId);
  if (hit && hit.ct === ct) return hit.plain;
  const plain = decrypt(ct, iv, authTag);
  decryptCache.set(keyId, { ct, plain });
  return plain;
}

/**
 * In a request's skipKeys: this request may not queue for a busy key (again).
 * Set once its wait has run out, and by callers that dispatch a route without
 * running its `waitForSlot`.
 */
export const NO_KEY_QUEUE = 'no-key-queue';

/**
 * What one pass over the models reads for every model, read once. The walk is
 * synchronous, so nothing else can change these rows while it runs, and the
 * next request reads them again: no staleness, and no four queries per model
 * (0.5 s of blocked event loop on a 7,000-model chain, #2600).
 */
interface WalkReads {
  floor?: number | null;
  platformKeys: Map<string, KeyRow[]>;
  endpointKeys: Map<number, Set<number>>;
}
let walkReads: WalkReads | null = null;

/** Run a synchronous pass over many models with one shared set of reads. */
export function withWalkReads<T>(pass: () => T): T {
  if (walkReads) return pass();
  walkReads = { platformKeys: new Map(), endpointKeys: new Map() };
  try {
    return pass();
  } finally {
    walkReads = null;
  }
}

function contextWindowFloor(): number | null {
  if (!walkReads) return minContextWindowFloor();
  if (walkReads.floor === undefined) walkReads.floor = minContextWindowFloor();
  return walkReads.floor;
}

function usableKeysForPlatform(db: Db, platform: string): KeyRow[] {
  let keys = walkReads?.platformKeys.get(platform);
  if (!keys) {
    keys = db.prepare(
      "SELECT * FROM api_keys WHERE platform = ? AND enabled = 1 AND status IN ('healthy', 'unknown') ORDER BY priority ASC, id ASC"
    ).all(platform) as KeyRow[];
    walkReads?.platformKeys.set(platform, keys);
  }
  return keys;
}

function endpointKeyIdsFor(db: Db, keyId: number): Set<number> {
  let ids = walkReads?.endpointKeys.get(keyId);
  if (!ids) {
    ids = customEndpointKeyIds(db, keyId);
    walkReads?.endpointKeys.set(keyId, ids);
  }
  return ids;
}

/** `atCap` collects this model when a key is free in every way except its
 *  concurrency cap; `queue` takes such a key anyway, with a wait attached. */
function selectKeyForModel(
  entry: ChainRow, estimatedTokens: number, skipKeys?: Set<string>, diag?: string[],
  { atCap, queue = false, pausedRoutes }: { atCap?: Set<ChainRow>; queue?: boolean; pausedRoutes?: PausedRoute[] } = {},
): RouteResult | null {
  const db = getDb();
  const label = `${entry.platform}/${entry.model_id}`;

  if (!hasProvider(entry.platform as Platform)) {
    diag?.push(`${label}: no provider registered`);
    return null;
  }
  const provider = getProvider(entry.platform as Platform)!;
  // #1741: legacy rows can exist for platforms whose adapter refuses chat
  // (registered before the gate). They can only ever fail, so drop them from
  // the walk here instead of spending an attempt and a cooldown on each.
  // Strictly false, not falsy: mocked providers in tests may omit the flag.
  if (provider.supportsChat === false) {
    diag?.push(`${label}: platform does not serve chat completions`);
    return null;
  }

  let allKeys = usableKeysForPlatform(db, entry.platform);
  if (allKeys.length === 0) {
    diag?.push(`${label}: no enabled+healthy key for platform`);
    return null;
  }

  // A custom model belongs to exactly one endpoint (#212), but an endpoint can
  // hold several credentials — so the pool is every key on the same base_url,
  // rotated like any other platform's keys (#619). Legacy rows (key_id NULL)
  // keep the old any-key match.
  if (entry.platform === 'custom' && entry.key_id != null) {
    const endpointKeyIds = endpointKeyIdsFor(db, entry.key_id);
    allKeys = allKeys.filter(k => endpointKeyIds.has(k.id));
    if (allKeys.length === 0) {
      diag?.push(`${label}: no enabled+healthy key for its endpoint`);
      return null;
    }
  }

  // Scoped keys (#657) are dropped before the walk: a key whose model scope
  // excludes this model is not a candidate at all — it neither takes a
  // round-robin slot nor burns an attempt on a guaranteed 403. Parsed once per
  // key row.
  const keys = allKeys.filter(k => scopeAllows(parseModelScope(k.model_scope_json), entry.model_id));
  if (keys.length === 0) {
    diag?.push(`${label}: no usable key — ${allKeys.length} key(s) scoped to other models`);
    return null;
  }

  // Tally the gate that rejected each key, so the exhaustion diagnostic can say
  // *why* a model with keys still couldn't serve (all on cooldown vs over quota).
  const skipTally: Record<string, number> = {};
  const note = (reason: string) => { skipTally[reason] = (skipTally[reason] ?? 0) + 1; };

  const limits = {
    rpm: entry.rpm_limit,
    rpd: entry.rpd_limit,
    tpm: entry.tpm_limit,
    tpd: entry.tpd_limit,
  };

  // Score-ordered walk over this model's keys (#580): when any key has recorded
  // reliability/speed data, try them best-sampled-score first so a chronically
  // failing key stops soaking up every Nth request. The stats cache is the same
  // 60s-TTL aggregate the model-level bandit uses (refresh is a no-op when
  // fresh, and cheap when not). With no data at all, keep the legacy rotation.
  refreshStatsCache(db);
  // Scoped so two relays offering the same model id don't share one rotation
  // cursor over the platform's key list (#651).
  const rrKey = modelStatsKey(entry.platform, entry.model_id, entry.endpoint_scope);
  let idx = roundRobinIndex.get(rrKey) ?? 0;
  const keySelection = getKeySelectionStrategy();
  const rankTier = (tierKeys: KeyRow[]): KeyRow[] => {
    if (tierKeys.length < 2) return tierKeys;
    if (keySelection === 'round-robin') {
      // Under pure round-robin (#2022), ignore per-key bandit scores and walk
      // this priority tier in cyclic cursor order, keeping gates/cooldowns intact.
      return Array.from({ length: tierKeys.length }, (_, i) => tierKeys[(idx + i) % tierKeys.length]);
    }
    const scored = orderKeysByScore(entry, tierKeys);
    // Remaining-quota weighting (#919) layers on top: it re-sorts whatever order
    // we were going to walk anyway — the bandit ranking when there is per-key
    // data, otherwise the round-robin rotation starting at the live cursor — so
    // ties fall back to that order instead of to rowid.
    if (quotaWeightingApplies(entry)) {
      const base = scored ?? Array.from({ length: tierKeys.length }, (_, i) => tierKeys[(idx + i) % tierKeys.length]);
      return orderKeysByRemainingQuota(entry, base);
    }
    return scored ?? Array.from({ length: tierKeys.length }, (_, i) => tierKeys[(idx + i) % tierKeys.length]);
  };

  // Explicit per-provider key priority (#2632): lower priority numbers form
  // earlier tiers and are always tried before higher ones. Within a single
  // tier (including the default where every key has priority = 0), the active
  // key_selection_strategy behaves identically to before.
  let ranked: KeyRow[] | null = null;
  const distinctPriorities = new Set(keys.map(k => Number(k.priority ?? 0)));
  if (distinctPriorities.size <= 1) {
    if (keySelection === 'round-robin') {
      ranked = Array.from({ length: keys.length }, (_, i) => keys[(idx + i) % keys.length]);
    } else {
      ranked = orderKeysByScore(entry, keys);
      if (keys.length > 1 && quotaWeightingApplies(entry)) {
        const base = ranked ?? Array.from({ length: keys.length }, (_, i) => keys[(idx + i) % keys.length]);
        ranked = orderKeysByRemainingQuota(entry, base);
      }
    }
  } else {
    const tiers = new Map<number, KeyRow[]>();
    for (const k of keys) {
      const p = Number(k.priority ?? 0);
      let list = tiers.get(p);
      if (!list) { list = []; tiers.set(p, list); }
      list.push(k);
    }
    ranked = [...tiers.entries()]
      .sort((a, b) => a[0] - b[0])
      .flatMap(([, tierKeys]) => rankTier(tierKeys));
  }

  /**
   * Builds the route for a key that has cleared every gate. The concurrency decision is
   * made here, once: the lease takes a slot when the key has room, and otherwise the route
   * comes back carrying a queue wait the fallback loop runs with its remaining time.
   */
  const claimKey = (key: KeyRow): RouteResult | null => {
    let decryptedKey: string;
    try {
      decryptedKey = cachedDecrypt(key.id, key.encrypted_key, key.iv, key.auth_tag);
    } catch {
      db.prepare("UPDATE api_keys SET status = 'error', last_checked_at = datetime('now') WHERE id = ?")
        .run(key.id);
      walkReads?.platformKeys.delete(entry.platform);
      note('decrypt-error');
      return null;
    }
    // Workers AI's free neurons are per ACCOUNT, and on Workers Paid nothing
    // upstream says when they are gone: Cloudflare bills instead. Skip a key
    // whose account has reached today's neuron cap (services/cloudflare-neurons.ts).
    if (entry.platform === 'cloudflare' && !cloudflareNeuronsAvailable(decryptedKey)) { note('cloudflare-neuron-cap'); return null; }

    const resolvedProvider = entry.platform === 'custom'
      ? resolveProvider('custom', key.base_url)
      : provider;
    if (!resolvedProvider) { note('no-resolved-provider'); return null; }

    roundRobinIndex.set(rrKey, idx);
    // Taken only once the key has cleared every gate and is definitely being
    // returned, so a rejected candidate never consumes concurrency budget.
    const proxyUrl = decryptProxyUrl(key);
    const budget = reserveMonthlyBudget(key.id, estimatedTokens);
    if (!budget.allowed) { note('monthly-budget-cap'); return null; }
    const leaseId = acquireLease(entry.platform, entry.model_id, key.id, estimatedTokens);

    return {
      provider: resolvedProvider,
      modelId: entry.model_id,
      modelDbId: entry.model_db_id,
      apiKey: decryptedKey,
      keyId: key.id,
      keyLabel: key.label || null,
      // Decrypted once here, at the point the row is already in hand (#590).
      proxyUrl,
      egress: getModelEgress(db, entry.model_db_id),
      platform: entry.platform,
      displayName: entry.display_name,
      contextWindow: entry.context_window,
      endpointScope: entry.endpoint_scope ?? '',
      rpdLimit: limits.rpd,
      tpdLimit: limits.tpd,
      release: () => { releaseLease(leaseId); budget.release(); },
      waitForSlot: queueForKeyConcurrency(leaseId, entry.platform, key.id),
    };
  };

  for (let attempt = 0; attempt < keys.length; attempt++) {
    const key = ranked ? ranked[attempt] : keys[idx % keys.length];
    idx++;

    const skipId = `${entry.platform}:${entry.model_id}:${key.id}`;
    const route = { platform: entry.platform, modelId: entry.model_id, keyId: key.id };
    if (skipKeys?.has(skipId)) {
      pausedRoutes?.push(route); // It counts only if the failure put it on a cooldown.
      note('already-failed-this-request');
      continue;
    }

    if (isOnCooldown(entry.platform, entry.model_id, key.id)) {
      pausedRoutes?.push(route);
      // APINex's required website visit is not a spent token or RPM budget.
      // Preserve this reason in zero-attempt routing diagnostics so DSH can
      // show actionable instructions even after the initial 402 was benched.
      const checkin = entry.platform === 'apinex' && getCooldownSource(entry.platform, entry.model_id, key.id) === 'checkin';
      note(checkin ? 'checkin-required' : 'cooldown');
      continue;
    }
    if (!canUseProvider(entry.platform, key.id)) { note('provider-daily-cap'); continue; }
    // Account-wide per-minute budget, checked before the per-model gates: a model
    // with a NULL rpm_limit would otherwise sail past them and spend a budget its
    // siblings share.
    if (!canUseProviderMinute(entry.platform, key.id)) { note('provider-minute-cap'); continue; }
    if (!canMakeRequest(entry.platform, entry.model_id, key.id, limits)) { note('rpm/rpd-limit'); continue; }
    if (!canUseTokens(entry.platform, entry.model_id, key.id, estimatedTokens, limits)) { note('tpm/tpd-limit'); continue; }
    if (!canUseProviderTokens(entry.platform, key.id, entry.model_id, estimatedTokens)) { note('provider-daily-token-cap'); continue; }
    // Monthly budget (#1158): a key whose request/token caps are spent for the
    // current UTC month is not a candidate — same skip semantics as the daily
    // gates above. The Retry-After (next-month boundary) surfaces through the
    // fallback exhaustion path rather than blocking here.
    if (!checkMonthlyBudget(key.id, estimatedTokens).allowed) { note('monthly-budget-cap'); continue; }
    // Skip a key that already has its allowed requests in the air. Without this,
    // parallel streams all pick the same key and 429 each other on providers that meter
    // concurrency per credential. Checked last, so a key reported at its cap has passed
    // every other gate and is worth waiting for when nothing in the pool is free (#2401).
    if (!queue && !canUseKeyConcurrency(entry.platform, key.id)) {
      note('key-concurrency');
      atCap?.add(entry);
      continue;
    }

    const claimed = claimKey(key);
    if (claimed) return claimed;
  }

  // No usable key for this model. Advance the round-robin index anyway so we
  // don't get stuck re-trying the same exhausted key first next time.
  roundRobinIndex.set(rrKey, idx);
  const summary = Object.entries(skipTally).map(([r, n]) => `${r}:${n}`).join(', ') || 'no usable key';
  diag?.push(`${label}: ${keys.length} key(s) — ${summary}`);
  return null;
}

/**
 * Whether the model still has ANOTHER key that could serve it right now, given
 * the key that just failed (excludingKeyId) and any keys already ruled out this
 * request (skipKeys, in the "platform:modelId:keyId" form). Applies the same
 * gates selectKeyForModel uses — enabled + healthy status, not on cooldown,
 * under the provider daily cap, and under rpm/rpd/tpm/tpd — so the answer means
 * "a real, dispatchable alternative exists".
 *
 * Used by the retry loops to decide whether a single key's 429 should demote the
 * WHOLE model (the model-level 429 penalty). It should not: the per-key cooldown
 * already isolates the failing key, so demoting the model while a sibling key can
 * still serve it wrongly sinks a healthy model in the scorer (#454). We only
 * record the model-level hit when this returns false — i.e. the 429 exhausted the
 * model, not just one of its keys.
 */
export function hasOtherUsableKey(modelDbId: number, excludingKeyId: number, skipKeys?: Set<string>): boolean {
  const db = getDb();
  const m = db.prepare(`
    SELECT platform, model_id, rpm_limit, rpd_limit, tpm_limit, tpd_limit, key_id
      FROM models WHERE id = ?
  `).get(modelDbId) as {
    platform: string; model_id: string;
    rpm_limit: number | null; rpd_limit: number | null;
    tpm_limit: number | null; tpd_limit: number | null; key_id: number | null;
  } | undefined;
  if (!m) return false;

  const limits = { rpm: m.rpm_limit, rpd: m.rpd_limit, tpm: m.tpm_limit, tpd: m.tpd_limit };
  const keys = usableKeysForPlatform(db, m.platform);

  // Keys of the model's own custom endpoint (#212, #619); a key belonging to a
  // DIFFERENT endpoint cannot serve it, so it doesn't count as an alternative.
  const endpointKeyIds = m.platform === 'custom' && m.key_id != null
    ? endpointKeyIdsFor(db, m.key_id)
    : null;

  for (const k of keys) {
    if (k.id === excludingKeyId) continue;
    if (endpointKeyIds && !endpointKeyIds.has(k.id)) continue;
    // A sibling scoped away from this model can never serve it (#657) — counting
    // it would wrongly suppress the model-level penalty this gate exists for.
    if (!scopeAllows(parseModelScope(k.model_scope_json), m.model_id)) continue;
    if (skipKeys?.has(`${m.platform}:${m.model_id}:${k.id}`)) continue;
    if (isOnCooldown(m.platform, m.model_id, k.id)) continue;
    if (!canUseProvider(m.platform, k.id)) continue;
    if (!canUseProviderMinute(m.platform, k.id)) continue;
    if (!canMakeRequest(m.platform, m.model_id, k.id, limits)) continue;
    // A per-minute token spike on the failed key doesn't mean a fresh key lacks
    // headroom; a nominal 1-token probe only rules out a key already at its
    // TPM/TPD ceiling.
    if (!canUseTokens(m.platform, m.model_id, k.id, 1, limits)) continue;
    if (!canUseProviderTokens(m.platform, k.id, m.model_id, 1)) continue;
    // Monthly budget (#1158): selectKeyForModel refuses a key whose caps are
    // spent for the month, so it is not a usable alternative either. Without
    // this gate a fully capped model listed `ready` on /v1/models (#1100) and
    // a capped sibling wrongly suppressed the model-level 429 penalty (#454).
    if (!checkMonthlyBudget(k.id, 1).allowed) continue;
    return true;
  }
  return false;
}

/**
 * Can ANY key serve this model right now? The same gates hasOtherUsableKey
 * applies — scope (#657), per-key cooldown, and the provider/model rate and
 * token windows — with no key excluded. /v1/models uses it to tell a `ready`
 * model from an `exhausted` one (#1100), so the listing cannot claim a model
 * the router would immediately skip.
 */
export function hasUsableKeyForModel(modelDbId: number): boolean {
  // Key ids are AUTOINCREMENT and start at 1, so -1 excludes nothing.
  return hasOtherUsableKey(modelDbId, -1);
}

/**
 * Every key that can be ROUTED to this model: enabled + healthy/unknown, not
 * scoped away from the model (#657), and — for a custom model — belonging to
 * the model's own endpoint (#212, #619). Deliberately ignores the transient
 * gates hasOtherUsableKey applies (cooldown, quotas): the caller here is the
 * model-level bench, which needs the full key set to take a sick model out of
 * rotation, not "who could serve the next request".
 */
export function routableKeyIdsForModel(modelDbId: number): number[] {
  const db = getDb();
  const m = db.prepare('SELECT platform, model_id, key_id FROM models WHERE id = ?')
    .get(modelDbId) as { platform: string; model_id: string; key_id: number | null } | undefined;
  if (!m) return [];

  const keys = usableKeysForPlatform(db, m.platform);

  const endpointKeyIds = m.platform === 'custom' && m.key_id != null
    ? endpointKeyIdsFor(db, m.key_id)
    : null;

  return keys
    .filter(k => !endpointKeyIds || endpointKeyIds.has(k.id))
    .filter(k => scopeAllows(parseModelScope(k.model_scope_json), m.model_id))
    .map(k => k.id);
}

/**
 * Fetch a single enabled model's chain row by its db id.
 */
function getModelChainRow(db: Db, modelDbId: number): ChainRow | undefined {
  return db.prepare(`
    SELECT m.id as model_db_id, 0 as priority, 1 as enabled,
           m.platform, m.model_id, m.display_name, m.intelligence_rank,
           m.size_label, m.monthly_token_budget,
           m.rpm_limit, m.rpd_limit, m.tpm_limit, m.tpd_limit, m.supports_vision,
           m.supports_tools, m.context_window, m.key_id, m.endpoint_scope
    FROM models m
    WHERE m.id = ? AND m.enabled = 1
  `).get(modelDbId) as ChainRow | undefined;
}

/**
 * Safety margin applied when ranking a model against an estimated request size.
 * The estimate is a chars/4 heuristic that under-counts dense payloads (JSON,
 * code, CJK) by up to ~2x; without any accounting for that gap such requests
 * were routed to models whose real tokenizer count exceeded the window and the
 * provider rejected them with a 400 mid-chain (kilo: "maximum context length is
 * 262144 tokens" on requests estimated <=256000).
 *
 * The margin is a SOFT preference, not a hard filter (#956 review): /v1/models
 * advertises the RAW window, so clients legitimately pack requests right up to
 * it. Excluding margin-violating models outright would turn an upstream 400
 * that the retry loop already classifies and handles (`context_too_large`)
 * into a regression: "all models exhausted" with zero attempts. Callers
 * therefore try margin-fitting candidates first and only fall back to raw
 * advertised-window fits (see fitsContextWindowStrict) when nothing else can
 * serve the request.
 */
export const CONTEXT_WINDOW_SAFETY_FACTOR = 1.25;

/** True when `estimatedTokens` fits the RAW advertised window (null window =
 * unknown, never filtered — same convention as the auto-router). This is the
 * comparison /v1/models publishes and the soft-preference fallback tier.
 * The operator's min-context-window floor applies here too: the fallback tier
 * must not reintroduce a model the floor excluded from the main chain. */
export function fitsContextWindowStrict(contextWindow: number | null | undefined, estimatedTokens: number): boolean {
  if (!passesContextWindowFloor(contextWindow, contextWindowFloor())) return false;
  return contextWindow == null || estimatedTokens <= contextWindow;
}

/** True when `estimatedTokens` plausibly fits `contextWindow` WITH the safety
 * margin. The chars/4 heuristic portion is scaled by the factor; an explicit
 * output reserve derived from the client's max_tokens (`routingReserveTokens`)
 * is already an exact count and is added UNSCALED (#956 review). Also enforces
 * the operator's min-context-window floor (lib/min-context-window.ts): a model
 * below the configured preset is excluded from every chain, while an unknown
 * window (null) always passes. */
export function fitsContextWindow(_platform: string, contextWindow: number | null | undefined, estimatedTokens: number, exactOutputReserve = 0): boolean {
  if (!passesContextWindowFloor(contextWindow, contextWindowFloor())) return false;
  if (contextWindow == null) return true;
  // Raw advertised comparison first — the margin can only shrink eligibility.
  if (estimatedTokens > contextWindow) return false;
  const reserve = Math.max(0, exactOutputReserve);
  const heuristic = Math.max(0, estimatedTokens - reserve);
  return heuristic * CONTEXT_WINDOW_SAFETY_FACTOR + reserve <= contextWindow;
}

/**
 * Route to ONE specific model, hard-pinned. Rotates across that model's keys
 * (cooldowns, quotas, decryption all honored) but NEVER substitutes a different
 * model — returns null if the pinned model can't serve right now. This is what
 * makes a fusion panel genuinely diverse: a rate-limited slot is dropped, not
 * silently collapsed onto whatever else is available. `skipKeys` lets a slot
 * exclude keys it already failed on this request.
 */
export function routePinnedModel(modelDbId: number, estimatedTokens = 1000, skipKeys?: Set<string>): RouteResult | null {
  const db = getDb();
  const entry = getModelChainRow(db, modelDbId);
  if (!entry) return null;
  // Strict comparison only (#956 review): a pinned slot has no substitute, so
  // refusing on a margin violation would drop the slot outright where the
  // pre-margin behavior was one dispatch attempt (a mid-chain context_too_large
  // 400 is classified and retried downstream). Nothing is multiplied here —
  // estimatedTokens already carries the exact capped output reserve (#470).
  if (!rowFitsRequestSize(entry, estimatedTokens)) return null;
  return selectKeyForModel(entry, estimatedTokens, skipKeys);
}

function rowFitsRequestSize(entry: ChainRow, estimatedTokens: number): boolean {
  if (!fitsContextWindowStrict(entry.context_window, estimatedTokens)) return false;
  return entry.tpm_limit == null || estimatedTokens <= entry.tpm_limit;
}

/**
 * Whether a pinned model's known context window and TPM ceiling can hold a
 * request this size. Lets a caller tell "routePinnedModel returned null because
 * the request is too big" (permanent for this request) from "no key is free
 * right now" (transient). An unknown model is not a size problem.
 */
export function pinnedModelFitsRequestSize(modelDbId: number, estimatedTokens: number): boolean {
  const entry = getModelChainRow(getDb(), modelDbId);
  return !entry || rowFitsRequestSize(entry, estimatedTokens);
}

export interface PinnedModelUnavailableInfo {
  reason: 'disabled' | 'no_key' | 'paused' | 'rate_limited' | 'too_large' | 'unavailable';
  error: string;
  pausedKeyCount?: number;
  retryAtMs?: number;
  allReturnSameMinute?: boolean;
}

/**
 * Explain why routePinnedModel returned null for a single model (used by the
 * dashboard's model Test button so paused keys do not look like missing keys).
 */
export function diagnosePinnedModelUnavailable(
  modelDbId: number,
  estimatedTokens = 1000,
  now = Date.now(),
): PinnedModelUnavailableInfo {
  const db = getDb();
  const entry = getModelChainRow(db, modelDbId);
  if (!entry) {
    return {
      reason: 'disabled',
      error: 'This model is turned off. Enable it in Models to test it.',
    };
  }
  if (!rowFitsRequestSize(entry, estimatedTokens)) {
    return {
      reason: 'too_large',
      error: 'This request is too large for this model.',
    };
  }
  if (!hasProvider(entry.platform as Platform)) {
    return {
      reason: 'unavailable',
      error: 'No provider is available for this model.',
    };
  }

  const allKeys = db.prepare(
    "SELECT id, model_scope_json FROM api_keys WHERE platform = ? AND enabled = 1 AND status IN ('healthy', 'unknown')",
  ).all(entry.platform) as { id: number; model_scope_json: string | null }[];
  const endpointKeyIds = entry.platform === 'custom' && entry.key_id != null
    ? customEndpointKeyIds(db, entry.key_id)
    : null;
  const eligibleKeyIds = allKeys
    .filter(k => (!endpointKeyIds || endpointKeyIds.has(k.id)) && scopeAllows(parseModelScope(k.model_scope_json), entry.model_id))
    .map(k => k.id);

  if (eligibleKeyIds.length === 0) {
    return {
      reason: 'no_key',
      error: 'No enabled API key is set up for this model. Add keys from more providers in Keys.',
    };
  }

  const paused = getPausedKeysSummary(now, {
    platform: entry.platform,
    modelId: entry.model_id,
    keyIds: eligibleKeyIds,
  });
  if (paused.pausedKeyCount > 0) {
    return {
      reason: 'paused',
      pausedKeyCount: paused.pausedKeyCount,
      ...(paused.soonestResumeAtMs != null ? { retryAtMs: paused.soonestResumeAtMs } : {}),
      allReturnSameMinute: paused.allReturnSameMinute,
      error: formatPausedKeysMessage(paused.pausedKeyCount, paused.soonestResumeAtMs, {
        now,
        allReturnSameMinute: paused.allReturnSameMinute,
      }),
    };
  }

  return {
    reason: 'rate_limited',
    error: formatPausedKeysMessage(0, null, { now }),
  };
}

/**
 * Resolve a logical model group's member db ids to an ordered ChainRow[] for
 * strict group-pin routing (the "unify" feature). Each catalog-enabled member
 * is hydrated as a ChainRow carrying its active-profile/manual priority, then
 * ordered by the active strategy via orderChain. Auto-chain enabled/disabled is
 * intentionally ignored here because an explicit model request should still be
 * able to use a direct model that the user removed from auto routing. The one
 * exception is a model retired upstream whose switch is still off (#2142): the
 * provider answers 410 for it, so naming it must not dispatch to it.
 *
 * Pass the result to routeRequest() as `prefetchedChain` and DO NOT pass a
 * `preferredModelDbId` that isn't already one of these rows — otherwise the
 * preferred-model injection in routeRequest would unshift an off-group model and
 * the pin would no longer be strict (it could answer with a different model).
 */
export function resolveModelGroupCandidates(
  memberDbIds: number[],
  /**
   * Members that were reached only through a group's auto-derived slug, not the
   * id the client wrote (#651). They stay in the chain — resolution must never
   * shrink — but as a strictly lower tier, so they can serve only once every
   * literal match is exhausted. Omit it and every row is an equal candidate,
   * which is what every other caller wants.
   */
  demotedDbIds?: ReadonlySet<number>,
): ChainRow[] {
  const db = getDb();
  const strategy = effectiveRoutingStrategy();
  if (strategy !== 'priority') refreshStatsCache(db);

  const activeProfileId = getActiveProfileId(db);
  const selectMember = activeProfileId == null
    ? db.prepare(`
      SELECT m.id as model_db_id, COALESCE(fc.priority, 0) as priority,
             1 as enabled,
             m.platform, m.model_id, m.display_name, m.intelligence_rank,
             m.size_label, m.monthly_token_budget,
             m.rpm_limit, m.rpd_limit, m.tpm_limit, m.tpd_limit, m.supports_vision,
             m.supports_tools, m.context_window, m.key_id, m.endpoint_scope
      FROM models m
      LEFT JOIN fallback_config fc ON fc.model_db_id = m.id
      WHERE m.id = ? AND m.enabled = 1 AND NOT ${retiredUpstreamSwitchedOffSql(null)}
    `)
    : db.prepare(`
      SELECT m.id as model_db_id, COALESCE(pm.priority, fc.priority, 0) as priority,
             1 as enabled,
             m.platform, m.model_id, m.display_name, m.intelligence_rank,
             m.size_label, m.monthly_token_budget,
             m.rpm_limit, m.rpd_limit, m.tpm_limit, m.tpd_limit, m.supports_vision,
             m.supports_tools, m.context_window, m.key_id, m.endpoint_scope
      FROM models m
      LEFT JOIN profile_models pm ON pm.profile_id = ? AND pm.model_db_id = m.id
      LEFT JOIN fallback_config fc ON fc.model_db_id = m.id
      WHERE m.id = ? AND m.enabled = 1 AND NOT ${retiredUpstreamSwitchedOffSql(activeProfileId)}
    `);

  const rows: ChainRow[] = [];
  for (const id of memberDbIds) {
    const row = (activeProfileId == null ? selectMember.get(id) : selectMember.get(activeProfileId, id)) as ChainRow | undefined;
    if (!row) continue;
    row.match_tier = demotedDbIds?.has(id) ? 1 : 0;
    rows.push(row);
  }
  return orderChain(rows, strategy);
}

// A panel candidate surfaced to the fusion layer: enough to pick a diverse set
// and resolve each to a pinned dispatch.
export interface FusionCandidate {
  modelDbId: number;
  platform: string;
  modelId: string;
  displayName: string;
  sizeLabel: string;
  supportsVision: number;
  supportsTools: number;
}

/**
 * The active fallback chain ordered by the current routing strategy, surfaced
 * for fusion panel selection. Same ordering the normal auto-router would walk,
 * so the panel's auto-pick draws from the highest-scored models first and the
 * fusion layer just needs to apply provider-diversity on top.
 */
export function getOrderedFusionChain(estimatedTokens: number, exactOutputReserve = 0): FusionCandidate[] {
  const db = getDb();
  // effectiveRoutingStrategy, not getRoutingStrategy (#1354): under the
  // 'decision' strategy the fusion panel must draw from the same per-request
  // ordering the auto-router just used for the chat half of the request. The
  // raw setting value scores every decision-strategy request as plain Balanced,
  // so a request the decision model routed 'smartest' got its chat answer from
  // the big model and its panel slots auto-picked from the Balanced order.
  const strategy = effectiveRoutingStrategy();
  if (strategy !== 'priority') refreshStatsCache(db);
  const chain = getActiveChain(db).filter(e => e.enabled);

  // Only consider models that can ACTUALLY be served RIGHT NOW — applying the
  // same gate selectKeyForModel uses when the router walks the chain: the model
  // must have a key that is enabled + healthy, NOT on cooldown (e.g. a
  // HuggingFace key benched for a day after a 402 "Payment Required"), within
  // the provider's daily request cap, and under its per-minute/day request
  // limits. Without this, a high-strategy-ranked model whose only key is
  // currently cooled down (huggingface/Kimi-K2.6) would claim a panel slot it
  // can't fill — surfacing as "no available key" and pushing out a usable model,
  // which also makes the panel look like it's ignoring the routing strategy.
  //
  // The SIZE gates matter as much as the key gates: a model whose context window
  // cannot hold the prompt can NEVER fill its slot, yet diversifyChain keeps
  // handing it one on every request when it is its platform's only representative.
  // That leaves one panel slot dead on arrival and reports the failure as the
  // misleading "no available key for model". Passing a placeholder token count
  // here made both size gates no-ops.
  const usableKeys = db.prepare(
    "SELECT id, platform, model_scope_json FROM api_keys WHERE enabled = 1 AND status IN ('healthy', 'unknown')"
  ).all() as { id: number; platform: string; model_scope_json: string | null }[];
  // Scope parsed once per key row (#657); the servable filter below re-checks
  // membership per model.
  const keysByPlatform = new Map<string, { id: number; scope: Set<string> | null }[]>();
  for (const k of usableKeys) {
    const entry = { id: k.id, scope: parseModelScope(k.model_scope_json) };
    const arr = keysByPlatform.get(k.platform);
    if (arr) arr.push(entry); else keysByPlatform.set(k.platform, [entry]);
  }
  // Soft preference (#956 review): prefer models whose window holds the estimate
  // WITH the safety margin; /v1/models still advertises the raw window, so if
  // NOTHING survives that pass, re-run allowing raw advertised-window fits
  // rather than handing back an empty chain — a request packed to the
  // advertised window keeps its one attempt (the mid-chain context_too_large
  // 400 is classified and retried downstream).
  const passesContextGate = (e: ChainRow, allowMarginViolators: boolean) => {
    // A null context_window means "unknown", not "zero": same convention the
    // auto-router uses, so an unspecified window is never itself a reason to skip.
    if (fitsContextWindow(e.platform, e.context_window, estimatedTokens, exactOutputReserve)) return true;
    return allowMarginViolators && fitsContextWindowStrict(e.context_window, estimatedTokens);
  };
  const servableFilter = (allowMarginViolators: boolean) => chain.filter(e => {
    if (!passesContextGate(e, allowMarginViolators)) return false;
    const keyIds = keysByPlatform.get(e.platform);
    if (!keyIds) return false;
    // Same endpoint-pool rule the router applies (#619).
    const endpointKeyIds = e.platform === 'custom' && e.key_id != null
      ? customEndpointKeyIds(db, e.key_id)
      : null;
    const limits = { rpm: e.rpm_limit, rpd: e.rpd_limit, tpm: e.tpm_limit, tpd: e.tpd_limit };
    return keyIds.some(({ id: kid, scope }) =>
      scopeAllows(scope, e.model_id) &&
      (endpointKeyIds == null || endpointKeyIds.has(kid)) &&
      !isOnCooldown(e.platform, e.model_id, kid) &&
      canUseProvider(e.platform, kid) &&
      canUseProviderMinute(e.platform, kid) &&
      canMakeRequest(e.platform, e.model_id, kid, limits) &&
      canUseProviderTokens(e.platform, kid, e.model_id, estimatedTokens),
    );
  });
  let servable = servableFilter(false);
  if (servable.length === 0) servable = servableFilter(true);

  // Deterministic (expected-score) ordering so the panel faithfully follows the
  // user's picked routing strategy instead of re-sampling a fresh draw each call.
  const ordered = orderChain(servable, strategy, false);
  return ordered.map(e => ({
    modelDbId: e.model_db_id,
    platform: e.platform,
    modelId: e.model_id,
    displayName: e.display_name,
    sizeLabel: e.size_label,
    supportsVision: e.supports_vision,
    supportsTools: e.supports_tools,
  }));
}

/**
 * Resolve an explicit model id (as a client would type it) to a fusion
 * candidate, or null when it isn't a known enabled model. Prefers an enabled
 * row; dedupes a model id that exists on multiple platforms by intelligence
 * rank, matching how /v1/models picks a representative row.
 */
export function resolveFusionCandidate(
  modelId: string,
  /**
   * Also resolve a model retired upstream whose switch is off. Only for callers
   * that check whether a saved id still NAMES a model (saved-config pruning): a
   * retirement is reversible, so it must not silently drop the id from the
   * user's saved panel. Never for dispatch.
   */
  options: { includeRetired?: boolean } = {},
): FusionCandidate | null {
  const db = getDb();
  const retiredFilter = options.includeRetired
    ? ''
    : `AND NOT ${retiredUpstreamSwitchedOffSql(getActiveProfileId(db))}`;
  const rows = db.prepare(`
    SELECT m.id as model_db_id, m.platform, m.model_id, m.display_name,
           m.size_label, m.supports_vision, m.supports_tools
    FROM models m
    WHERE m.model_id = ? AND m.enabled = 1 ${retiredFilter}
    ORDER BY m.intelligence_rank ASC, m.id ASC
  `).all(modelId) as {
    model_db_id: number; platform: string; model_id: string; display_name: string;
    size_label: string; supports_vision: number; supports_tools: number;
  }[];
  if (rows.length > 0) {
    // A logical model can have several enabled provider rows. Prefer one with
    // an enabled, healthy/unknown key before falling back to the deterministic
    // ranking. Without this check a duplicate alias can pin fusion to a
    // keyless provider (for example a free relay) while a configured provider
    // for the same model is available.
    const row = rows.find(candidate => routableKeyIdsForModel(candidate.model_db_id).length > 0) ?? rows[0];
    return {
      modelDbId: row.model_db_id,
      platform: row.platform,
      modelId: row.model_id,
      displayName: row.display_name,
      sizeLabel: row.size_label,
      supportsVision: row.supports_vision,
      supportsTools: row.supports_tools,
    };
  }

  // Unify ON: a fusion picker value may be a canonical GROUP id rather than a
  // raw model_id. Resolve it to the group's best-ordered enabled member so
  // saved fusion configs that use canonical ids keep working. Exact model_id
  // match above always wins first, so OFF mode and legacy configs are untouched.
  if (isUnifyEnabled()) {
    const resolved = resolveRequestedIdForDispatch(modelId, getModelGroups());
    if (resolved && resolved.memberDbIds.length > 0) {
      const candidates = resolveModelGroupCandidates(resolved.memberDbIds, resolved.demotedDbIds);
      // Bare unified aliases may resolve to a provider row that is enabled in
      // the catalog but has no usable key. Select the first routable member so
      // an explicit fusion panel does not waste a slot on that dead end.
      const top = candidates.find(candidate => routableKeyIdsForModel(candidate.model_db_id).length > 0) ?? candidates[0];
      if (top) {
        return {
          modelDbId: top.model_db_id,
          platform: top.platform,
          modelId: top.model_id,
          displayName: top.display_name,
          sizeLabel: top.size_label,
          supportsVision: top.supports_vision,
          supportsTools: top.supports_tools,
        };
      }
    }
  }
  return null;
}

/**
 * Route a request to the best available model.
 *
 * Ordering depends on the configured strategy (see orderChain) — or on
 * `strategyOverride`, when the request named an `auto:<axis>` alias. Everything
 * downstream — key round-robin, cooldowns, token pre-checks, custom base_url
 * resolution, vision filtering, sticky sessions — is strategy-independent.
 *
 * If preferredModelDbId is set, that model gets tried FIRST (sticky sessions).
 * This prevents hallucination from model switching mid-conversation.
 *
 * @param estimatedTokens - estimated total tokens for rate limit check
 * @param skipKeys - set of "platform:modelId:keyId" to skip (failed on this request)
 * @param preferredModelDbId - try this model first (sticky session)
 * @param requireVision - only consider models that accept image input (#118)
 * @param requireTools - only consider models that emit structured tool_calls
 * @param skipPlatforms - platforms ruled out for the rest of this request (#788)
 * @param strategyOverride - score the chain under this preset instead of the
 *   global one. Set by the `auto:<axis>` aliases (ResolvedChain.strategyOverride,
 *   #1628); leave unset everywhere else.
 */
export function routeRequest(...args: Parameters<typeof walkChain>): RouteResult {
  return withWalkReads(() => walkChain(...args));
}

function walkChain(estimatedTokens = 1000, skipKeys?: Set<string>, preferredModelDbId?: number, requireVision = false, requireTools = false, skipModels?: Set<number>, prefetchedChain?: ChainRow[], requireStructured = false, skipPlatforms?: Set<string>, exactOutputReserve = 0, task?: 'code' | 'chat', strategyOverride?: PresetStrategy, explicitModel?: string | null): RouteResult {
  const db = getDb();

  const rawChain = prefetchedChain ?? getActiveChain(db);
  // A chain may carry its own routing preset (profiles.routing_strategy, #1696).
  // Precedence for THIS request: an `auto:<axis>` alias (#1628) first, then the
  // chain's own preset, then whatever the request otherwise routes with (the
  // operator's setting, or the preset the 'decision' model picked, #1354).
  // Ranking still goes through orderChain, so the reliability floor and the
  // rate-limit/failure penalties keep applying; only the base preset changes.
  const chainPreset = rawChain.find(e => e.profile_strategy)?.profile_strategy;
  const strategy = strategyOverride
    ?? ((chainPreset && VALID_STRATEGIES.includes(chainPreset as RoutingStrategy))
      ? (chainPreset as RoutingStrategy)
      : effectiveRoutingStrategy());
  if (strategy !== 'priority') refreshStatsCache(db);

  const chain = rawChain.filter(e => e.enabled);

  const sortedChain = orderChain(chain, strategy, true, task);

  // Exploration toggle (#685/#707 follow-up): when enabled, give a model with
  // no reliability/speed samples a guaranteed chance to be tried, so it stops
  // losing every bandit draw to prior-heavy rivals. With EXPLORE_CHANCE
  // probability, pick one unmeasured model uniformly and try it first; if it
  // fails, the loop falls through to the scored order as usual. Only for
  // bandit strategies — Manual is the operator's explicit order.
  // Candidates the main loop would immediately reject for THIS request are
  // excluded up front (ruled-out models plus the request-level capability
  // gates: vision/tools/structured output/context window): promoting a model
  // that can't serve the request ahead of capable ones would just get it
  // skipped a moment later (e.g. an image request must never randomly probe a
  // text-only model).
  // While the gateway is in degraded mode (#904) exploration is skipped
  // entirely: probing unmeasured models during a fleet-wide outage just burns
  // retry budget on the same dead providers, and the scored order of known
  // survivors is the only thing worth trying.
  if (strategy !== 'priority' && getExploreEnabled() && !isDegraded() && Math.random() < EXPLORE_CHANCE) {
    // A model the operator zeroed out via MODEL_ROUTING_OVERRIDES never wins a
    // bandit draw, so it would stay under EXPLORE_MIN_SAMPLES forever and become
    // a perpetual probe target — the explicit ban outranks exploration.
    const overrides = getModelWeightOverrides();
    const unmeasured = sortedChain.filter(e => {
      if (overrides.get(e.model_id) === 0) return false;
      const stats = statsCache?.get(modelStatsKey(e.platform, e.model_id, e.endpoint_scope));
      if ((stats?.successes ?? 0) + (stats?.failures ?? 0) >= EXPLORE_MIN_SAMPLES) return false;
      // Mirror the main loop's gates below so exploration only samples
      // candidates that can actually serve this request.
      if (skipModels?.has(e.model_db_id)) return false;
      if (skipPlatforms?.has(e.platform)) return false;
      if (requireVision && !e.supports_vision) return false;
      if (requireTools && !e.supports_tools) return false;
      // Never spend the exploration slot on a model that keeps rejecting tool
      // requests (#1230); it stays reachable at the back of the main walk.
      if (requireTools && isToolBenched(e.platform, e.model_id, e.endpoint_scope)) return false;
      if (requireStructured && platformDropsResponseFormat(e.platform)) return false;
      if (!fitsContextWindow(e.platform, e.context_window, estimatedTokens, exactOutputReserve)) return false;
      if (e.tpm_limit != null && estimatedTokens > e.tpm_limit) return false;
      return true;
    });
    // One probe per tier, tried first inside that tier: exploring must not
    // jump ahead of a higher tier (#2557). Without tiers this is one probe.
    for (const rank of new Set(unmeasured.map(tierRank))) {
      const inTier = unmeasured.filter(e => tierRank(e) === rank);
      const probe = inTier[Math.floor(Math.random() * inTier.length)];
      moveToTierFront(sortedChain, sortedChain.indexOf(probe));
    }
  }

  // Sticky session / Explicit pinning: move preferred model to front of its
  // tier. When tiers are configured, sticky must not override strict tier
  // order across tiers (#2557): a sticky model in tier 2 stays behind every
  // eligible tier-1 model. An explicit client pin that is not in the chain is
  // still injected at the absolute front, because the client named it.
  if (preferredModelDbId) {
    const idx = sortedChain.findIndex(e => e.model_db_id === preferredModelDbId);
    if (idx >= 0) {
      moveToTierFront(sortedChain, idx);
    } else {
      // The requested model is not in the current routing chain (e.g. it's a
      // custom model or not added to the active profile). We must fulfill the
      // explicit request by injecting it at the front.
      const pinnedRow = db.prepare(`
        SELECT m.id as model_db_id, 0 as priority, 1 as enabled,
               m.platform, m.model_id, m.display_name, m.intelligence_rank,
               m.size_label, m.monthly_token_budget,
               m.rpm_limit, m.rpd_limit, m.tpm_limit, m.tpd_limit, m.supports_vision,
               m.supports_tools, m.context_window, m.key_id, m.endpoint_scope
        FROM models m
        WHERE m.id = ? AND m.enabled = 1
          AND NOT ${retiredUpstreamSwitchedOffSql(getActiveProfileId(db))}
      `).get(preferredModelDbId) as ChainRow | undefined;

      // A model retired upstream (#634: 410 end-of-life) must not be re-added
      // by a client pin while its switch is off — the row stays
      // `models.enabled = 1` by design, but the provider answers 410 on every
      // call. The SQL filter above skips the injection, so the request falls
      // through to the rest of the chain (or the normal exhaustion error when
      // nothing is left). Same rule as every other selector (#2142). A user
      // tombstone still pins: that deletion is dashboard-managed, and the user
      // asking by name is newer intent than their own earlier delete.
      if (pinnedRow) {
        // Named by the client: ahead of every tier, if the chain has tiers.
        if (sortedChain.some(e => e.tier_rank != null)) pinnedRow.tier_rank = -1;
        sortedChain.unshift(pinnedRow);
      }
    }
  }

  // Drop models whose platform has NO enabled+healthy key before the walk. Such
  // a row can never produce a route (selectKeyForModel's first query returns
  // empty for it), so walking it is pure overhead on every request, and its diag
  // line pads the exhaustion summary with a constant that has nothing to do with
  // why THIS request failed. On the clean tier that was 14 of 36 rows, reported
  // as "37 routes checked" when only 22 were ever candidates.
  //
  // An explicit pin is exempt: the client named that model, so it still gets
  // walked and still reports "no enabled+healthy key for platform" against its
  // own label rather than vanishing into an aggregate.
  let keyCounts = usableKeyCountsByPlatform(db);
  const isRoutable = (e: ChainRow) =>
    e.model_db_id === preferredModelDbId || (keyCounts.get(e.platform) ?? 0) > 0;
  let routableChain = sortedChain.filter(isRoutable);
  if (routableChain.length === 0 && sortedChain.length > 0) {
    // Nothing can serve: look again without the cache, so that a key added a
    // moment ago counts. The client does not retry the 400 that follows.
    keyCounts = usableKeyCountsByPlatform(db, true);
    routableChain = sortedChain.filter(isRoutable);
  }
  const keylessSkipped = sortedChain.length - routableChain.length;
  // One aggregate line, not one per model: the platforms stay visible to anyone
  // reading RouteError.diagnostics (and keep routingExhaustionBody classifying a
  // fully-unconfigured pool as config, not a 429 rate limit), without N
  // near-identical rows drowning the request's real reasons.
  const keylessLine = keylessSkipped > 0
    ? `${keylessSkipped} model(s) skipped: no enabled+healthy key for platform (${
        [...new Set(sortedChain.filter(e => !isRoutable(e)).map(e => e.platform))].sort().join(', ')
      })`
    : null;

  // Per-model disposition, attached to the exhaustion error when the loop falls
  // through with no route — the only record of WHY the pool was empty on the
  // synchronous "all exhausted" path (nothing downstream logs it). See issue _1.
  const diag: string[] = [];

  // Margin as a SOFT preference (#956 review): /v1/models advertises the raw
  // window, so clients legitimately pack requests right up to it — excluding
  // those models outright turned an already-handled upstream 400 into "all
  // models exhausted" with zero attempts. Keep the operator's order intact but
  // sweep margin-fitting models first; ones that only fit the advertised window
  // stay eligible behind them. Worst case is one classified context_too_large
  // hop instead of no route at all.
  //
  // Same soft treatment for models that keep answering tool requests with a 400
  // (#1230, lib/tool-capability.ts): on a tool request they go to the very back
  // instead of being excluded, so the worst case is the old order, never an
  // empty pool. An explicit pin keeps its place: the client named that model.
  const servingChain: ChainRow[] = [];
  const marginDeferred: ChainRow[] = [];
  const toolDeferred: ChainRow[] = [];
  for (const e of routableChain) {
    // Personal interaction only: a sticky choice or preset is not an explicit request.
    // These contributor routes can retain user data. Never infer consent from
    // a bare ID shared with other providers, a group, or a previous selection.
    if (e.platform === 'kilo' && ['reflection/beam-contributor', 'liquid/lfm-3-1.7b:free', 'nvidia/nemotron-3-ultra-550b-a55b:free'].includes(e.model_id)
      && explicitModel !== 'kilo:' + e.model_id) continue;
    if ((e.platform === 'meganova' || e.platform === 'kado') && explicitModel !== e.model_id) continue;
    if (requireTools && e.model_db_id !== preferredModelDbId && isToolBenched(e.platform, e.model_id, e.endpoint_scope)) {
      toolDeferred.push(e);
      continue;
    }
    (fitsContextWindow(e.platform, e.context_window, estimatedTokens, exactOutputReserve) ? servingChain : marginDeferred).push(e);
  }
  // A tight context fit only goes to the back of its own tier (#2557; the sort is
  // stable and a no-op without tiers). A model that keeps rejecting tools goes
  // behind every tier, as it is known to fail this request.
  servingChain.push(...marginDeferred);
  servingChain.sort((a, b) => tierRank(a) - tierRank(b));
  servingChain.push(...toolDeferred);

  // Track effective Google targets already ruled out this request (#2622):
  // when Google transparently redirects one Gemini ID to another (e.g.
  // gemini-3.5-flash -> gemini-3.6-flash), ruling out either ID should also
  // skip its alias during automatic fallback so we advance to a genuinely
  // distinct model. Explicit pins (preferredModelDbId) stay untouched.
  const skippedGoogleTargets = new Set<string>();
  if (skipModels && skipModels.size > 0) {
    for (const row of rawChain) {
      if (!skipModels.has(row.model_db_id)) continue;
      const target = effectiveGoogleTarget(row.platform, row.model_id);
      if (target) skippedGoogleTargets.add(target);
    }
    for (const row of servingChain) {
      if (!skipModels.has(row.model_db_id)) continue;
      const target = effectiveGoogleTarget(row.platform, row.model_id);
      if (target) skippedGoogleTargets.add(target);
    }
  }

  const atCap = new Set<ChainRow>();
  const pausedRoutes: PausedRoute[] = [];
  for (const entry of servingChain) {
    const label = `${entry.platform}/${entry.model_id}`;
    // Models the caller has ruled out for this request — e.g. a 404
    // "model removed upstream" already seen this request: trying the same
    // model again on a different key would just burn another attempt on the
    // same dead route (PR #111, credits @barbotkonv).
    if (skipModels?.has(entry.model_db_id)) { diag.push(`${label}: ruled out earlier this request`); continue; }

    // Deduplicate Google redirected alias pairs during automatic fallback (#2622).
    if (entry.model_db_id !== preferredModelDbId && skippedGoogleTargets.size > 0) {
      const target = effectiveGoogleTarget(entry.platform, entry.model_id);
      if (target && skippedGoogleTargets.has(target)) {
        diag.push(`${label}: shares Google target ${target} with ruled-out route`);
        continue;
      }
    }

    // Platforms the caller has ruled out wholesale (#788): a provider-level
    // failure this request — a 5xx, a timeout, a dead socket — is about the
    // PROVIDER, so its other keys and its other models would fail the same way.
    // Skipping the platform moves failover to the next provider instead of
    // burning one hop per key. Request-scoped; nothing is benched by this.
    if (skipPlatforms?.has(entry.platform)) { diag.push(`${label}: provider ruled out earlier this request`); continue; }

    // Vision requests skip text-only models — including a sticky/preferred one,
    // which is correct: don't pin an image turn to a model that can't see it.
    if (requireVision && !entry.supports_vision) { diag.push(`${label}: no vision support`); continue; }

    // Tool-bearing requests skip models that can't emit structured tool_calls.
    // A model that "answers" a tool request with the call serialized as text
    // looks successful at the transport level while the client's harness sees
    // nothing — worse than a failover. Applies to sticky models too, same
    // reasoning as vision above.
    if (requireTools && !entry.supports_tools) { diag.push(`${label}: no tool-calling support`); continue; }

    // Structured-output routing (#514 follow-up): when the request carries a
    // response_format, skip platforms whose param policy can't even receive it
    // (the param would be dropped before send, so the model would answer in
    // prose and burn a failover hop). Platform-level fast path — model-level
    // capability isn't in the catalog; models that accept the param but ignore
    // it are caught by the non-stream JSON enforcement downstream.
    if (requireStructured && platformDropsResponseFormat(entry.platform)) { diag.push(`${label}: platform drops response_format`); continue; }

    // Context-aware routing fast path (#167): skip a model whose RAW advertised
    // window cannot hold the request — a dispatch there is a guaranteed 413.
    // Margin-violating-but-raw-fitting models are NOT skipped (soft preference,
    // #956 review): they were merely deferred to the back of the sweep above.
    // estimatedTokens is the INPUT estimate plus a CAPPED output reserve
    // (routingReserveTokens, #470), so a huge client-set max_tokens no longer
    // excludes the model — the input must fit, not input+full max_tokens. A 413
    // that slips through is still retryable downstream, and the failed model is
    // put on cooldown — so this is a fast-path, not the only guard. If every
    // model is too small, the loop falls through and the caller gets the normal
    // "all models exhausted" error rather than a wasted sweep.
    if (!fitsContextWindowStrict(entry.context_window, estimatedTokens)) {
      // Keep the `< estimated` substring — summarizeExhaustion buckets prompt
      // overflow off it. Emit the EFFECTIVE number so the line doesn't read as
      // false (#956 review): e.g. `context 131072 < estimated 106000 x1.25 = 132500`.
      const reserve = Math.max(0, exactOutputReserve);
      const requiredWithMargin = Math.ceil(Math.max(0, estimatedTokens - reserve) * CONTEXT_WINDOW_SAFETY_FACTOR + reserve);
      diag.push(`${label}: context ${entry.context_window} < estimated ${estimatedTokens} x${CONTEXT_WINDOW_SAFETY_FACTOR} = ${requiredWithMargin}`);
      continue;
    }

    // Same guard for a model with a small per-minute token budget: a request
    // whose input alone exceeds tpm_limit can never fit one minute of quota and
    // returns a guaranteed 413 (e.g. Groq gpt-oss-120b: 131k context but 8k TPM).
    // estimatedTokens carries the same capped output reserve, mirroring the
    // check above (#470).
    if (entry.tpm_limit != null && estimatedTokens > entry.tpm_limit) { diag.push(`${label}: tpm_limit ${entry.tpm_limit} < estimated ${estimatedTokens}`); continue; }

    // Key selection + accounting pre-checks for this one model. Returns the
    // first usable key's RouteResult, or null when the model has no key that
    // can serve right now — in which case we fall through to the next model in
    // the sorted chain for THIS request (no explicit penalty needed).
    const route = selectKeyForModel(entry, estimatedTokens, skipKeys, diag, { atCap, pausedRoutes });
    if (route) return route;
  }

  // Nothing is free, but some keys are only busy (#2401): wait for one instead of
  // failing. Only now, after the whole chain: a request must never wait for a busy
  // key while another model could answer it at once.
  if (!skipKeys?.has(NO_KEY_QUEUE)) {
    for (const entry of atCap) {
      const route = selectKeyForModel(entry, estimatedTokens, skipKeys, undefined, { queue: true });
      if (route) return route;
    }
  }

  // The aggregate keyless line rides in diagnostics but NOT in the summary's
  // route count: those models were never candidates for this request.
  // An image request only ever walks vision models, so say so: "All models
  // exhausted" reads as if text-only models were rate-limited too (#2061).
  const summary = summarizeExhaustion(diag, summarizePausedRoutes(pausedRoutes).soonestResumeAtMs, Date.now(), keylessSkipped);
  throw new RouteError(
    requireVision
      ? summary.replace(/^All models exhausted/, 'All vision-capable models are rate-limited or unavailable for this image request')
      : summary,
    429,
    keylessLine ? [...diag, keylessLine] : diag,
    pausedRoutes,
  );
}

/**
 * Per-model routing scores for the dashboard. Deterministic (expected
 * reliability, not sampled) so the table is stable between polls. Returns the
 * axis breakdown plus the final score under the active strategy's weights.
 */
export interface RoutingScore {
  modelDbId: number;
  platform: string;
  modelId: string;
  displayName: string;
  enabled: boolean;
  reliability: number;
  speed: number;
  intelligence: number;
  headroom: number;
  rateLimit: number;
  score: number;
  totalRequests: number; // decay-weighted observations
}

export function getRoutingScores(): { strategy: RoutingStrategy; keySelectionStrategy: KeySelectionStrategy; weights: RoutingWeights | null; customWeights: RoutingWeights; exploreEnabled: boolean; peakAdjusted: boolean; peakHours: PeakHoursConfig; scores: RoutingScore[] } {
  const db = getDb();
  const strategy = getRoutingStrategy();
  refreshStatsCache(db);

  // Score the whole enabled catalog, not just the active chain (#1047). Since
  // #1023 the dashboard table lists every catalog row through the chain, and
  // merging it against chain-only scores left every not-yet-opted-in row with
  // blank reliability/speed — which read as "each new chain starts from
  // scratch" even though the underlying per-model stats are global. Rows the
  // chain names keep its enabled flag; the rest score as disabled. Display
  // only: routeRequest still walks getActiveChain.
  const profileId = getActiveProfileId(db);
  const chain = db.prepare(`
    SELECT m.id AS model_db_id, COALESCE(c.priority, 0) AS priority, COALESCE(c.enabled, 0) AS enabled,
           m.platform, m.model_id, m.display_name, m.intelligence_rank,
           m.size_label, m.monthly_token_budget,
           m.rpm_limit, m.rpd_limit, m.tpm_limit, m.tpd_limit, m.supports_vision,
           m.supports_tools, m.context_window, m.key_id, m.endpoint_scope
    FROM models m
    LEFT JOIN ${profileId != null
      ? '(SELECT model_db_id, priority, enabled FROM profile_models WHERE profile_id = ?) c'
      : '(SELECT model_db_id, priority, enabled FROM fallback_config) c'}
      ON c.model_db_id = m.id
    WHERE m.enabled = 1
    ORDER BY c.priority ASC
  `).all(...(profileId != null ? [profileId] : [])) as ChainRow[];

  // For display we score under 'balanced' weights when in priority mode, so the
  // table still shows a meaningful ranking even with the bandit turned off.
  const weights = weightsFor(strategy) ?? BANDIT_PRESETS.balanced;
  const composites = chain.map(e => intelligenceComposite(e.size_label, e.intelligence_rank));
  const intelMin = composites.length ? Math.min(...composites) : 0;
  const intelMax = composites.length ? Math.max(...composites) : 0;
  const keyCounts = usableKeyCountsByPlatform(db);
  const headroomCfg = getHeadroomThresholds();

  const scores: RoutingScore[] = chain.map(entry => {
    const scored = scoreChainEntry(entry, weights, intelMin, intelMax, false, keyCounts, headroomCfg);
    const stats = statsCache?.get(modelStatsKey(entry.platform, entry.model_id, entry.endpoint_scope));
    return {
      modelDbId: entry.model_db_id,
      platform: entry.platform,
      modelId: entry.model_id,
      displayName: entry.display_name,
      enabled: entry.enabled === 1,
      reliability: scored.axes.reliability,
      speed: scored.axes.speed,
      intelligence: scored.axes.intelligence,
      headroom: scored.headroom,
      rateLimit: scored.rateLimit,
      score: scored.score,
      totalRequests: Math.round((stats?.successes ?? 0) + (stats?.failures ?? 0)),
    };
  }).sort((a, b) => b.score - a.score);

  // customWeights is always present (the saved vector, or the balanced default)
  // so the dashboard's custom-weight sliders can render even before the user
  // has saved their own — distinct from `weights`, which is null in priority
  // mode and the active preset otherwise.
  // exploreEnabled must ride along here too: the dashboard checkbox renders
  // from GET /routing, so omitting it would make the toggle look permanently
  // off (and impossible to turn off) after a refetch. Same for the key
  // selection picker (#919).
  // peakAdjusted tells the dashboard whether the weight summary it is about to
  // render is the raw preset or a peak-hours variant of it (#760) — without it
  // the numbers would change under the operator with nothing to explain why.
  const active = weightsWithPeak(strategy);
  return {
    strategy,
    keySelectionStrategy: getKeySelectionStrategy(),
    weights: active.weights,
    customWeights: getCustomWeights(),
    exploreEnabled: getExploreEnabled(),
    peakAdjusted: active.adjusted,
    peakHours: getPeakHoursConfig(),
    scores,
  };
}

/**
 * Filter a sticky-session pin down to something still routable (#634).
 *
 * A sticky entry holds a model db id for up to 30 minutes, so it goes stale the
 * moment the operator disables that model — in the catalog, or just for auto
 * routing. It must NOT be handed to routeRequest as-is: an off-chain preferred
 * id is treated as an explicit pin and injected ahead of the chain, which is
 * right for a client that named the model and wrong for a pin the client never
 * asked for. Dropping it here falls the request through to normal auto routing.
 *
 * Pass the same chain the request will route over (the prefetched auto chain);
 * omit it to check the active chain, which is what routeRequest would use.
 */
export function resolveStickyPreference(stickyModelDbId: number | undefined, chain?: ChainRow[]): number | undefined {
  if (stickyModelDbId == null) return undefined;
  const rows = chain ?? getActiveChain(getDb());
  return rows.some(entry => entry.model_db_id === stickyModelDbId && entry.enabled)
    ? stickyModelDbId
    : undefined;
}

// Whether at least one vision-capable model is enabled in the fallback chain.
// Used to give image requests a clear "enable a vision model" error instead of
// the generic exhaustion message when none is configured (#118, #125).
export function hasEnabledVisionModel(): boolean {
  const db = getDb();
  return getActiveChain(db).some(entry => entry.enabled === 1 && entry.supports_vision === 1);
}

/**
 * Vision capacity for an image request's up-front gate (#2061, #2062).
 *
 * `enabledInChain` counts the enabled vision models in the active chain.
 * `routable` counts enabled vision models anywhere in the catalog that have at
 * least one key the router could use (enabled, healthy/unknown, in scope, and
 * of the model's own custom endpoint). It ignores transient gates (cooldowns,
 * quotas): a vision model that is only rate-limited is still capacity, and
 * such a request is a genuine 429, not a 422.
 *
 * "Enabled" alone is not enough. A fresh install enables dozens of catalog
 * vision models that have no key, so the old check passed and the router then
 * skipped every candidate, and the client saw a 429 "All models exhausted"
 * that read like a quota problem. Catalog-wide (not chain-only) for
 * `routable`, so a pin or an `auto:<profile>` chain that holds a vision model
 * is never refused here; a chain with no vision model still gets the 422 at
 * routing time (routingExhaustionBody).
 */
export function visionModelAvailability(): { enabledInChain: number; routable: number } {
  const db = getDb();
  const enabledInChain = getActiveChain(db)
    .filter(entry => entry.enabled === 1 && entry.supports_vision === 1).length;
  const keyCounts = usableKeyCountsByPlatform(db);
  const candidates = db.prepare(
    'SELECT id, platform FROM models WHERE enabled = 1 AND supports_vision = 1',
  ).all() as { id: number; platform: string }[];
  let routable = 0;
  for (const m of candidates) {
    if ((keyCounts.get(m.platform) ?? 0) === 0) continue;
    if (routableKeyIdsForModel(m.id).length > 0) routable++;
  }
  return { enabledInChain, routable };
}

// Whether at least one tool-capable model is enabled in the fallback chain.
// Same role as hasEnabledVisionModel: a clear up-front error for tool-bearing
// requests beats routing them to a model that mangles the tool call.
export function hasEnabledToolsModel(): boolean {
  const db = getDb();
  return getActiveChain(db).some(entry => entry.enabled === 1 && entry.supports_tools === 1);
}
