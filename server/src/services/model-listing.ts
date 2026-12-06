import type { ModelListRow } from '@freellmapi/shared/types.js';
import { getDb, getSetting, setSetting } from '../db/index.js';
import { isUnifyEnabled, getModelGroups } from './model-groups.js';
import { CONTEXT_WINDOW_SAFETY_FACTOR, hasUsableKeyForModel, resolveRoutingChain, routableKeyIdsForModel } from './router.js';
import { retiredUpstreamSwitchedOffSql } from './model-state.js';
import { getActiveProfileId } from './profile-models.js';
import { passesContextWindowFloor } from '../lib/min-context-window.js';

// Shared catalog-listing logic behind both the OpenAI `GET /v1/models` and the
// Anthropic `GET /v1/models` endpoints, so the two wire formats list the exact
// same models (only the envelope differs). Extracted verbatim from the OpenAI
// proxy route to keep a single source of truth.

export interface NormalizedModel {
  id: string;
  name: string;
  ownedBy: string;
  available: number;
  enabled: number;
  contextWindow: number | null;
  intel: number;
  // Platforms that can serve this entry (group members under unify, a single
  // platform otherwise) + tool capability — feeds /v1/models
  // `supported_parameters` so agents can pick knobs per model.
  platforms: string[];
  supportsTools: boolean | null;
  // Accepts image input (any member, under unify — the router can steer an
  // image request to a vision-capable member). Feeds /v1/codex/models.
  supportsVision: boolean | null;
  // Dynamic execution status for agents: `ready` (a key can serve it right
  // now), `needsKey` (disabled, or no enabled key matches it — available=0's
  // breakdown), or `exhausted` (keys exist but every one is currently blocked,
  // so a request would fail immediately).
  executionStatus: 'ready' | 'needsKey' | 'exhausted';
  // The `models` rows behind this entry (group members under unify, the one
  // representative row otherwise). Lets a caller re-check readiness against a
  // gate the status above does not apply (see readyNowFilter).
  dbIds: number[];
}

export interface ModelListing {
  // Full catalog, sorted usable-first; callers apply their own `available` filter.
  models: NormalizedModel[];
  // Honest ceiling for the virtual "auto" model: the largest context window
  // among models that can serve a request right now (null when nothing is
  // connected). Computed over available models regardless of any caller filter.
  autoContextWindow: number | null;
}

// #2051: a dashboard switch that makes a bare GET /v1/models (no filter in
// the query) list only what can take a request right now. Clients such as Open
// WebUI fetch the list with no query parameters and cannot ask for
// `?execution_status=ready` themselves, so without it their picker keeps
// offering models whose keys are all on cooldown. Off by default: the full
// catalog (#289) stays the default for new installations.
export const MODELS_READY_ONLY_SETTING = 'models_ready_only_default';

export function isModelsReadyOnlyDefault(): boolean {
  return getSetting(MODELS_READY_ONLY_SETTING) === '1';
}

export function setModelsReadyOnlyDefault(on: boolean): boolean {
  setSetting(MODELS_READY_ONLY_SETTING, on ? '1' : '0');
  return isModelsReadyOnlyDefault();
}

// Every query parameter GET /v1/models reads as a model filter. When a request
// names any of them, it chose its own filter and the stored default stays out
// of the way: `?execution_status=all` (or any value that is not a status) is
// the explicit way to ask for the full catalog with the switch on.
const LISTING_FILTER_PARAMS = ['execution_status', 'available', 'connected', 'ready'] as const;

export function wantsReadyOnlyListing(query: Record<string, unknown>): boolean {
  if (LISTING_FILTER_PARAMS.some(param => query[param] !== undefined)) return false;
  return isModelsReadyOnlyDefault();
}

/**
 * Readiness exactly as the router sees it, for the ready-only default (#2051).
 * Returns `isReady(entry)` for catalog entries and `chainReady(chain)` for the
 * router entries (`auto`, `fusion`, `auto:<chain>`), with per-model results
 * cached for the duration of one listing.
 *
 * Beyond `executionStatus === 'ready'`, a catalog entry also needs a member
 * that is not retired upstream with its switch off: the row stays enabled so
 * the dashboard can show its "Retired" badge, but no selector will dispatch to
 * it (retiredUpstreamSwitchedOffSql), so listing it as ready would offer a
 * model every request to which falls through to something else.
 */
export function readyNowFilter(): {
  isReady: (entry: NormalizedModel) => boolean;
  chainReady: (chain: ReadonlyArray<{ model_db_id: number; enabled: number | boolean }>) => boolean;
} {
  const db = getDb();
  const retired = new Set((db.prepare(`
    SELECT m.id FROM models m
    WHERE m.enabled = 1 AND ${retiredUpstreamSwitchedOffSql(getActiveProfileId(db))}
  `).all() as { id: number }[]).map(row => row.id));
  const cache = new Map<number, boolean>();
  const modelReady = (id: number): boolean => {
    let ready = cache.get(id);
    if (ready === undefined) {
      ready = !retired.has(id) && hasUsableKeyForModel(id);
      cache.set(id, ready);
    }
    return ready;
  };
  return {
    isReady: entry => entry.executionStatus === 'ready'
      && (entry.dbIds.every(id => !retired.has(id)) || entry.dbIds.some(modelReady)),
    chainReady: chain => chain.some(entry => !!entry.enabled && modelReady(entry.model_db_id)),
  };
}

// `ready` — at least one key could actually serve a request for this model
// right now: enabled, healthy or never probed (probing is lazy, so an unprobed
// key counts as usable), not scoped away from the model (#657), not on
// cooldown, and inside its rate and token windows. `exhausted` — keys match
// the model but every one of them is currently blocked, so a request would
// fail straight away. `needsKey` — nothing matches it at all, or the model is
// disabled.
//
// The gates are the router's own (hasOtherUsableKey), deliberately rather than
// a second reading of api_keys.status: a live 429 never writes that column, it
// writes a cooldown row (see services/ratelimit.ts, lib/fallback-loop.ts), so
// status alone reports a cooling-down model as ready.
function executionStatusFor(modelDbIds: number[], available: number): 'ready' | 'needsKey' | 'exhausted' {
  if (available !== 1) return 'needsKey';
  return modelDbIds.some(id => hasUsableKeyForModel(id)) ? 'ready' : 'exhausted';
}

/**
 * The context window to ADVERTISE for an entry the router can serve from
 * several models (auto, fusion, a named chain, a unify group): the largest
 * window that most of those models hold, i.e. the upper median, not the max.
 * Clients size their context to this number (OpenClaw compacts against it),
 * and advertising the single biggest window meant one 1M model made `auto`
 * claim 1M, so sessions grew until every request carried 500k+ tokens that
 * most of the pool rejects (#1717). Larger requests still route: the router's
 * size gates send them to the models that can hold them.
 */
/**
 * The window a client may actually fill: the raw window divided by the
 * router's CONTEXT_WINDOW_SAFETY_FACTOR. The router only accepts a request
 * whose estimated size times that factor fits the raw window
 * (fitsContextWindow), so advertising the raw number let clients like OpenCode
 * grow their history to sizes the router then turned away with a context
 * overflow. Every listing (OpenAI, Anthropic, Gemini, Ollama, MCP, Codex) reads
 * windows from here, so they all advertise what a request can really use.
 */
export function advertisedContextWindow(raw: number | null | undefined): number | null {
  if (typeof raw !== 'number' || raw <= 0) return null;
  return Math.floor(raw / CONTEXT_WINDOW_SAFETY_FACTOR);
}

export function servableContextWindow(windows: readonly (number | null | undefined)[]): number | null {
  const known = windows.filter((w): w is number => typeof w === 'number' && w > 0).sort((a, b) => b - a);
  if (known.length === 0) return null;
  return known[Math.floor(known.length / 2)]!;
}

/**
 * The largest prompt `auto` can serve for a tool-calling request (#2122,
 * #2087): the biggest advertised window among the active chain's enabled,
 * tool-capable models that have a routable key and pass the operator's
 * context floor, each capped by its per-minute token limit (the router skips a
 * model whose TPM cannot hold the request). Coding agents are the readers and
 * always send tools, so a model the router would skip for tools never counts.
 * This is NOT what `auto` advertises as `context_window` (#1717 chose the
 * upper median, so sessions stay where most of the pool can serve them); it
 * is the opt-in ceiling a client may size to when the user asks for the
 * largest window (`freellmapi setup-claude --context-window max`). Null when
 * nothing qualifies.
 */
export function autoMaxContextWindow(): number | null {
  let chain;
  try {
    chain = resolveRoutingChain('auto').chain;
  } catch {
    return null; // no enabled models in the active chain
  }
  let best: number | null = null;
  for (const entry of chain) {
    if (!entry.enabled || entry.supports_tools !== 1) continue;
    if (!passesContextWindowFloor(entry.context_window)) continue;
    const advertised = advertisedContextWindow(entry.context_window);
    if (advertised == null) continue;
    if (routableKeyIdsForModel(entry.model_db_id).length === 0) continue;
    const servable = entry.tpm_limit != null ? Math.min(advertised, entry.tpm_limit) : advertised;
    if (best == null || servable > best) best = servable;
  }
  return best;
}

export function buildModelListing(): ModelListing {
  const availableExpr = `
    (CASE WHEN m.enabled = 1 AND EXISTS (
        SELECT 1 FROM api_keys k
        WHERE k.platform = m.platform
          AND k.enabled = 1
          AND (m.key_id IS NULL OR k.id = m.key_id)
      ) THEN 1 ELSE 0 END)`;
  const db = getDb();

  let allListed: NormalizedModel[];

  if (isUnifyEnabled()) {
    // Unify ON: one entry per logical model group. Pull per-row availability +
    // context keyed by db id, then aggregate over each group's members.
    type AvailRow = { id: number; platform: string; intelligence_rank: number; context_window: number | null; enabled: number; available: number; supports_tools: number; supports_vision: number };
    const rows = db.prepare(`
      SELECT m.id, m.platform, m.intelligence_rank, m.context_window, m.supports_tools, m.supports_vision,
             m.enabled AS enabled, ${availableExpr} AS available
      FROM models m
    `).all() as AvailRow[];
    const byId = new Map(rows.map(r => [r.id, r]));
    allListed = getModelGroups().map(g => {
      const infos = g.members.map(m => byId.get(m.model_db_id)).filter(Boolean) as AvailRow[];
      const available = infos.some(i => i.available === 1) ? 1 : 0;
      const hasTools = infos.some(i => i.supports_tools === 1);
      const hasNoTools = infos.some(i => i.supports_tools === 0);
      const hasVision = infos.some(i => i.supports_vision === 1);
      const hasNoVision = infos.some(i => i.supports_vision === 0);
      return {
        id: g.canonicalId,
        name: g.groupLabel,
        ownedBy: 'freellmapi',
        available,
        enabled: infos.some(i => i.enabled === 1) ? 1 : 0,
        contextWindow: advertisedContextWindow(servableContextWindow(infos.map(i => i.context_window))),
        intel: infos.length ? Math.min(...infos.map(i => i.intelligence_rank)) : Number.MAX_SAFE_INTEGER,
        platforms: [...new Set(infos.map(i => i.platform))],
        supportsTools: hasTools && !hasNoTools ? true : hasNoTools && !hasTools ? false : null,
        supportsVision: hasVision && !hasNoVision ? true : hasNoVision && !hasVision ? false : null,
        // A group is ready when ANY member can serve it — that is exactly the
        // choice the router has when it dispatches the group.
        executionStatus: executionStatusFor(g.members.map(m => m.model_db_id), available),
        dbIds: g.members.map(m => m.model_db_id),
      };
    });
  } else {
    // Unify OFF: one entry per model_id (dedup picks the available, smartest
    // representative row).
    const models = db.prepare(`
      SELECT platform, model_id, display_name, context_window, enabled, available, intelligence_rank, id, supports_tools, supports_vision
      FROM (
        SELECT m.platform, m.model_id, m.display_name, m.context_window, m.intelligence_rank, m.id, m.supports_tools, m.supports_vision,
               m.enabled AS enabled,
               ${availableExpr} AS available,
               ROW_NUMBER() OVER (
                 PARTITION BY m.model_id
                 ORDER BY ${availableExpr} DESC, m.intelligence_rank ASC, m.id ASC
               ) AS rn
        FROM models m
      )
      WHERE rn = 1
    `).all() as (ModelListRow & { intelligence_rank: number; id: number; supports_tools: number; supports_vision: number })[];
    allListed = models.map(m => ({
      id: m.model_id, name: m.display_name, ownedBy: m.platform,
      available: m.available, enabled: m.enabled, contextWindow: advertisedContextWindow(m.context_window),
      intel: m.intelligence_rank,
      platforms: [m.platform],
      supportsTools: m.supports_tools === 1 ? true : m.supports_tools === 0 ? false : null,
      supportsVision: m.supports_vision === 1 ? true : m.supports_vision === 0 ? false : null,
      executionStatus: executionStatusFor([m.id], m.available),
      dbIds: [m.id],
    }));
  }

  // Stable order: usable first, then enabled, then smartest, then name.
  allListed.sort((a, b) =>
    (b.available - a.available) || (b.enabled - a.enabled) || (a.intel - b.intel) || a.name.localeCompare(b.name));

  // Already-advertised windows: the median of the divided values is the
  // divided median, so no second division here.
  const autoContextWindow = servableContextWindow(
    allListed.filter(m => m.available === 1).map(m => m.contextWindow),
  );

  return { models: allListed, autoContextWindow };
}
