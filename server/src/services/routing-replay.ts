// ── Routing replay: offline evaluation of bandit weights on logged traffic ──
//
// Every routing weight in scoring.ts (the preset vectors, the speed curve, the
// decay half-life) is tuned by argument. This module answers "would a different
// weight vector have routed this install's real traffic better?" without
// sending a single request: it walks the `requests` log in time order, rebuilds
// the stats the router would have had at each routing decision, and asks each
// candidate policy which model it would have picked.
//
// Pure: no DB, no clock, no randomness. The script in scripts/routing-replay.ts
// loads the rows; tests feed synthetic ones.
//
// What a decision is. A failover ladder writes one row per attempt, and every
// row of a ladder shares COALESCE(attempts_request_id, id) (#2150). The router
// chose the ladder's FIRST attempt; later attempts are fallbacks over a chain
// that already excluded it. So a decision is the first row of each ladder whose
// request was auto-routed (requested_model IS NULL) chat traffic. Rows logged
// before attempts_request_id existed are each their own ladder, so on old data
// a fallback attempt also counts as a decision.
//
// No lookahead. The policy at time t sees only rows created strictly before t,
// aggregated exactly like refreshStatsCache: 7-day window, integer day-age
// buckets with a 2-day half-life, key-scoped failures kept out of the model's
// failures, timeouts counted as capped latency with zero output. Stats are
// recomputed at most every `statsRefreshMs`, mirroring the router's 60 s cache.
//
// Two outcome measures, because logged data only shows what happened to the
// model that WAS picked:
//
//   matched replay  — the decisions where the policy agrees with what was
//                     logged, and their real first-attempt success rate (Li et
//                     al. 2011). Exact on those rows, but the rows are chosen
//                     by the logging policy, so read it with its coverage.
//   estimated       — every decision, scored by an outcome model: the chosen
//                     model's success rate and throughput over all of its
//                     logged attempts near t (widening until there are enough
//                     samples). Covers every decision, but assumes a model's
//                     success does not depend on which request it gets.
//
// Not modelled (each factor is 1 in the replay): the headroom and rate-window
// guardrails, the 429 penalty, per-model weight overrides, capability gates,
// community priors, and exploration. Reliability uses the posterior mean, not a
// Thompson draw, so the replay shows the ranking the bandit converges to and is
// deterministic. Custom-relay endpoint scopes are not split: rows are keyed by
// platform/model_id.

import {
  BANDIT_PRESETS, combineScore, expectedReliability, intelligenceComposite,
  intelligenceScore, speedScore, TIMEOUT_LATENCY_CAP_MS, type RoutingWeights,
} from './scoring.js';
import { isTimeoutErrorText } from '../lib/error-classify.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export const REPLAY_DEFAULTS = {
  /** Same 7-day analytics window as the router. */
  windowMs: 7 * DAY_MS,
  /** Same 2-day decay half-life as the router. */
  halfLifeDays: 2,
  /** Same 60 s stats cache as the router. */
  statsRefreshMs: 60 * 1000,
  /** Outcome model: start with ±12 h around the decision. */
  outcomeHalfWindowMs: 12 * 60 * 60 * 1000,
  /** Outcome model: widen the window until a model has this many attempts. */
  minOutcomeSamples: 5,
  /** Models listed per policy in the pick distribution. */
  topPicks: 5,
  /** Drop provider_moment rows from the stats, like the router does when
   *  provider-moment attribution is switched on (off by default there too). */
  excludeProviderMoment: false,
} as const;

/** Every field defaults to the matching REPLAY_DEFAULTS entry. */
export interface ReplayOptions {
  windowMs?: number;
  halfLifeDays?: number;
  statsRefreshMs?: number;
  outcomeHalfWindowMs?: number;
  minOutcomeSamples?: number;
  topPicks?: number;
  excludeProviderMoment?: boolean;
}

/** One `requests` row, as the replay needs it. */
export interface ReplayRow {
  id: number;
  /** COALESCE(attempts_request_id, id): rows of one failover ladder share it. */
  ladderId: number;
  platform: string;
  modelId: string;
  status: string;
  outputTokens: number;
  latencyMs: number;
  ttfbMs: number | null;
  error: string | null;
  failureAttribution: string | null;
  createdAtMs: number;
  /** Auto-routed chat traffic: requested_model IS NULL and request_type = 'chat'. */
  routed: boolean;
}

/** Catalog metadata the intelligence axis needs. */
export interface ReplayModelMeta {
  platform: string;
  modelId: string;
  sizeLabel: string;
  intelligenceRank: number;
}

export interface ReplayPolicy {
  name: string;
  weights: RoutingWeights;
}

export interface PickShare {
  model: string;
  share: number;
}

export interface PolicyReport {
  name: string;
  weights: RoutingWeights;
  /** Decisions where this policy picked the model that was actually logged. */
  matched: number;
  /** First-attempt success rate on the matched decisions; null when none matched. */
  matchedSuccessRate: number | null;
  /** Mean outcome-model success rate over every scored decision. */
  estimatedSuccessRate: number | null;
  /** Mean outcome-model throughput (tok/s) over decisions whose pick has any. */
  estimatedTokPerSec: number | null;
  /** Decisions the outcome model could not score (pick had no attempts at all). */
  unscored: number;
  picks: PickShare[];
}

export interface ReplayReport {
  fromMs: number | null;
  toMs: number | null;
  decisions: number;
  /** platform/model_id of every model a policy may pick. */
  candidates: string[];
  /** What really happened: first-attempt success rate and pick distribution. */
  logged: { successRate: number | null; estimatedSuccessRate: number | null; estimatedTokPerSec: number | null; picks: PickShare[] };
  policies: PolicyReport[];
}

export function modelKey(platform: string, modelId: string): string {
  return `${platform}/${modelId}`;
}

/** The four bandit presets as replay policies, in display order. */
export function presetPolicies(): ReplayPolicy[] {
  return (Object.keys(BANDIT_PRESETS) as Array<keyof typeof BANDIT_PRESETS>)
    .map(name => ({ name, weights: { ...BANDIT_PRESETS[name] } }));
}

/**
 * SQLite `datetime('now')` text ('YYYY-MM-DD HH:MM:SS', UTC, no zone) to epoch
 * ms. ISO strings with a zone pass through. NaN when unparseable.
 */
export function parseSqliteUtc(text: string): number {
  const s = text.trim();
  if (/[zZ]|[+-]\d\d:?\d\d$/.test(s)) return Date.parse(s);
  return Date.parse(`${s.replace(' ', 'T')}Z`);
}

export interface Decision {
  atMs: number;
  model: string;
  success: boolean;
}

/** First row of every auto-routed ladder, in time order. */
export function extractDecisions(rows: readonly ReplayRow[]): Decision[] {
  const first = new Map<number, ReplayRow>();
  for (const r of rows) {
    const seen = first.get(r.ladderId);
    if (!seen || r.id < seen.id) first.set(r.ladderId, r);
  }
  return [...first.values()]
    .filter(r => r.routed && r.status !== 'canceled')
    .sort((a, b) => a.createdAtMs - b.createdAtMs || a.id - b.id)
    .map(r => ({ atMs: r.createdAtMs, model: modelKey(r.platform, r.modelId), success: r.status === 'success' }));
}

interface ModelStatsLite {
  successes: number;
  failures: number;
  tokPerSec: number;
  avgTtfbMs: number | null;
}

/** First index in time-sorted `rows` with createdAtMs >= t. */
function lowerBound(rows: readonly ReplayRow[], t: number): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].createdAtMs < t) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/**
 * The per-model stats refreshStatsCache would publish at time `t`, from
 * time-sorted rows. Only rows created strictly before `t` count.
 */
export function statsAt(
  sortedRows: readonly ReplayRow[],
  t: number,
  opts: ReplayOptions = {},
): Map<string, ModelStatsLite> {
  const windowMs = opts.windowMs ?? REPLAY_DEFAULTS.windowMs;
  const halfLife = opts.halfLifeDays ?? REPLAY_DEFAULTS.halfLifeDays;
  const dropPm = opts.excludeProviderMoment ?? REPLAY_DEFAULTS.excludeProviderMoment;
  const acc = new Map<string, { s: number; f: number; out: number; lat: number; tSum: number; tCnt: number }>();
  const end = lowerBound(sortedRows, t);
  for (let i = lowerBound(sortedRows, t - windowMs); i < end; i++) {
    const r = sortedRows[i];
    if (r.status === 'canceled') continue;
    if (dropPm && r.failureAttribution === 'provider_moment') continue;
    const ageDays = Math.floor((t - r.createdAtMs) / DAY_MS);
    const w = Math.pow(0.5, Math.max(0, ageDays) / halfLife);
    const k = modelKey(r.platform, r.modelId);
    let a = acc.get(k);
    if (!a) acc.set(k, a = { s: 0, f: 0, out: 0, lat: 0, tSum: 0, tCnt: 0 });
    if (r.status === 'success') {
      a.s += w;
      a.out += w * r.outputTokens;
      a.lat += w * r.latencyMs;
      if (r.ttfbMs !== null) { a.tSum += w * r.ttfbMs; a.tCnt += w; }
    } else if (r.failureAttribution !== 'key_scoped') {
      a.f += w;
    }
    if (isTimeoutErrorText(r.error)) {
      const capped = Math.min(Math.max(r.latencyMs, 0), TIMEOUT_LATENCY_CAP_MS);
      a.lat += w * capped;
      a.tSum += w * capped;
      a.tCnt += w;
    }
  }
  const out = new Map<string, ModelStatsLite>();
  for (const [k, a] of acc) {
    out.set(k, {
      successes: a.s,
      failures: a.f,
      tokPerSec: a.lat > 0 ? (a.out * 1000) / a.lat : 0,
      avgTtfbMs: a.tCnt > 0 ? a.tSum / a.tCnt : null,
    });
  }
  return out;
}

/** The candidate with the best combined score; ties go to the earlier one. */
function pickBest(
  candidates: readonly string[],
  stats: Map<string, ModelStatsLite>,
  intel: Map<string, number>,
  intelMin: number,
  intelMax: number,
  weights: RoutingWeights,
): string {
  let best = candidates[0];
  let bestScore = -Infinity;
  for (const c of candidates) {
    const s = stats.get(c);
    const score = combineScore({
      reliability: expectedReliability(s?.successes ?? 0, s?.failures ?? 0),
      speed: speedScore(s?.tokPerSec ?? 0, s?.avgTtfbMs ?? null),
      intelligence: intelligenceScore(intel.get(c) ?? intelMin, intelMin, intelMax),
      headroom: 1,
      rateLimit: 1,
    }, weights);
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return best;
}

/**
 * Outcome model for the estimated measure: per model, prefix sums over its
 * attempts so a success rate or throughput over any time range is O(log n).
 */
class OutcomeModel {
  private readonly byModel = new Map<string, { t: number[]; succ: number[]; out: number[]; lat: number[] }>();

  constructor(sortedRows: readonly ReplayRow[], private readonly halfWindowMs: number, private readonly minSamples: number) {
    for (const r of sortedRows) {
      if (r.status === 'canceled' || r.failureAttribution === 'key_scoped') continue;
      const k = modelKey(r.platform, r.modelId);
      let m = this.byModel.get(k);
      if (!m) this.byModel.set(k, m = { t: [], succ: [0], out: [0], lat: [0] });
      const ok = r.status === 'success';
      m.t.push(r.createdAtMs);
      m.succ.push(m.succ[m.succ.length - 1] + (ok ? 1 : 0));
      m.out.push(m.out[m.out.length - 1] + (ok ? r.outputTokens : 0));
      m.lat.push(m.lat[m.lat.length - 1] + (ok ? r.latencyMs : 0));
    }
  }

  estimate(model: string, at: number): { success: number; tokPerSec: number | null } | null {
    const m = this.byModel.get(model);
    if (!m || m.t.length === 0) return null;
    const bound = (x: number, inclusive: boolean): number => {
      let lo = 0;
      let hi = m.t.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (inclusive ? m.t[mid] <= x : m.t[mid] < x) lo = mid + 1; else hi = mid;
      }
      return lo;
    };
    const span = m.t[m.t.length - 1] - m.t[0];
    let half = this.halfWindowMs;
    for (;;) {
      const i = bound(at - half, false);
      const j = bound(at + half, true);
      const n = j - i;
      if (n >= Math.min(this.minSamples, m.t.length) || half > span + Math.abs(at - m.t[0])) {
        if (n === 0) return null;
        const lat = m.lat[j] - m.lat[i];
        return {
          success: (m.succ[j] - m.succ[i]) / n,
          tokPerSec: lat > 0 ? ((m.out[j] - m.out[i]) * 1000) / lat : null,
        };
      }
      half *= 2;
    }
  }
}

function shares(counts: Map<string, number>, total: number, top: number): PickShare[] {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, top)
    .map(([model, n]) => ({ model, share: total > 0 ? n / total : 0 }));
}

function mean(sum: number, n: number): number | null {
  return n > 0 ? sum / n : null;
}

/**
 * Replay every auto-routed decision in `[fromMs, toMs]` under each policy.
 * `rows` may start before `fromMs`: earlier rows only warm up the stats.
 * Candidates are the models the logged router actually picked that also have
 * catalog metadata, so every pick has real outcomes to be measured against.
 */
export function replayRouting(
  rows: readonly ReplayRow[],
  meta: readonly ReplayModelMeta[],
  policies: readonly ReplayPolicy[],
  opts: ReplayOptions & { fromMs?: number; toMs?: number } = {},
): ReplayReport {
  const sorted = [...rows].sort((a, b) => a.createdAtMs - b.createdAtMs || a.id - b.id);
  const fromMs = opts.fromMs ?? -Infinity;
  const toMs = opts.toMs ?? Infinity;
  const decisions = extractDecisions(sorted).filter(d => d.atMs >= fromMs && d.atMs <= toMs);

  const intel = new Map<string, number>();
  for (const m of meta) intel.set(modelKey(m.platform, m.modelId), intelligenceComposite(m.sizeLabel, m.intelligenceRank));
  const candidates = [...new Set(decisions.map(d => d.model))].filter(k => intel.has(k)).sort();
  const intelValues = candidates.map(c => intel.get(c) as number);
  const intelMin = Math.min(...intelValues);
  const intelMax = Math.max(...intelValues);

  const outcomes = new OutcomeModel(
    sorted,
    opts.outcomeHalfWindowMs ?? REPLAY_DEFAULTS.outcomeHalfWindowMs,
    opts.minOutcomeSamples ?? REPLAY_DEFAULTS.minOutcomeSamples,
  );
  const refreshMs = opts.statsRefreshMs ?? REPLAY_DEFAULTS.statsRefreshMs;
  const top = opts.topPicks ?? REPLAY_DEFAULTS.topPicks;

  interface Tally { matched: number; matchedOk: number; estSum: number; estN: number; tpsSum: number; tpsN: number; unscored: number; picks: Map<string, number> }
  const newTally = (): Tally => ({ matched: 0, matchedOk: 0, estSum: 0, estN: 0, tpsSum: 0, tpsN: 0, unscored: 0, picks: new Map() });
  const tallies = policies.map(newTally);
  const logged = newTally();
  let loggedOk = 0;

  const score = (t: Tally, model: string, at: number): void => {
    t.picks.set(model, (t.picks.get(model) ?? 0) + 1);
    const est = outcomes.estimate(model, at);
    if (!est) { t.unscored++; return; }
    t.estSum += est.success;
    t.estN++;
    if (est.tokPerSec !== null) { t.tpsSum += est.tokPerSec; t.tpsN++; }
  };

  let stats = new Map<string, ModelStatsLite>();
  let refreshedAt = -Infinity;
  for (const d of decisions) {
    if (d.atMs - refreshedAt >= refreshMs) {
      stats = statsAt(sorted, d.atMs, opts);
      refreshedAt = d.atMs;
    }
    if (d.success) loggedOk++;
    score(logged, d.model, d.atMs);
    if (candidates.length === 0) continue;
    policies.forEach((p, i) => {
      const choice = pickBest(candidates, stats, intel, intelMin, intelMax, p.weights);
      const t = tallies[i];
      if (choice === d.model) {
        t.matched++;
        if (d.success) t.matchedOk++;
      }
      score(t, choice, d.atMs);
    });
  }

  const n = decisions.length;
  return {
    fromMs: n > 0 ? decisions[0].atMs : null,
    toMs: n > 0 ? decisions[n - 1].atMs : null,
    decisions: n,
    candidates,
    logged: {
      successRate: mean(loggedOk, n),
      estimatedSuccessRate: mean(logged.estSum, logged.estN),
      estimatedTokPerSec: mean(logged.tpsSum, logged.tpsN),
      picks: shares(logged.picks, n, top),
    },
    policies: policies.map((p, i) => {
      const t = tallies[i];
      return {
        name: p.name,
        weights: p.weights,
        matched: t.matched,
        matchedSuccessRate: mean(t.matchedOk, t.matched),
        estimatedSuccessRate: mean(t.estSum, t.estN),
        estimatedTokPerSec: mean(t.tpsSum, t.tpsN),
        unscored: t.unscored,
        picks: shares(t.picks, candidates.length > 0 ? n : 0, top),
      };
    }),
  };
}
