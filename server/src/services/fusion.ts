import { z } from 'zod';
import type { ChatMessage, ChatCompletionChoice, ChatCompletionResponse, ChatToolCall, TokenUsage } from '@freellmapi/shared/types.js';
import {
  routePinnedModel, routeRequest, getOrderedFusionChain, resolveFusionCandidate,
  pinnedModelFitsRequestSize, NO_KEY_QUEUE,
  recordRateLimitHit, recordSuccess, failureAttributionFor, type RouteResult, type FusionCandidate,
} from './router.js';
import { withKeyProxy, withModelEgress } from '../lib/proxy.js';
import {
  recordRequest, recordTokens, setCooldown, getCooldownDurationForLimit,
  learnLimitFromError, learnContextWindowFromError,
} from './ratelimit.js';
import { logRequest } from '../lib/request-log.js';
import { applyCooldownForError, clearKeyStreaks } from '../lib/fallback-loop.js';
import {
  isRetryableError, isRateLimitSignal, isPaymentRequiredError,
  isModelNotFoundError, isModelAccessForbiddenError, isKeyScopedFailure, isAccountScopedModelNotFound,
  isContextTooLargeError, isDailyQuotaExhaustedError, isClientAbortError,
} from '../lib/error-classify.js';
import { contentToString, stripImagesFromMessages } from '../lib/content.js';
import { sanitizeProviderErrorMessage } from '../lib/error-redaction.js';
import { getSetting, setSetting } from '../db/index.js';
import type { CompletionOptions } from '../providers/base.js';
import { routeOutputBudget } from '../lib/output-cap.js';

// The virtual model id that triggers multi-model synthesis. Mirrors how
// `auto` is a virtual id the router intercepts (see routes/proxy.ts).
export const FUSION_MODEL_ID = 'fusion';

export function isFusionModel(modelId: string | undefined): boolean {
  if (!modelId) return false;
  const lower = modelId.toLowerCase();
  return lower === FUSION_MODEL_ID || lower.startsWith(`${FUSION_MODEL_ID}:`);
}

// Tag every panel/judge sub-call with this in the request log so fusion traffic
// is attributable in analytics exactly like a pinned model would be.
const FUSION_TAG = 'fusion';

// Panel sizing. Default is deliberately ABOVE OpenRouter's 3-model default —
// the whole point of running on free tiers is we can afford a wider, more
// diverse panel. Both are operator-overridable via settings so a deployment
// can dial the token multiplier up or down without a code change.
const DEFAULT_PANEL_K = 4;
const HARD_MAX_PANEL_K = 8; // ceiling even an explicit panel can't exceed
// A panel of fewer than this many *successful* answers isn't worth a judge
// pass — with one survivor we just return it directly.
const SYNTHESIS_QUORUM = 2;
// Per-slot key-rotation budget: a slot tries at most this many keys of its
// pinned model before it's dropped. Small — a model with every key cooled down
// should fail fast, not stall the whole panel.
const MAX_SLOT_ATTEMPTS = 4;
// Judge dispatch walks the normal auto chain; give it room to fail over.
const MAX_JUDGE_ATTEMPTS = 6;
// Tool calls are actions, not independent prose. Running a whole Fusion panel
// for them is both unsafe (several models can propose the same side effect)
// and needlessly slow (one stalled provider holds Promise.allSettled open).
// Keep each sequential candidate bounded well below the provider's generous
// cold-start timeout; a slower candidate can still be reached through the
// normal ordered fallback list after this one is abandoned.
const DEFAULT_TOOL_CALL_TIMEOUT_MS = 12_000;
const MAX_TOOL_CALL_TIMEOUT_MS = 120_000;
// Judge time limits. Without them one slow judge model held the whole request
// for the provider's own first-byte window (max(chat timeout, 90s stall)) or
// buffered timeout (60-180s) on EVERY attempt, and a pinned judge spent all
// its attempts on keys of that one model. The client heard nothing meanwhile,
// so it gave up long before the best-of fallback could answer.
//  - first token: a streamed judge attempt that sends no chunk for this long
//    (before its first text, or between chunks) is abandoned.
//  - attempt: a buffered judge attempt must finish within this time.
//  - budget: the whole judge phase, all attempts together. When it is spent
//    before any judge text, the request answers with the best-of answer.
// Operator-overridable via settings, like the panel sizes above.
const DEFAULT_JUDGE_FIRST_TOKEN_MS = 30_000;
const DEFAULT_JUDGE_ATTEMPT_MS = 60_000;
const DEFAULT_JUDGE_BUDGET_MS = 90_000;
const MAX_JUDGE_TIMEOUT_MS = 600_000;

function intSetting(key: string, fallback: number): number {
  const raw = getSetting(key);
  if (!raw) return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function toolCallTimeoutMs(): number {
  return Math.min(
    intSetting('fusion_tool_timeout_ms', DEFAULT_TOOL_CALL_TIMEOUT_MS),
    MAX_TOOL_CALL_TIMEOUT_MS,
  );
}

/**
 * Give one tool-bearing panel candidate its own deadline while preserving the
 * caller's disconnect signal. The timer is cancelled as soon as the candidate
 * settles; aborting a request is deliberately scoped to this candidate so a
 * later fallback can still run.
 */
function withToolCallDeadline(options: CompletionOptions): { options: CompletionOptions; cancel: () => void } {
  const controller = new AbortController();
  const timeoutMs = toolCallTimeoutMs();
  const timer = setTimeout(() => {
    controller.abort(new Error(`fusion tool call timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();

  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  return {
    options: { ...options, signal },
    cancel: () => clearTimeout(timer),
  };
}

/** Time limits for one judge phase (see DEFAULT_JUDGE_* above). */
export interface JudgeLimits {
  /** Epoch ms after which no judge attempt may start or wait for a first token. */
  deadlineAt: number;
  firstTokenMs: number;
  attemptMs: number;
}

export function judgeLimits(now = Date.now()): JudgeLimits {
  const cap = (key: string, fallback: number) => Math.min(intSetting(key, fallback), MAX_JUDGE_TIMEOUT_MS);
  return {
    deadlineAt: now + cap('fusion_judge_budget_ms', DEFAULT_JUDGE_BUDGET_MS),
    firstTokenMs: cap('fusion_judge_first_token_ms', DEFAULT_JUDGE_FIRST_TOKEN_MS),
    attemptMs: cap('fusion_judge_attempt_ms', DEFAULT_JUDGE_ATTEMPT_MS),
  };
}

// A judge attempt abandoned by its own watchdog. 504 + "timeout" so the
// shared classifiers read it as an ordinary retryable timeout.
class JudgeTimeoutError extends Error {
  readonly status = 504;
  readonly judgeTimeout = true;
}

// Sentinel abort reason used exclusively when fusion reaches its quorum
// target and cancels slower in-flight panel stragglers (#2211). Keeps
// quorum cancellations distinct from tool-call timeouts and client aborts.
class QuorumCancelledError extends Error {
  constructor() {
    super('cancelled after quorum reached');
  }
}

/** The model's own network route and the key's proxy, as in the fallback loop:
 *  a "proxy only" model must never quietly go out direct. */
function onItsRoute<T>(route: RouteResult, call: () => T): T {
  return withModelEgress(route.egress, () => withKeyProxy(route.proxyUrl, call));
}

function isQuorumCancel(sig?: AbortSignal, err?: unknown): boolean {
  return sig?.reason instanceof QuorumCancelledError || err instanceof QuorumCancelledError;
}

/**
 * Watchdog for ONE judge attempt. `signal` (the caller's disconnect signal
 * plus this attempt's own abort) goes to the provider so a real upstream fetch
 * is canceled; `race` additionally stops waiting on the provider promise the
 * moment the watchdog fires, so an adapter that ignores the signal cannot hold
 * the judge phase open. `arm` (re)starts the timer.
 */
function newJudgeAttemptGuard(parent?: AbortSignal) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut: JudgeTimeoutError | null = null;
  let rejectTripped: (err: unknown) => void = () => {};
  const tripped = new Promise<never>((_, reject) => { rejectTripped = reject; });
  tripped.catch(() => { /* only observed through race() */ });
  const onParentAbort = () => rejectTripped(parent?.reason ?? new Error('aborted'));
  parent?.addEventListener('abort', onParentAbort, { once: true });
  return {
    signal: parent ? AbortSignal.any([parent, controller.signal]) : controller.signal,
    get timedOut() { return timedOut; },
    arm(ms: number, message: string) {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = new JudgeTimeoutError(message);
        controller.abort(timedOut);
        rejectTripped(timedOut);
      }, Math.max(1, ms));
      timer.unref?.();
    },
    race<T>(p: Promise<T>): Promise<T> {
      return Promise.race([p, tripped]);
    },
    dispose() {
      clearTimeout(timer);
      parent?.removeEventListener('abort', onParentAbort);
    },
  };
}

function panelDefaultK(): number {
  return Math.min(intSetting('fusion_default_k', DEFAULT_PANEL_K), panelMaxK());
}
function panelMaxK(): number {
  return Math.min(intSetting('fusion_max_k', HARD_MAX_PANEL_K), HARD_MAX_PANEL_K);
}

export const fusionConfigSchema = z.object({
  // Explicit panel: the exact model ids the client wants to fuse. Any unknown
  // / disabled ids are dropped (and reported in x_fusion) rather than failing
  // the whole request — a panel is robust to missing members by design.
  models: z.array(z.string().min(1)).optional(),
  // Auto-panel size when `models` is omitted. Clamped to [1, fusion_max_k].
  k: z.number().int().positive().optional(),
  // Quorum completion target (#2211): stop waiting and cancel remaining
  // in-flight panel members once this many successful answers have landed.
  // Clamped to [1, panel.length]. Omit → wait for all dispatched members.
  quorum: z.number().int().positive().optional(),
  // Judge/synthesizer model id. Omit → the top-ranked available model.
  judge: z.string().min(1).optional(),
  // 'synthesize' (default): one blended answer. 'best_of': skip the judge,
  // return the longest single panel answer (cheaper; no +1 judge call).
  strategy: z.enum(['synthesize', 'best_of']).optional(),
  // Attach the per-model panel answers + judge metadata under `x_fusion`.
  expose_panel: z.boolean().optional(),
});

export type FusionConfig = z.infer<typeof fusionConfigSchema>;

export function getFusionMaxK(): number {
  return panelMaxK();
}

// ── Saved fusion config (dashboard-managed default) ─────────────────────────
// Persisted in the settings table under `fusion_config`. A request's inline
// `fusion` field always overrides the saved default field-by-field, so the UI
// sets the baseline and any client can still tweak per call. `mode` is the
// "Both, user-toggleable" toggle: 'auto' picks a diverse panel off the
// Fallback Chain (ignoring `models`); 'explicit' uses the saved `models` list.
const SAVED_FUSION_KEY = 'fusion_config';

export const savedFusionConfigSchema = z.object({
  mode: z.enum(['auto', 'explicit']),
  models: z.array(z.string().min(1)).default([]),
  judge: z.string().min(1).nullable().default(null),
  k: z.number().int().positive(),
  quorum: z.number().int().positive().nullable().optional().default(null),
  strategy: z.enum(['synthesize', 'best_of']),
  expose_panel: z.boolean(),
});

export type SavedFusionConfig = z.infer<typeof savedFusionConfigSchema>;

function defaultSavedConfig(): SavedFusionConfig {
  return { mode: 'auto', models: [], judge: null, k: panelDefaultK(), quorum: null, strategy: 'synthesize', expose_panel: false };
}

export function getSavedFusionConfig(): SavedFusionConfig {
  const raw = getSetting(SAVED_FUSION_KEY);
  if (raw) {
    try {
      const parsed = savedFusionConfigSchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    } catch { /* corrupt setting → fall through to default */ }
  }
  return defaultSavedConfig();
}

export function setSavedFusionConfig(input: SavedFusionConfig): SavedFusionConfig {
  const maxK = panelMaxK();
  const normalized: SavedFusionConfig = {
    mode: input.mode,
    // De-dup the explicit panel and clamp to the operator cap.
    models: [...new Set(input.models)].slice(0, maxK),
    judge: input.judge && input.judge.trim() ? input.judge.trim() : null,
    k: Math.min(Math.max(input.k, 1), maxK),
    quorum: input.quorum != null ? Math.min(Math.max(input.quorum, 1), maxK) : null,
    strategy: input.strategy,
    expose_panel: input.expose_panel,
  };
  setSetting(SAVED_FUSION_KEY, JSON.stringify(normalized));
  return normalized;
}

export function pruneUnavailableSavedFusionConfig(): SavedFusionConfig {
  const raw = getSetting(SAVED_FUSION_KEY);
  if (!raw) return getSavedFusionConfig();

  const saved = getSavedFusionConfig();
  // A retirement upstream is reversible (#634), so it does not prune the id.
  const stillNamed = (id: string) => resolveFusionCandidate(id, { includeRetired: true }) != null;
  const models = saved.models.filter(stillNamed);
  const judge = saved.judge && stillNamed(saved.judge) ? saved.judge : null;

  if (models.length === saved.models.length && judge === saved.judge) return saved;

  return setSavedFusionConfig({
    ...saved,
    models,
    judge,
  });
}

/**
 * Merge a request's inline fusion config over the saved dashboard default.
 * Each field present on the request wins; otherwise the saved default applies.
 * An explicit panel only comes from the saved config when its mode is
 * 'explicit' — in 'auto' mode the saved `models` are ignored so the panel is
 * picked fresh off the Fallback Chain.
 */
export function resolveEffectiveConfig(req: FusionConfig): FusionConfig {
  const saved = getSavedFusionConfig();
  const models = (req.models && req.models.length > 0)
    ? req.models
    : (saved.mode === 'explicit' && saved.models.length > 0 ? saved.models : undefined);
  return {
    models,
    k: req.k ?? saved.k,
    quorum: req.quorum ?? saved.quorum ?? undefined,
    judge: req.judge ?? saved.judge ?? undefined,
    strategy: req.strategy ?? saved.strategy,
    expose_panel: req.expose_panel ?? saved.expose_panel,
  };
}

// One panel member's outcome.
interface PanelAnswer {
  modelDbId: number;
  platform: string;
  modelId: string;
  displayName: string;
  status: 'ok' | 'failed' | 'aborted';
  content?: string;
  // The model's own chain of thought, when its provider returns one. Absent
  // (not empty) for models that gave none.
  reasoning?: string;
  toolCalls?: ChatToolCall[];
  rawChoice?: ChatCompletionChoice;
  error?: string;
  failure?: CallFailure;
  usage?: TokenUsage;
}

// Why a model call produced no answer, so an all-failed panel can report the
// right status: a prompt too big for every model will never fit (413), a
// rate-limited panel may recover (429), anything else is an upstream failure.
type CallFailure = 'context_too_large' | 'rate_limited' | 'error';

interface CallOutcome {
  ok: boolean;
  aborted?: boolean;
  route?: RouteResult;
  text?: string;
  reasoning?: string;
  toolCalls?: ChatToolCall[];
  rawChoice?: ChatCompletionChoice;
  usage?: TokenUsage;
  error?: string;
  failure?: CallFailure;
}

// A message's reasoning, under either field name providers use. Undefined when
// there is none, so callers can spread it in without emitting empty fields.
function messageReasoning(message: ChatMessage | undefined): string | undefined {
  const r = message?.reasoning_content ?? (message as { reasoning?: unknown } | undefined)?.reasoning;
  return typeof r === 'string' && r.length > 0 ? r : undefined;
}

function classifyCallFailure(err: any): CallFailure {
  if (isContextTooLargeError(err)) return 'context_too_large';
  if (isRateLimitSignal(err) || isPaymentRequiredError(err) || isDailyQuotaExhaustedError(err)) return 'rate_limited';
  return 'error';
}

// A model too small for this request stays too small for it on every key, so
// once one attempt says so the call's failure is context_too_large for good.
function mergeCallFailure(current: CallFailure | undefined, next: CallFailure): CallFailure {
  return current === 'context_too_large' ? current : next;
}

// Too big for this model is a fact about the REQUEST, not the model's health,
// the same rule as recordRetryableFailure in lib/fallback-loop.ts: skip the
// model for this request and learn the ceiling the provider reported so the
// router sizes it out before the next oversized dispatch, but never cool it
// down or penalize it (#1479).
function noteContextTooLarge(route: RouteResult, err: any, skipModels: Set<number>): void {
  learnLimitFromError(route.modelDbId, err);
  learnContextWindowFromError(route.modelDbId, err);
  skipModels.add(route.modelDbId);
}

const ZERO_USAGE: TokenUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

function addUsage(a: TokenUsage, b: TokenUsage | undefined): TokenUsage {
  if (!b) return a;
  return {
    prompt_tokens: a.prompt_tokens + (b.prompt_tokens ?? 0),
    completion_tokens: a.completion_tokens + (b.completion_tokens ?? 0),
    total_tokens: a.total_tokens + (b.total_tokens ?? 0),
  };
}

/**
 * Run one model call with retry across keys/models, doing the same accounting
 * (request counts, token usage, success/penalty, cooldowns, request log) the
 * normal proxy path does — just tagged as fusion traffic. `getRoute` decides
 * WHICH model is tried: a pinned-model closure for a panel slot (never
 * substitutes), or the auto-router for the judge (falls over across the chain).
 */
// Exported for the attribution regression test: the panel/judge retry path is
// the fusion mirror of lib/fallback-loop.ts's recordRetryableFailure.
export async function runModelCall(
  getRoute: (skipKeys: Set<string>, skipModels: Set<number>) => RouteResult | null,
  messages: ChatMessage[],
  options: CompletionOptions,
  estimatedTokens: number,
  maxAttempts: number,
  // Why the call failed when no route was ever available. Defaults to
  // rate_limited (every key cooling down or over quota).
  noRouteFailure: () => CallFailure = () => 'rate_limited',
  // Judge mode: every attempt runs under the judge watchdog, the whole call
  // under the judge budget, and any failure moves on to the next route
  // instead of ending the call (the judge must never sink the request).
  judge?: JudgeLimits,
): Promise<CallOutcome> {
  // A panel slot whose key is busy is dropped, not queued: the others answer.
  const skipKeys = new Set<string>([NO_KEY_QUEUE]);
  const skipModels = new Set<number>();
  let lastError: string | undefined;
  let failure: CallFailure | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (!judge && isQuorumCancel(options.signal)) {
      return { ok: false, aborted: true, error: 'cancelled after quorum reached' };
    }
    if (judge) {
      if (options.signal?.aborted) break;
      if (Date.now() >= judge.deadlineAt) {
        lastError = lastError ?? 'judge time budget spent';
        failure = mergeCallFailure(failure, 'error');
        break;
      }
    }
    let route: RouteResult | null;
    try {
      route = getRoute(skipKeys, skipModels);
    } catch (err: any) {
      // routeRequest throws when the whole chain is exhausted (judge path).
      lastError = sanitizeProviderErrorMessage(err?.message);
      break;
    }
    if (!route) break;
    // A pinned panel slot keeps handing back its one model; once that model is
    // ruled out for this request there is nothing left to try.
    if (skipModels.has(route.modelDbId)) {
      route.release?.();
      break;
    }

    let routeReleased = false;
    const releaseRoute = () => {
      if (routeReleased) return;
      routeReleased = true;
      route.release?.();
    };
    const onQuorumAbort = () => {
      if (isQuorumCancel(options.signal)) {
        releaseRoute();
      }
    };
    if (!judge && options.signal) {
      if (options.signal.aborted) {
        onQuorumAbort();
        if (isQuorumCancel(options.signal)) {
          return { ok: false, aborted: true, error: 'cancelled after quorum reached' };
        }
      } else {
        options.signal.addEventListener('abort', onQuorumAbort, { once: true });
      }
    }

    const startedAt = Date.now();
    const guard = judge ? newJudgeAttemptGuard(options.signal) : null;
    try {
      const routeOpts: CompletionOptions = { ...options, contextBudget: routeOutputBudget(route, estimatedTokens) };
      let pending = onItsRoute(route, () => route.provider.chatCompletion(route.apiKey, messages, route.modelId, guard ? { ...routeOpts, signal: guard.signal } : routeOpts));
      if (guard && judge) {
        const waitMs = Math.min(judge.attemptMs, judge.deadlineAt - Date.now());
        guard.arm(waitMs, `fusion judge ${route.displayName}: no answer within ${Math.max(1, waitMs)}ms (judge timeout)`);
        pending = guard.race(pending);
      }
      const result = await pending;
      const choice = result.choices?.[0];
      const text = contentToString(choice?.message?.content ?? '');
      const toolCalls = choice?.message?.tool_calls;
      const hasToolCalls = Array.isArray(toolCalls) && toolCalls.length > 0;

      if (!text && !hasToolCalls && !judge && isQuorumCancel(options.signal)) {
        return { ok: false, aborted: true, error: 'cancelled after quorum reached' };
      }
      if (!text && !hasToolCalls) {
        // Empty completion — fail over like the main proxy path does.
        logRequest(route.platform, route.modelId, route.keyId, 'error', 0, 0, Date.now() - startedAt, 'empty completion (fusion)', null, FUSION_TAG, null, 'http');
        skipKeys.add(`${route.platform}:${route.modelId}:${route.keyId}`);
        setCooldown(route.platform, route.modelId, route.keyId, getCooldownDurationForLimit(route.platform, route.modelId, route.keyId, { rpd: route.rpdLimit, tpd: route.tpdLimit }));
        recordRateLimitHit(route.modelDbId);
        lastError = `empty completion from ${route.displayName}`;
        failure = mergeCallFailure(failure, 'error');
        continue;
      }

      const usage = result.usage ?? ZERO_USAGE;
      recordRequest(route.platform, route.modelId, route.keyId);
      recordTokens(route.platform, route.modelId, route.keyId, usage.total_tokens);
      recordSuccess(route.modelDbId);
      clearKeyStreaks(route.keyId);
      logRequest(route.platform, route.modelId, route.keyId, 'success', usage.prompt_tokens ?? 0, usage.completion_tokens ?? 0, Date.now() - startedAt, null, null, FUSION_TAG, null, 'http');
      return {
        ok: true,
        route,
        text,
        reasoning: messageReasoning(choice?.message),
        toolCalls: hasToolCalls ? toolCalls : undefined,
        rawChoice: hasToolCalls ? choice : undefined,
        usage,
      };
    } catch (caught: any) {
      // The judge watchdog fired: whatever the provider threw (or would
      // still throw) is a timeout of this route, and the model is too slow
      // for this request, so the next attempt moves to another model.
      const err = guard?.timedOut ?? caught;
      if (guard?.timedOut) skipModels.add(route.modelDbId);
      if (judge && isClientAbortError(err)) break;
      // Quorum cancelled this panel slot: do not log an upstream error, cool
      // down the key, or penalize the model for being slow (#2211).
      if (!judge && isQuorumCancel(options.signal, caught)) {
        return { ok: false, aborted: true, error: 'cancelled after quorum reached' };
      }
      const safe = sanitizeProviderErrorMessage(err?.message);
      // #1347: mirror the fallback loop — with provider-moment attribution on,
      // a 429/5xx/timeout/transport failure on a fusion panel slot is the
      // provider's bad minute, not model evidence: the key still cools down,
      // but the model's rate-limit penalty is skipped and the log row is
      // tagged so the stats cache excludes it.
      const attribution = failureAttributionFor(err);
      logRequest(route.platform, route.modelId, route.keyId, 'error', 0, 0, Date.now() - startedAt, safe, null, FUSION_TAG, null, 'http', attribution);
      lastError = safe;
      failure = mergeCallFailure(failure, classifyCallFailure(err));

      if (isContextTooLargeError(err)) {
        noteContextTooLarge(route, err, skipModels);
        continue;
      }
      if (isRetryableError(err)) {
        if ((isModelNotFoundError(err) && !isAccountScopedModelNotFound(err)) || (isModelAccessForbiddenError(err) && !isKeyScopedFailure(err))) skipModels.add(route.modelDbId);
        skipKeys.add(`${route.platform}:${route.modelId}:${route.keyId}`);
        // An adapter's own capability/allow-list rejection is request-specific,
        // not evidence that the key hit a rate limit.
        if (err?.providerRejection === 'request' || err?.providerRejection === 'model') {
          skipModels.add(route.modelDbId);
          continue;
        }
        // The fallback loop's own cooldown booking, so a failure costs the key
        // the same here as on any other surface: a suspended account or an
        // empty wallet benches the key on the platform's other models too,
        // a daily quota holds until its reset.
        applyCooldownForError(route, err, skipKeys);
        // #2271: an empty wallet or a suspended account is the KEY, not the
        // model: the key bench above is the whole answer, no model demotion.
        if (attribution !== 'provider_moment' && !isKeyScopedFailure(err)) recordRateLimitHit(route.modelDbId);
        continue;
      }
      // Non-retryable (auth, validation): this slot is done. The judge tries
      // another model instead, still within its attempt and time budget.
      if (judge) {
        skipModels.add(route.modelDbId);
        continue;
      }
      break;
    } finally {
      if (!judge && options.signal) {
        options.signal.removeEventListener('abort', onQuorumAbort);
      }
      guard?.dispose();
      // Panel slots run concurrently, so a leaked lease here would starve the
      // rest of the panel of its own keys' concurrency budget. The route object
      // stays usable as a data carrier after release.
      releaseRoute();
    }
  }

  if (failure == null) {
    failure = noRouteFailure();
    if (failure === 'context_too_large' && lastError == null) {
      lastError = `request (~${estimatedTokens} tokens) does not fit this model's context window`;
    }
  }
  return { ok: false, error: lastError ?? 'no available key for model', failure };
}

/**
 * Like runModelCall, but STREAMS the judge's answer so the client sees it
 * written live instead of waiting for the whole synthesis. Failover only works
 * before the first text (`started`): once we've forwarded text to the client we
 * can't cleanly switch models, so a mid-stream error returns the partial answer.
 * Usage is estimated (streaming rarely echoes a usage block).
 *
 * Every attempt runs under the judge watchdog (`limits`): an attempt that
 * sends no chunk within the first-token window, or goes quiet before its first
 * text, is abandoned and the next route is tried, all within the judge budget.
 * After text has started the budget no longer applies (the answer is being
 * written), but a stream that goes quiet for the same window ends there and
 * keeps its partial answer.
 */
async function runJudgeStreaming(
  getRoute: (skipKeys: Set<string>, skipModels: Set<number>) => RouteResult | null,
  messages: ChatMessage[],
  options: CompletionOptions,
  estimatedTokens: number,
  maxAttempts: number,
  cb: { onStart?: (r: { platform: string; model: string }) => void; onDelta?: (t: string) => void; onReasoningDelta?: (t: string) => void },
  limits: JudgeLimits,
): Promise<CallOutcome> {
  const skipKeys = new Set<string>([NO_KEY_QUEUE]);
  const skipModels = new Set<number>();
  let lastError: string | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (options.signal?.aborted) break;
    if (Date.now() >= limits.deadlineAt) {
      lastError = lastError ?? 'judge time budget spent';
      break;
    }
    let route: RouteResult | null;
    try { route = getRoute(skipKeys, skipModels); } catch (err: any) { lastError = sanitizeProviderErrorMessage(err?.message); break; }
    if (!route) break;
    // A route ruled out for this request is never retried (see runModelCall).
    if (skipModels.has(route.modelDbId)) {
      route.release?.();
      break;
    }

    const startedAt = Date.now();
    const guard = newJudgeAttemptGuard(options.signal);
    let text = '';
    // Reasoning that arrives before the first answer token is held, and only
    // released once the attempt starts answering (the same rule as the ordinary
    // streaming path in lib/inbound-chat.ts). An attempt that never answers
    // fails over to the next route, and its reasoning must not reach the client.
    let reasoning = '';
    let heldReasoning = '';
    let started = false;
    let iterator: AsyncIterator<unknown> | undefined;
    let finished = false;
    // Before the first text the wait is also capped by the judge budget;
    // after it, only the quiet window applies.
    const armWatchdog = () => {
      const window = started
        ? limits.firstTokenMs
        : Math.min(limits.firstTokenMs, limits.deadlineAt - Date.now());
      guard.arm(window, started
        ? `fusion judge ${route!.displayName}: stream stalled, no data for ${limits.firstTokenMs}ms (judge timeout)`
        : `fusion judge ${route!.displayName}: no first token within ${Math.max(1, window)}ms (judge timeout)`);
    };
    try {
      const routeOpts: CompletionOptions = { ...options, contextBudget: routeOutputBudget(route, estimatedTokens), signal: guard.signal };
      armWatchdog();
      iterator = route.provider.streamChatCompletion(route.apiKey, messages, route.modelId, routeOpts)[Symbol.asyncIterator]();
      while (true) {
        // The generator opens its connection on the first next().
        const step = await guard.race(onItsRoute(route, () => iterator!.next()));
        if (step.done) { finished = true; break; }
        const delta = (step.value as any)?.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta.length > 0) {
          if (!started) {
            started = true;
            cb.onStart?.({ platform: route.platform, model: route.modelId });
            // The attempt is now answering: release what it thought so far.
            if (heldReasoning) {
              reasoning = heldReasoning;
              heldReasoning = '';
              cb.onReasoningDelta?.(reasoning);
            }
          }
          text += delta;
          cb.onDelta?.(delta);
        }
        const deltaReasoning = (step.value as any)?.choices?.[0]?.delta?.reasoning_content ?? (step.value as any)?.choices?.[0]?.delta?.reasoning;
        if (typeof deltaReasoning === 'string' && deltaReasoning.length > 0) {
          if (started) {
            reasoning += deltaReasoning;
            cb.onReasoningDelta?.(deltaReasoning);
          } else {
            heldReasoning += deltaReasoning;
          }
        }
        // Any chunk (reasoning included) shows the model is alive.
        armWatchdog();
      }
      if (!text) {
        logRequest(route.platform, route.modelId, route.keyId, 'error', 0, 0, Date.now() - startedAt, 'empty completion (fusion judge)', null, FUSION_TAG, null, 'http');
        skipKeys.add(`${route.platform}:${route.modelId}:${route.keyId}`);
        setCooldown(route.platform, route.modelId, route.keyId, getCooldownDurationForLimit(route.platform, route.modelId, route.keyId, { rpd: route.rpdLimit, tpd: route.tpdLimit }));
        recordRateLimitHit(route.modelDbId);
        lastError = `empty judge completion from ${route.displayName}`;
        continue;
      }
      const out = Math.ceil(text.length / 4);
      const usage: TokenUsage = { prompt_tokens: estimatedTokens, completion_tokens: out, total_tokens: estimatedTokens + out };
      recordRequest(route.platform, route.modelId, route.keyId);
      recordTokens(route.platform, route.modelId, route.keyId, usage.total_tokens);
      recordSuccess(route.modelDbId);
      clearKeyStreaks(route.keyId);
      logRequest(route.platform, route.modelId, route.keyId, 'success', estimatedTokens, out, Date.now() - startedAt, null, null, FUSION_TAG, null, 'http');
      return { ok: true, route, text, ...(reasoning ? { reasoning } : {}), usage };
    } catch (caught: any) {
      // A fired watchdog is this route's timeout, whatever the provider threw.
      const err = guard.timedOut ?? caught;
      const safe = sanitizeProviderErrorMessage(err?.message);
      // #1347: same attribution as the panel path above.
      const attribution = failureAttributionFor(err);
      logRequest(route.platform, route.modelId, route.keyId, 'error', 0, 0, Date.now() - startedAt, safe, null, FUSION_TAG, null, 'http', attribution);
      lastError = safe;
      // Already streamed bytes — can't fail over without duplicating output.
      // Keep whatever the client already received.
      if (started) {
        if (text) {
          const out = Math.ceil(text.length / 4);
          return { ok: true, route, text, ...(reasoning ? { reasoning } : {}), usage: { prompt_tokens: estimatedTokens, completion_tokens: out, total_tokens: estimatedTokens + out } };
        }
        break;
      }
      if (isClientAbortError(err)) break;
      // Too slow for this request: the next attempt moves to another model.
      if (guard.timedOut) skipModels.add(route.modelDbId);
      if (isContextTooLargeError(err)) {
        noteContextTooLarge(route, err, skipModels);
        continue;
      }
      if (isRetryableError(err)) {
        if ((isModelNotFoundError(err) && !isAccountScopedModelNotFound(err)) || (isModelAccessForbiddenError(err) && !isKeyScopedFailure(err))) skipModels.add(route.modelDbId);
        skipKeys.add(`${route.platform}:${route.modelId}:${route.keyId}`);
        if (err?.providerRejection === 'request' || err?.providerRejection === 'model') {
          skipModels.add(route.modelDbId);
          continue;
        }
        // Same cooldown booking as the non-stream path above.
        applyCooldownForError(route, err, skipKeys);
        if (attribution !== 'provider_moment' && !isKeyScopedFailure(err)) recordRateLimitHit(route.modelDbId);
        continue;
      }
      // Non-retryable on this model: try another one, as the buffered judge does.
      skipModels.add(route.modelDbId);
      continue;
    } finally {
      guard.dispose();
      // An abandoned stream: stop the generator. Not awaited, because a
      // provider that ignores the abort may never settle its pending read.
      if (iterator && !finished) void iterator.return?.(undefined)?.catch(() => {});
      route.release?.();
    }
  }
  return { ok: false, error: lastError ?? 'no available key for judge' };
}

/**
 * Collapse a provider-specific model id to its rough model FAMILY: drop the
 * provider prefix (everything up to the last '/') and any ':tag'/':free' suffix,
 * so e.g. `qwen/qwen3-coder:free` and `qwen3-coder:480b` map to one family.
 * Deliberately a SIMPLE heuristic, not a maintained alias map — cross-provider
 * id naming drifts constantly, so we only want a good-enough signal to avoid
 * stacking the panel with the same model served under two providers.
 */
export function familyKey(modelId: string): string {
  return modelId.toLowerCase().replace(/^.*\//, '').replace(/:.*$/, '');
}

/**
 * Order a strategy-sorted servable chain for panel diversity along TWO axes:
 * provider (platform) AND model family. Fusion's value comes from genuinely
 * DIFFERENT perspectives (issue #326 spike: a panel only beats the best single
 * model when its members actually disagree); the same model family served by
 * two providers is platform-distinct but perspective-redundant — one viewpoint
 * filling two slots.
 *
 * Two stable passes, each preserving the routing-strategy order it's handed:
 *  1. Provider-first (the existing invariant): one model per distinct platform
 *     before doubling up, so the panel spans different backends / failure
 *     domains.
 *  2. Family-dedup: within that provider-diverse order, demote any model whose
 *     family already appeared — a fresh family takes the slot first, and the
 *     redundant copy sinks to the refill tail rather than being dropped.
 * Pure function of its input (unit-tested directly).
 */
export function diversifyChain(ordered: FusionCandidate[]): FusionCandidate[] {
  // Pass 1 — provider diversity first, strategy order within.
  const seenPlatform = new Set<string>();
  const platformFirst: FusionCandidate[] = [];
  const platformRest: FusionCandidate[] = [];
  for (const c of ordered) {
    if (seenPlatform.has(c.platform)) platformRest.push(c);
    else { seenPlatform.add(c.platform); platformFirst.push(c); }
  }
  // Pass 2 — demote same-family duplicates so a fresh perspective wins the slot.
  const seenFamily = new Set<string>();
  const fresh: FusionCandidate[] = [];
  const dupFamily: FusionCandidate[] = [];
  for (const c of [...platformFirst, ...platformRest]) {
    const fam = familyKey(c.modelId);
    if (seenFamily.has(fam)) dupFamily.push(c);
    else { seenFamily.add(fam); fresh.push(c); }
  }
  return [...fresh, ...dupFamily];
}

/**
 * Build the panel plus a refill queue:
 *  - `panel`    — the K models to run first (explicit list, or provider-diverse
 *                 picks off the strategy-sorted chain).
 *  - `overflow` — the next servable models from the chain, used to refill a slot
 *                 when a panel model fails outright (auto mode only; an explicit
 *                 panel is run as-is with no substitution).
 * Diversity = distinct provider AND model family first (see diversifyChain), so
 * both the panel and its refills span genuinely different perspectives before
 * doubling up on either axis.
 */
export function selectPanel(config: FusionConfig, requirements: { requireTools?: boolean; requireVision?: boolean; estimatedTokens: number }): { panel: FusionCandidate[]; overflow: FusionCandidate[]; dropped: string[] } {
  const maxK = panelMaxK();

  if (config.models && config.models.length > 0) {
    const panel: FusionCandidate[] = [];
    const dropped: string[] = [];
    const seen = new Set<number>();
    for (const id of config.models) {
      if (panel.length >= maxK) { dropped.push(`${id} (over cap of ${maxK})`); continue; }
      const cand = resolveFusionCandidate(id);
      if (!cand) { dropped.push(`${id} (unknown or disabled)`); continue; }
      if (requirements.requireTools && !cand.supportsTools) { dropped.push(`${id} (no tool-calling support)`); continue; }
      if (requirements.requireVision && !cand.supportsVision) { dropped.push(`${id} (no vision support)`); continue; }
      if (seen.has(cand.modelDbId)) continue; // de-dup repeats
      seen.add(cand.modelDbId);
      panel.push(cand);
    }
    // Explicit panel: the user named exact models, so don't substitute others.
    return { panel, overflow: [], dropped };
  }

  const k = Math.min(Math.max(config.k ?? panelDefaultK(), 1), maxK);
  // Size-aware: the chain excludes models that cannot hold a prompt this large,
  // so a too-small model never claims a slot it is guaranteed to fail.
  const ordered = getOrderedFusionChain(requirements.estimatedTokens)
    .filter(c => !requirements.requireTools || c.supportsTools)
    .filter(c => !requirements.requireVision || c.supportsVision);

  // Diversity-first ordering of the whole servable chain along provider AND
  // model family (see diversifyChain). The first K are the panel; the rest are
  // refill candidates that stay as diverse as possible.
  const full = diversifyChain(ordered);

  const panel = full.slice(0, k);
  // Cap refills so a run of failures can't sweep the entire catalog: try at most
  // K extra models (≤ 2K dispatches total).
  const overflow = full.slice(k, k * 2);
  return { panel, overflow, dropped: [] };
}

// Synthesis judge instructions. Anonymized "Response N" so the judge weighs
// content, not model reputation; told to produce the final answer directly with
// no meta-commentary about merging.
const JUDGE_SYSTEM_PROMPT =
  'You are the final author of a single answer. Several AI assistants each independently answered the user\'s most recent message; their answers are provided below, anonymized as "Response 1", "Response 2", etc. ' +
  'IMPORTANT: the user will NEVER see any of those individual responses — they only ever see what you write — so your answer must be COMPLETE and fully STAND-ALONE on its own. ' +
  'Take the best parts of every response, combine the correct and most useful ideas into one coherent whole, resolve any contradictions by reasoning about which is actually right (do not just average or list options), and fill in anything they all missed. ' +
  'Then REWRITE it all from scratch, in your own words, as one clear, well-structured, self-contained answer that makes complete sense by itself. ' +
  'Do not mention that other answers exist, do not refer to "Response 1/2/3", do not compare the responses, and do not describe your process — just deliver the final, authoritative answer directly to the user.';

export function buildJudgeMessages(original: ChatMessage[], answers: PanelAnswer[], stripImages = false): ChatMessage[] {
  const ok = answers.filter(a => a.status === 'ok' && a.content);
  const panelBlock = ok
    .map((a, i) => `--- Response ${i + 1} ---\n${a.content}`)
    .join('\n\n');

  // Keep the full original conversation for context, then append the candidate
  // answers + synthesis instruction as a final user turn. The judge system
  // prompt leads so it frames everything that follows.
  return [
    { role: 'system', content: JUDGE_SYSTEM_PROMPT },
    ...(stripImages ? stripImagesFromMessages(original) : original),
    {
      role: 'user',
      content:
        `Here are ${ok.length} independent answers to my most recent message:\n\n${panelBlock}\n\n` +
        'Take the best parts of these, then rewrite one complete, self-contained answer to my most recent message in your own words. ' +
        'I will only see your answer — not these — so do not reference them.',
    },
  ];
}

export interface FusionResult {
  response: ChatCompletionResponse & { x_fusion?: unknown };
  routedVia: string; // for the X-Routed-Via header
}

/**
 * Orchestrate a fusion request end to end: select the panel, fan out in
 * parallel, then synthesize survivors with a judge (or best-of). Throws a
 * FusionError when nothing usable comes back so the route can map it to an
 * HTTP status.
 */
export class FusionError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function contextTooLargeError(estimatedTokens: number, trail = ''): FusionError {
  return new FusionError(
    `fusion: the request (~${estimatedTokens} tokens) is too large for every panel model's context window or token limit. ` +
      'Retrying will not help: reduce the prompt/history size, or send it to a larger-context model instead of fusion.' +
      trail,
    413,
    'context_length_exceeded',
  );
}

/**
 * The error for a panel with no survivors, chosen from why each slot failed
 * (the same ladder as exhaustedRetryError in lib/fallback-loop.ts):
 *   - every slot too small for the prompt → 413: it can never fit, and a 429
 *     here sent agent clients into a retry loop on a request that cannot
 *     succeed (#1479);
 *   - any slot rate-limited → 429: that model may answer once it recovers;
 *   - otherwise (timeouts, 5xx, bad responses) → 502: the upstreams failed.
 */
function emptyPanelError(answers: PanelAnswer[], estimatedTokens: number): FusionError {
  const failures = answers.map(a => a.failure ?? 'error');
  const trail = ` Panel: ${answers.map(a => `${a.modelId} (${truncateReason(a.error)})`).join('; ')}.`;
  if (failures.length > 0 && failures.every(f => f === 'context_too_large')) {
    return contextTooLargeError(estimatedTokens, trail);
  }
  if (failures.includes('rate_limited')) {
    return new FusionError(
      'fusion: every panel model failed or was rate-limited. Try again shortly or pick different `fusion.models`.' + trail,
      429,
    );
  }
  return new FusionError(
    'fusion: every panel model failed upstream. Try again or pick different `fusion.models`.' + trail,
    502,
  );
}

function truncateReason(reason: string | undefined): string {
  const text = reason ?? 'failed';
  return text.length > 200 ? `${text.slice(0, 197)}...` : text;
}

// Progress hooks for a streaming fusion request. Fired as each panel slot
// settles and when the judge succeeds, so a client (the Playground) can show the
// panel answers arriving and the judge kicking in before the final answer.
export interface FusionHooks {
  onPanel?: (a: { platform: string; model: string; status: 'ok' | 'failed' | 'aborted'; content?: string; tool_calls?: ChatToolCall[]; error?: string }) => void;
  onJudge?: (j: { platform: string; model: string }) => void;
  // When set, the judge STREAMS: onJudge fires at the first token (so the trace
  // shows the judge model) and onJudgeDelta fires for each token, so the final
  // answer is written live instead of appearing all at once after the wait.
  onJudgeDelta?: (text: string) => void;
  // Fires with the judge's reasoning once the judge starts answering; never for
  // an attempt that fails over without an answer.
  onJudgeReasoningDelta?: (text: string) => void;
}

export async function runFusion(params: {
  messages: ChatMessage[];
  config: FusionConfig;
  options: CompletionOptions;
  estimatedTokens: number;
  hooks?: FusionHooks;
  vision?: boolean;
}): Promise<FusionResult> {
  const { messages, options, estimatedTokens, hooks, vision = false } = params;
  // Apply the dashboard-saved default; the request's inline fusion field (if
  // any) has already-merged precedence field-by-field.
  const config = resolveEffectiveConfig(params.config);
  const strategy = config.strategy ?? 'synthesize';

  const requireTools = (options.tools?.length ?? 0) > 0;
  const requiresToolCall = options.tool_choice === 'required'
    || (typeof options.tool_choice === 'object' && options.tool_choice !== null);
  const requiredToolName = typeof options.tool_choice === 'object'
    ? options.tool_choice.function.name
    : undefined;
  // `tool_choice=auto` (or an omitted choice) still allows a model to emit a
  // structured call. Continue past a prose-only candidate so a later capable
  // model gets a chance; `none` is the explicit opt-out and may stop at prose.
  const acceptsToolCall = options.tool_choice !== 'none';
  const { panel, overflow, dropped } = selectPanel(config, { requireTools, requireVision: vision, estimatedTokens });
  if (panel.length === 0) {
    // The auto-panel drops models whose context window or TPM ceiling cannot
    // hold the prompt. When that is the only reason the panel is empty, the
    // request can never be served as sent: say so with a 413 instead of
    // pointing the user at their model setup.
    if (selectPanel(config, { requireTools, requireVision: vision, estimatedTokens: 1 }).panel.length > 0) {
      throw contextTooLargeError(estimatedTokens);
    }
    const hint = vision
      ? 'No vision-capable model is servable for the panel. Enable a vision model in the Fallback Chain or pass `fusion.models` with vision-capable model ids.'
      : 'Provide `fusion.models` with enabled model ids, or enable models in the Fallback Chain.';
    throw new FusionError(
      `fusion: no usable models for the panel. ${hint}`,
      400,
    );
  }

  // Dispatch ONE panel slot: hard-pinned to its model, rotating only that
  // model's keys (so a key 429 doesn't collapse the slot onto a duplicate
  // backend — issue #326). Returns its answer and fires onPanel the moment it
  // settles so a streaming client sees answers arrive one by one.
  const runSlot = (cand: FusionCandidate, slotOptions: CompletionOptions = options, emitHook = true): Promise<PanelAnswer> =>
    runModelCall(
      (skipKeys) => routePinnedModel(cand.modelDbId, estimatedTokens, skipKeys),
      messages, slotOptions, estimatedTokens, MAX_SLOT_ATTEMPTS,
      () => pinnedModelFitsRequestSize(cand.modelDbId, estimatedTokens) ? 'rate_limited' : 'context_too_large',
    ).then((outcome): PanelAnswer => {
      if (outcome.aborted) {
        return {
          modelDbId: cand.modelDbId,
          platform: cand.platform,
          modelId: cand.modelId,
          displayName: cand.displayName,
          status: 'aborted',
          error: 'cancelled after quorum reached',
        };
      }
      const returnedToolCalls = outcome.toolCalls;
      const forbiddenToolCall = options.tool_choice === 'none' && !!returnedToolCalls?.length;
      const wrongNamedTool = !!requiredToolName
        && !!returnedToolCalls?.length
        && returnedToolCalls.some(tc => tc.function?.name !== requiredToolName);
      const answer: PanelAnswer = outcome.ok && !wrongNamedTool && !forbiddenToolCall
        ? {
            modelDbId: cand.modelDbId,
            platform: cand.platform,
            modelId: cand.modelId,
            displayName: cand.displayName,
            status: 'ok',
            content: outcome.text,
            ...(outcome.reasoning ? { reasoning: outcome.reasoning } : {}),
            toolCalls: outcome.toolCalls,
            rawChoice: outcome.rawChoice,
            usage: outcome.usage,
          }
        : {
            modelDbId: cand.modelDbId,
            platform: cand.platform,
            modelId: cand.modelId,
            displayName: cand.displayName,
            status: 'failed',
            error: wrongNamedTool
              ? `provider returned a tool call other than required function '${requiredToolName}'`
              : forbiddenToolCall
              ? 'provider returned a tool call despite tool_choice=none'
              : outcome.error,
            failure: outcome.ok ? 'error' : outcome.failure,
          };
      if (emitHook) {
        hooks?.onPanel?.({ platform: answer.platform, model: answer.modelId, status: answer.status, content: answer.content, tool_calls: answer.toolCalls, error: answer.error });
      }
      return answer;
    });

  // Run the panel in waves, REFILLING failed slots from the fallback chain:
  // we aim for `target` successful answers. Wave 1 is the K-model panel; if some
  // fail (a model 429s/413s/aborts), the next wave pulls that many more models
  // from `overflow` (the next servable models in your chain). A slot is never
  // substituted mid-model — we move to a DIFFERENT chain model — so diversity
  // holds while transient failures don't shrink the panel. Bounded by the
  // candidate pool (≤ 2K dispatches), so it can't sweep the whole catalog.
  //
  // When `config.quorum` is set below `panel.length` (#2211), all panel members
  // still launch in parallel, but the moment `quorumTarget` usable answers land
  // we abort remaining in-flight stragglers and proceed directly to synthesis.
  const target = panel.length;
  const quorumTarget = config.quorum != null
    ? Math.min(Math.max(config.quorum, 1), panel.length)
    : panel.length;
  const candidates = [...panel, ...overflow];
  const answers: PanelAnswer[] = [];
  let okCount = 0;
  let cursor = 0;
  if (requireTools) {
    // Tool calls are not safely mergeable: the client may execute the returned
    // action, so asking several models in parallel can produce duplicate or
    // contradictory side effects. Walk the ordered candidates one at a time,
    // stopping at the first structured call (or the target number of prose
    // survivors when the model declines to call). Each candidate gets a bounded signal so a slow
    // provider cannot hold the Responses stream open for its full 180s
    // cold-start budget. This also makes fallback deterministic and releases
    // the provider lease before the next candidate starts.
    while (cursor < candidates.length) {
      const cand = candidates[cursor++];
      const deadline = withToolCallDeadline(options);
      let answer: PanelAnswer;
      try {
        answer = await runSlot(cand, deadline.options);
      } finally {
        deadline.cancel();
      }
      answers.push(answer);
      const usable = answer.status === 'ok' && (answer.content || (answer.toolCalls?.length ?? 0) > 0);
      if (usable) {
        okCount++;
        if (answer.toolCalls?.length && acceptsToolCall) break;
        if (!acceptsToolCall || (!requiresToolCall && okCount >= target)) break;
      }
    }
  } else if (quorumTarget < panel.length) {
    const quorumController = new AbortController();
    const quorumSignal = options.signal
      ? AbortSignal.any([options.signal, quorumController.signal])
      : quorumController.signal;
    const quorumSlotOptions: CompletionOptions = { ...options, signal: quorumSignal };

    await new Promise<void>((resolveQuorum) => {
      const inFlight = new Map<number, FusionCandidate>();
      let nextSlotId = 0;
      let done = false;

      const finish = () => {
        if (done) return;
        done = true;
        resolveQuorum();
      };

      const launch = (cand: FusionCandidate) => {
        const slotId = nextSlotId++;
        inFlight.set(slotId, cand);
        void runSlot(cand, quorumSlotOptions, false).then(
          (answer) => {
            if (done) return;
            inFlight.delete(slotId);
            answers.push(answer);
            hooks?.onPanel?.({ platform: answer.platform, model: answer.modelId, status: answer.status, content: answer.content, tool_calls: answer.toolCalls, error: answer.error });
            const usable = answer.status === 'ok' && (answer.content || (answer.toolCalls?.length ?? 0) > 0);
            if (usable) {
              okCount++;
              if (okCount >= quorumTarget) {
                quorumController.abort(new QuorumCancelledError());
                for (const pendingCand of inFlight.values()) {
                  const abortedAnswer: PanelAnswer = {
                    modelDbId: pendingCand.modelDbId,
                    platform: pendingCand.platform,
                    modelId: pendingCand.modelId,
                    displayName: pendingCand.displayName,
                    status: 'aborted',
                    error: 'cancelled after quorum reached',
                  };
                  answers.push(abortedAnswer);
                  hooks?.onPanel?.({ platform: abortedAnswer.platform, model: abortedAnswer.modelId, status: 'aborted', error: abortedAnswer.error });
                }
                inFlight.clear();
                finish();
                return;
              }
            } else if (!options.signal?.aborted && okCount + inFlight.size < target && cursor < candidates.length) {
              // Refill failed slots from overflow so a slow straggler cannot
              // defeat quorum when another panel member fails fast.
              launch(candidates[cursor++]);
            }
            if (inFlight.size === 0) finish();
          },
          (reason) => {
            if (done) return;
            inFlight.delete(slotId);
            const failedAnswer: PanelAnswer = {
              modelDbId: cand.modelDbId,
              platform: cand.platform,
              modelId: cand.modelId,
              displayName: cand.displayName,
              status: 'failed',
              error: sanitizeProviderErrorMessage(reason?.message),
              failure: 'error',
            };
            answers.push(failedAnswer);
            hooks?.onPanel?.({ platform: failedAnswer.platform, model: failedAnswer.modelId, status: 'failed', error: failedAnswer.error });
            if (!options.signal?.aborted && okCount + inFlight.size < target && cursor < candidates.length) {
              launch(candidates[cursor++]);
            }
            if (inFlight.size === 0) finish();
          },
        );
      };

      const initialWave = candidates.slice(0, panel.length);
      cursor = initialWave.length;
      for (const cand of initialWave) launch(cand);
      if (inFlight.size === 0) finish();
    });
  } else {
    while (okCount < target && cursor < candidates.length) {
      const wave = candidates.slice(cursor, cursor + (target - okCount));
      cursor += wave.length;
      const settled = await Promise.allSettled(wave.map(cand => runSlot(cand)));
      settled.forEach((s, i) => {
        const a: PanelAnswer = s.status === 'fulfilled'
          ? s.value
          : { modelDbId: wave[i].modelDbId, platform: wave[i].platform, modelId: wave[i].modelId, displayName: wave[i].displayName, status: 'failed', error: sanitizeProviderErrorMessage((s as PromiseRejectedResult).reason?.message), failure: 'error' };
        answers.push(a);
        if (a.status === 'ok' && (a.content || (a.toolCalls?.length ?? 0) > 0)) okCount++;
      });
    }
  }

  const survivors = answers.filter(a => a.status === 'ok' && (a.content || (a.toolCalls?.length ?? 0) > 0));
  let totalUsage: TokenUsage = { ...ZERO_USAGE };
  for (const a of survivors) totalUsage = addUsage(totalUsage, a.usage);

  if (survivors.length === 0) throw emptyPanelError(answers, estimatedTokens);

  // Tool calls are actions, not prose. They cannot be safely synthesized across
  // models, so the first panel survivor that returned structured tool_calls
  // wins and the judge is skipped.
  const toolCallWinner = survivors.find(a => (a.toolCalls?.length ?? 0) > 0 && a.rawChoice);
  if (toolCallWinner) {
    const choice: ChatCompletionChoice = {
      index: 0,
      message: toolCallWinner.rawChoice!.message,
      finish_reason: 'tool_calls',
    };
    const response: ChatCompletionResponse & { x_fusion?: unknown; _fusion?: unknown } = {
      id: `fusion-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: FUSION_MODEL_ID,
      choices: [choice],
      usage: totalUsage,
    };
    const winner = { platform: toolCallWinner.platform, model: toolCallWinner.modelId };
    response._fusion = {
      panel: survivors.map(a => ({ platform: a.platform, model: a.modelId })),
      judge: null,
      synthesized: false,
      tool_call_winner: winner,
    };

    if (config.expose_panel) {
      response.x_fusion = {
        strategy,
        synthesized: false,
        judge: null,
        panel_requested: panel.map(p => p.modelId),
        dropped,
        tool_call_winner: winner,
        panel: answers.map(a => ({
          model: a.modelId,
          platform: a.platform,
          status: a.status,
          ...(a.status === 'ok'
            ? { content: a.content, tool_calls: a.toolCalls }
            : { error: a.error }),
        })),
      };
    }

    return {
      response,
      routedVia: `fusion(${survivors.map(a => a.modelId).join('+')} -> tool_call:${toolCallWinner.modelId})`,
    };
  }

  if (requiresToolCall) {
    // `tool_choice=required` (or a named function choice) is a contract with
    // the caller. Returning prose after every candidate ignored that contract
    // would leave an agent waiting for a tool result that can never arrive.
    throw new FusionError(
      'fusion: no panel model returned the required tool call. Try again or pick a tool-capable `fusion.models` entry.',
      502,
    );
  }

  const textSurvivors = survivors.filter(a => a.content);

  // Decide the final answer.
  let finalText: string;
  // The judge's reasoning, only when a judge wrote the answer: best-of answers
  // are a panel member's text, so no judge reasoning applies to them.
  let finalReasoning: string | undefined;
  let judgeModelLabel: string | null = null;
  let judgeRoute: { platform: string; model: string } | null = null;
  let synthesized = false;
  let judgeError: string | undefined;

  if (textSurvivors.length < SYNTHESIS_QUORUM || strategy === 'best_of') {
    // One survivor, or best-of requested: return the strongest single answer
    // (longest as a cheap proxy for completeness) — no judge call.
    finalText = textSurvivors.slice().sort((a, b) => (b.content!.length - a.content!.length))[0].content!;
  } else {
    const judgeMessages = buildJudgeMessages(messages, textSurvivors, vision);
    // The judge prompt carries every panel answer, so its input is much larger
    // than the original — size the routing estimate accordingly.
    const judgeEstimate = estimatedTokens + textSurvivors.reduce((n, a) => n + Math.ceil((a.content?.length ?? 0) / 4), 0);
    const judgeOptions: CompletionOptions = requireTools
      ? { ...options, tools: undefined, tool_choice: undefined, parallel_tool_calls: undefined }
      : options;

    // The judge walks the normal fallback chain. A pinned judge (`judge` in
    // the config) goes first, once: if it fails for any reason (timeout,
    // error, no free key, empty answer) the chain takes over without it, so a
    // dead or slow pinned judge never costs the synthesis.
    const pinnedJudge = config.judge ? resolveFusionCandidate(config.judge) : null;
    let pinnedJudgeTried = false;
    const getJudgeRoute = (skipKeys: Set<string>, skipModels: Set<number>): RouteResult | null => {
      if (pinnedJudge && !pinnedJudgeTried) {
        pinnedJudgeTried = true;
        const pinned = routePinnedModel(pinnedJudge.modelDbId, judgeEstimate, skipKeys);
        if (pinned) return pinned;
      }
      const skip = new Set(skipModels);
      if (pinnedJudge) skip.add(pinnedJudge.modelDbId);
      return routeRequest(
        judgeEstimate, skipKeys.size ? skipKeys : undefined, undefined, false, false,
        skip.size ? skip : undefined, undefined,
        // The judge writes the final answer the client receives, so a
        // structured-output request must not land it on a platform whose
        // policy drops response_format (kilo) — the schema would never even
        // reach the model. Mirrors the non-fusion routing (#516).
        options.response_format !== undefined,
      );
    };

    // Stream the judge when the caller wants live tokens (Playground); otherwise
    // a single buffered call (plain API clients hitting fusion non-streaming).
    // Both run under the judge time limits, and neither may fail the request:
    // whatever goes wrong, the best-of answer below is the floor.
    const limits = judgeLimits();
    let streamedJudgeText = '';
    let streamedJudgeReasoning = '';
    let judge: CallOutcome;
    try {
      judge = hooks?.onJudgeDelta
        ? await runJudgeStreaming(getJudgeRoute, judgeMessages, judgeOptions, judgeEstimate, MAX_JUDGE_ATTEMPTS, {
            // Surface the judge model the moment it starts emitting, so the trace
            // shows it while the answer is still streaming.
            onStart: (r) => { judgeRoute = r; judgeModelLabel = `${r.platform}/${r.model}`; hooks.onJudge?.(r); },
            onDelta: (delta) => { streamedJudgeText += delta; hooks.onJudgeDelta!(delta); },
            onReasoningDelta: (delta) => { streamedJudgeReasoning += delta; hooks.onJudgeReasoningDelta?.(delta); },
          }, limits)
        : await runModelCall(getJudgeRoute, judgeMessages, judgeOptions, judgeEstimate, MAX_JUDGE_ATTEMPTS, undefined, limits);
    } catch (err: any) {
      // Text already on the wire stays the answer; otherwise best-of.
      judge = streamedJudgeText
        ? { ok: true, text: streamedJudgeText, ...(streamedJudgeReasoning ? { reasoning: streamedJudgeReasoning } : {}) }
        : { ok: false, error: sanitizeProviderErrorMessage(err?.message) };
    }

    if (judge.ok && judge.text) {
      finalText = judge.text;
      finalReasoning = judge.reasoning;
      synthesized = true;
      // For the streaming path judgeRoute was set in onStart; set it here for the
      // buffered path (and as a fallback).
      if (!judgeRoute && judge.route) judgeRoute = { platform: judge.route.platform, model: judge.route.modelId };
      judgeModelLabel = judgeRoute ? `${judgeRoute.platform}/${judgeRoute.model}` : null;
      if (!hooks?.onJudgeDelta && judgeRoute) hooks?.onJudge?.(judgeRoute);
      totalUsage = addUsage(totalUsage, judge.usage);
    } else {
      // Judge failed → best-of fallback rather than erroring the whole request.
      finalText = textSurvivors.slice().sort((a, b) => (b.content!.length - a.content!.length))[0].content!;
      judgeError = judge.error ?? 'judge failed';
    }
  }

  const routedModels = textSurvivors.map(a => a.modelId);
  const routedVia = `fusion(${routedModels.join('+')}${synthesized && judgeModelLabel ? ` -> ${judgeModelLabel}` : ''})`;

  const response: ChatCompletionResponse & { x_fusion?: unknown; _fusion?: unknown } = {
    id: `fusion-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: FUSION_MODEL_ID,
    choices: [{
      index: 0,
      message: { role: 'assistant', content: finalText, ...(finalReasoning ? { reasoning_content: finalReasoning } : {}) },
      finish_reason: 'stop',
    }],
    usage: totalUsage,
  };

  // Lightweight, always-on routing summary so a client (e.g. the Playground
  // footer) can show exactly which panel models replied and which judge
  // synthesized — without the heavier per-answer `x_fusion` payload.
  response._fusion = {
    panel: survivors.map(a => ({ platform: a.platform, model: a.modelId })),
    judge: synthesized ? judgeRoute : null,
    synthesized,
  };

  if (config.expose_panel) {
    response.x_fusion = {
      strategy,
      synthesized,
      judge: judgeModelLabel,
      ...(!requireTools && config.quorum != null ? { quorum: quorumTarget } : {}),
      // Why the answer is best-of although synthesis was asked for.
      ...(judgeError ? { judge_error: truncateReason(judgeError) } : {}),
      panel_requested: panel.map(p => p.modelId),
      dropped,
      panel: answers.map(a => ({
        model: a.modelId,
        platform: a.platform,
        status: a.status,
        ...(a.status === 'ok'
          ? { content: a.content, ...(a.reasoning ? { reasoning: a.reasoning } : {}) }
          : { error: a.error }),
      })),
    };
  }

  return { response, routedVia };
}
