/**
 * Express router handles model fallback configuration and token budget reporting.
 * It integrates named profiles dynamically into the fallback routing logic and aggregates
 * monthly token consumption and rate limits (RPM/RPD/TPM/TPD) across configured models.
 */
import { getModelEgress, presentModelEgress } from '../services/model-egress.js';
import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { getDb } from '../db/index.js';
import { getAllPenalties, getRoutingScores, getRoutingStrategy, setRoutingStrategy, setCustomWeights, getExploreEnabled, setExploreEnabled, getPeakHoursConfig, setPeakHoursConfig, getActiveRoutingWeights, getKeySelectionStrategy, setKeySelectionStrategy } from '../services/router.js';
import { BANDIT_PRESETS, intelligenceComposite, isValidTimezone, type RoutingStrategy } from '../services/scoring.js';
import { effectiveMonthlyBudget, monthlyBudgetScore, parseBudget } from '../lib/budget.js';
import { getModelGroups } from '../services/model-groups.js';
import { getPenaltyInspector, clearRouterPressure } from '../services/penalty-inspector.js';
import { getCooldownCeilingMs, setCooldownCeilingMs, MIN_COOLDOWN_CEILING_MS, MAX_COOLDOWN_CEILING_MS, dailyWindowSql, getMaxConcurrencyPerKey, listMaxConcurrencyPerKeyOverrides, setMaxConcurrencyPerKey, MAX_CONCURRENCY_PER_KEY_LIMIT } from '../services/ratelimit.js';
import { getActiveProfileId } from '../services/profile-models.js';
import { endpointScopeForBaseUrl, qualifiedModelMemberId } from '../lib/endpoint-scope.js';
import { overriddenFieldNames } from '../services/model-state.js';
import { parseModelScope, scopeAllows } from '../lib/model-scope.js';
import { getQuotaOutlook } from '../services/quota-outlook.js';
import { getDecisionRoutingStatus, setDecisionRoutingSettings } from '../services/routing-decision.js';
import { reasoningControlFor } from '../lib/reasoning-control.js';
import { resolveEffectiveModelId } from '@freellmapi/shared/google-aliases.js';

export const fallbackRouter = Router();

// Dashboard-session authenticated by app.ts. Polling only reads saved quota
// observations and request history, never provider endpoints or key material.
fallbackRouter.get('/quota-forecast', (_req: Request, res: Response) => {
  res.json(getQuotaOutlook());
});

// ── Bandit routing strategy ─────────────────────────────────────────────────
// GET  /routing → active strategy, preset weights, and the per-model score
//                 breakdown (reliability / speed / intelligence + guardrails).
fallbackRouter.get('/routing', (_req: Request, res: Response) => {
  const { peakHours, ...rest } = getRoutingScores();
  res.json({
    ...rest,
    peakHoursAdjust: peakHours.enabled,
    peakStartHour: peakHours.startHour,
    peakEndHour: peakHours.endHour,
    peakTimezone: peakHours.timezone,
    cooldownCeilingMs: getCooldownCeilingMs(),
    maxConcurrencyPerKey: getMaxConcurrencyPerKey(),
    // #2401: which providers override that cap. Read from the same table the router
    // reads, so the UI and the routing decision agree.
    maxConcurrencyPerKeyOverrides: listMaxConcurrencyPerKeyOverrides(),
    // Decision routing (#1354): its settings, whether a decision model is
    // usable, and since-boot picks. Present whatever the active strategy is.
    decision: getDecisionRoutingStatus(),
  });
});

fallbackRouter.get('/penalty-inspector', (_req: Request, res: Response) => {
  res.json(getPenaltyInspector());
});

// DELETE /penalty-inspector → lift every cooldown, penalty and failure streak
// at once (#952). The per-key DELETE /api/keys/:id/cooldowns stays for the
// surgical case; this is the escape hatch for a pool that cannot route at all.
fallbackRouter.delete('/penalty-inspector', (_req: Request, res: Response) => {
  res.json(clearRouterPressure());
});

/**
 * Allowed shape of a provider id inside an override map. Platform ids are lowercase
 * slugs here, and the constraint is load-bearing rather than cosmetic: the setting key
 * for an override is built from the name, so an unchecked name could write any setting.
 */
const CONCURRENCY_OVERRIDE_PLATFORM = /^[a-z0-9][a-z0-9-]{0,39}$/;

const routingSchema = z.object({
  // Optional (#2400): a PUT changes only the fields it carries, so a body with
  // just `cooldownCeilingMs` must not need the strategy too.
  strategy: z.enum(['priority', 'balanced', 'smartest', 'fastest', 'reliable', 'custom', 'decision']).optional(),
  // Only meaningful with strategy 'custom': the user's weight vector. Any
  // non-negative vector is accepted; setCustomWeights renormalizes to sum 1.
  weights: z.object({
    reliability: z.number().nonnegative(),
    speed: z.number().nonnegative(),
    intelligence: z.number().nonnegative(),
  }).optional(),
  // Exploration toggle: give unmeasured models a guaranteed chance to be tried.
  exploreEnabled: z.boolean().optional(),
  // Peak-hours adjustment (#760), off by default. Hours are whole numbers in
  // 0-23 and are read in `peakTimezone`, never the server's local clock, so the
  // window means the same thing on a UTC container as on the operator's laptop.
  peakHoursAdjust: z.boolean().optional(),
  peakStartHour: z.number().int().min(0).max(23, { message: 'peakStartHour must be an integer between 0 and 23' }).optional(),
  peakEndHour: z.number().int().min(0).max(23, { message: 'peakEndHour must be an integer between 0 and 23' }).optional(),
  peakTimezone: z.string().refine(isValidTimezone, { message: 'peakTimezone must be a valid IANA timezone name' }).optional(),
  // How to pick between several keys of one platform (#919). Independent of
  // `strategy`, which ranks MODELS — the two are set from the same form, so
  // they round-trip through the same request.
  keySelectionStrategy: z.enum(['auto', 'least-remaining', 'round-robin']).optional(),
  // Ceiling on automatic rate-limit cooldowns (#952): 1 min .. 24 h in ms,
  // null = no cap (the escalation ladder keeps its 24h top step). 402/403
  // benches last a day either way (#2400).
  cooldownCeilingMs: z.number().int()
    .min(MIN_COOLDOWN_CEILING_MS, { message: `cooldownCeilingMs must be at least ${MIN_COOLDOWN_CEILING_MS} (1 minute)` })
    .max(MAX_COOLDOWN_CEILING_MS, { message: `cooldownCeilingMs must be at most ${MAX_COOLDOWN_CEILING_MS} (24 hours)` })
    .nullable().optional(),
  // Decision routing (#1354): which decision model picks the preset ('auto' or
  // a decision model id) and the top probability below which it routes as
  // Balanced. Saved whatever the strategy, so they can be set before switching.
  decisionModel: z.string().trim().min(1).max(200).optional(),
  decisionMinProbability: z.number().min(0).max(1).optional(),
  // #2401: max concurrent in-flight requests per key. When set (>0), requests
  // over the limit queue instead of failing with "rate limit" errors. 0 = unlimited.
  // The ceiling mirrors getKeyConcurrencyPerKey's own validation so an out-of-range
  // value is a 400 here rather than a throw further down.
  // null forgets the stored value, so the environment variables decide again.
  maxConcurrencyPerKey: z.number().int().min(0).max(MAX_CONCURRENCY_PER_KEY_LIMIT).nullable().optional(),
  // Per-provider overrides of that cap: `{ groq: 1, openrouter: 5 }`. Only the named
  // providers change; a null deletes that provider's override and a zero stores an
  // explicit opt-out of the global cap. Platform names are validated because the
  // setting key is built from them — an unvalidated name would write arbitrary settings.
  maxConcurrencyPerKeyOverrides: z.record(z.string().regex(CONCURRENCY_OVERRIDE_PLATFORM), z.number().int().min(0).max(MAX_CONCURRENCY_PER_KEY_LIMIT).nullable()).optional(),
});

// PUT /routing → switch strategy. Presets are just weight vectors over the three
// axes; 'priority' falls back to the legacy manual chain order; 'custom' uses
// the user's saved weights (optionally updated in the same request).
fallbackRouter.put('/routing', (req: Request, res: Response) => {
  const parsed = routingSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: parsed.error.issues.map(e => e.message).join(', ') } });
    return;
  }
  // Persist the weights before flipping the strategy so the new mode reads the
  // intended vector immediately. setCustomWeights throws on an all-zero vector.
  if (parsed.data.weights) {
    try {
      setCustomWeights(parsed.data.weights);
    } catch (err: any) {
      res.status(400).json({ error: { message: err?.message ?? 'Invalid custom weights' } });
      return;
    }
  }
  if (parsed.data.strategy !== undefined) {
    setRoutingStrategy(parsed.data.strategy as RoutingStrategy);
  }
  if (parsed.data.exploreEnabled !== undefined) {
    setExploreEnabled(parsed.data.exploreEnabled);
  }
  if (parsed.data.keySelectionStrategy !== undefined) {
    setKeySelectionStrategy(parsed.data.keySelectionStrategy);
  }
  if (parsed.data.cooldownCeilingMs !== undefined) {
    setCooldownCeilingMs(parsed.data.cooldownCeilingMs);
  }
  if (parsed.data.maxConcurrencyPerKey !== undefined) {
    setMaxConcurrencyPerKey(parsed.data.maxConcurrencyPerKey);
  }
  if (parsed.data.maxConcurrencyPerKeyOverrides) {
    try {
      for (const [platform, cap] of Object.entries(parsed.data.maxConcurrencyPerKeyOverrides)) {
        setMaxConcurrencyPerKey(cap, platform);
      }
    } catch (err: any) {
      res.status(400).json({ error: { message: err?.message ?? 'Invalid per-provider concurrency cap' } });
      return;
    }
  }
  setDecisionRoutingSettings({ model: parsed.data.decisionModel, minProbability: parsed.data.decisionMinProbability });
  try {
    setPeakHoursConfig({
      enabled: parsed.data.peakHoursAdjust,
      startHour: parsed.data.peakStartHour,
      endHour: parsed.data.peakEndHour,
      timezone: parsed.data.peakTimezone,
    });
  } catch (err: any) {
    res.status(400).json({ error: { message: err?.message ?? 'Invalid peak-hours settings' } });
    return;
  }
  // `presets` is the raw preset table (unchanged); `weights` is what the router
  // will actually use right now, which differs from the preset while the
  // peak-hours adjustment is firing. Returning both keeps the echo honest
  // without breaking clients that read `presets` (#760).
  const active = getActiveRoutingWeights();
  const peak = getPeakHoursConfig();
  res.json({
    strategy: getRoutingStrategy(),
    exploreEnabled: getExploreEnabled(),
    keySelectionStrategy: getKeySelectionStrategy(),
    decision: getDecisionRoutingStatus(),
    presets: BANDIT_PRESETS,
    weights: active.weights,
    peakAdjusted: active.adjusted,
    peakHoursAdjust: peak.enabled,
    peakStartHour: peak.startHour,
    peakEndHour: peak.endHour,
    peakTimezone: peak.timezone,
    cooldownCeilingMs: getCooldownCeilingMs(),
    maxConcurrencyPerKey: getMaxConcurrencyPerKey(),
    maxConcurrencyPerKeyOverrides: listMaxConcurrencyPerKeyOverrides(),
  });
});

// The catalog columns every fallback row carries, whichever table supplies the
// priority/enabled pair. Kept in one place so the profile and the no-profile
// query can never drift apart.
const MODEL_COLUMNS = `
           m.platform, m.model_id, m.display_name, m.intelligence_rank,
           m.speed_rank, m.size_label, m.rpm_limit, m.rpd_limit,
           m.tpm_limit, m.tpd_limit, m.context_window,
           m.monthly_token_budget, m.supports_vision, m.supports_tools,
           m.key_id, m.endpoint_scope, m.source AS model_source, ak.label AS key_label,
           mo.overrides_json IS NOT NULL AS has_overrides,
           mo.overrides_json,
           ts.source AS tombstone_source, ts.reason AS tombstone_reason`;

const MODEL_JOINS = `
    LEFT JOIN api_keys ak ON ak.id = m.key_id
    LEFT JOIN model_overrides mo ON mo.platform = m.platform AND mo.model_id = m.model_id
    LEFT JOIN catalog_model_tombstones ts
      ON ts.kind = 'chat' AND ts.platform = m.platform AND ts.model_id = m.model_id`;

// The whole catalog seen THROUGH one chain (#1021). A chain is a set of opt-ins,
// not a copy of the catalog: a model the chain names keeps the priority and the
// on/off flag stored against it, and a model it does not name is still listed —
// switched OFF, ranked after everything the chain does name. That is what makes
// a hand-built ("start empty") chain usable at all: it renders as "the catalog,
// nothing turned on yet" instead of an empty page, and turning a row on is the
// PUT below, which writes the row into the chain. Nothing is persisted by GET.
const PROFILE_CHAIN_SQL = `
    SELECT m.id AS model_db_id, pm.priority AS chain_priority, pm.enabled AS chain_enabled,
           fc.priority AS catalog_priority,
${MODEL_COLUMNS}
    FROM models m
    LEFT JOIN profile_models pm ON pm.profile_id = ? AND pm.model_db_id = m.id
    LEFT JOIN fallback_config fc ON fc.model_db_id = m.id
${MODEL_JOINS}
    WHERE m.enabled = 1
`;

const GLOBAL_CHAIN_SQL = `
    SELECT fc.model_db_id, fc.priority, fc.enabled,
${MODEL_COLUMNS}
    FROM fallback_config fc
    JOIN models m ON m.id = fc.model_db_id
${MODEL_JOINS}
    WHERE m.enabled = 1
    ORDER BY fc.priority ASC
`;

/**
 * Order a chain-scoped catalog read and give every row a priority.
 *
 * Rows the chain names come first, in their stored order and keeping their
 * stored numbers. Rows it does not name follow in catalog order, numbered after
 * the last stored one, so the list stays monotonic and stable between reads
 * without writing anything back.
 */
function orderProfileRows(rows: any[]): any[] {
  const inChain = rows.filter(r => r.chain_priority != null);
  const rest = rows.filter(r => r.chain_priority == null);
  inChain.sort((a, b) => a.chain_priority - b.chain_priority || a.model_db_id - b.model_db_id);
  rest.sort((a, b) =>
    (a.catalog_priority ?? Number.MAX_SAFE_INTEGER) - (b.catalog_priority ?? Number.MAX_SAFE_INTEGER)
    || a.model_db_id - b.model_db_id);

  const maxStored = inChain.length ? inChain[inChain.length - 1].chain_priority : 0;
  return [
    ...inChain.map(r => ({ ...r, priority: r.chain_priority, enabled: r.chain_enabled })),
    ...rest.map((r, i) => ({ ...r, priority: maxStored + 1 + i, enabled: 0 })),
  ];
}

// Get fallback chain (with dynamic penalties)
fallbackRouter.get('/', (req: Request, res: Response) => {
  const db = getDb();
  // #1047: an explicit ?profile= pins the read to that chain, so a client
  // caching per-chain can never have "the active chain, whichever that is right
  // now" written into a specific chain's cache entry. During an activation the
  // active id changes between the client's two fetches; that race is how chain
  // B's rows ended up rendered (and nearly saved) under chain A's name.
  let activeProfileId = getActiveProfileId(db);
  const requestedRaw = req.query.profile;
  if (requestedRaw !== undefined) {
    const requested = Number.parseInt(String(requestedRaw), 10);
    if (!Number.isInteger(requested) || requested <= 0
      || !db.prepare('SELECT 1 FROM profiles WHERE id = ?').get(requested)) {
      res.status(404).json({ error: { message: `no such profile: ${String(requestedRaw)}` } });
      return;
    }
    activeProfileId = requested;
  }
  // `fallback_config` is the chain only for an install that has no profiles at
  // all. Once one is active it is authoritative even when it is empty — falling
  // through to the global table there is what made two different empty chains
  // show (and save) the same configuration (#1021).
  const rows = activeProfileId != null
    ? orderProfileRows(db.prepare(PROFILE_CHAIN_SQL).all(activeProfileId) as any[])
    : db.prepare(GLOBAL_CHAIN_SQL).all() as any[];

  // Count usable keys per platform — enabled AND healthy/unknown status. Unified
  // with /token-usage and the routing scorer (#456) so budget pooling is computed
  // from the same key set everywhere (a disabled or invalid key adds no capacity).
  const keyCounts = db.prepare(`
    SELECT platform, COUNT(*) as count
    FROM api_keys WHERE enabled = 1 AND status IN ('healthy', 'unknown')
    GROUP BY platform
  `).all() as { platform: string; count: number }[];
  const keyCountMap = new Map(keyCounts.map(k => [k.platform, k.count]));

  // Custom endpoints pool keys per base_url, not across all custom providers.
  const customScopeKeyCount = new Map<string, number>();
  for (const row of db.prepare(`
    SELECT base_url, COUNT(*) as count
    FROM api_keys
    WHERE platform = 'custom' AND enabled = 1 AND status IN ('healthy', 'unknown') AND base_url IS NOT NULL
    GROUP BY base_url
  `).all() as { base_url: string; count: number }[]) {
    const scope = endpointScopeForBaseUrl(row.base_url);
    if (scope) customScopeKeyCount.set(scope, (customScopeKeyCount.get(scope) ?? 0) + row.count);
  }

  // Get current dynamic penalties
  const penalties = getAllPenalties();
  const penaltyMap = new Map(penalties.map(p => [p.modelDbId, p]));

  // Logical-model grouping per row, so the dashboard can collapse the same
  // model served by several providers into one expandable group. Always sent
  // (cheap); the client renders grouped only when its unify toggle is on.
  const groupByDbId = new Map<number, { groupKey: string; canonicalId: string; groupLabel: string }>();
  for (const g of getModelGroups()) {
    for (const m of g.members) {
      groupByDbId.set(m.model_db_id, { groupKey: g.groupKey, canonicalId: g.canonicalId, groupLabel: g.groupLabel });
    }
  }

  res.json(rows.map(r => {
    const penalty = penaltyMap.get(r.model_db_id);
    const group = groupByDbId.get(r.model_db_id);
    const rowKeyCount = r.platform === 'custom' && r.endpoint_scope
      ? (customScopeKeyCount.get(r.endpoint_scope) ?? 0)
      : (keyCountMap.get(r.platform) ?? 0);
    return {
      modelDbId: r.model_db_id,
      groupKey: group?.groupKey,
      canonicalId: group?.canonicalId,
      groupLabel: group?.groupLabel,
      priority: r.priority,
      effectivePriority: r.priority + (penalty?.penalty ?? 0),
      penalty: penalty?.penalty ?? 0,
      rateLimitHits: penalty?.count ?? 0,
      enabled: r.enabled === 1,
      platform: r.platform,
      modelId: r.model_id,
      effectiveModelId: resolveEffectiveModelId(r.platform, r.model_id),
      displayName: r.display_name,
      intelligenceRank: r.intelligence_rank,
      speedRank: r.speed_rank,
      sizeLabel: r.size_label,
      rpmLimit: r.rpm_limit,
      rpdLimit: r.rpd_limit,
      tpmLimit: r.tpm_limit,
      tpdLimit: r.tpd_limit,
      // Max context length (tokens), used by the dashboard catalog filter. Null
      // for models whose context window the catalog doesn't record.
      contextWindow: r.context_window,
      monthlyTokenBudget: r.monthly_token_budget,
      // Parsed once here (single source of truth) so the dashboard never re-implements
      // budget-label parsing; 0 for rate-limited/placeholder labels. See lib/budget.ts.
      // Scaled by healthy/enabled key count for multi-account pooled capacity.
      monthlyTokenBudgetTokens: effectiveMonthlyBudget(r) * Math.max(1, rowKeyCount),
      // True when the figure comes from tpd_limit × 30 rather than the label
      // (#2030), so the dashboard prints the number instead of the label text.
      monthlyTokenBudgetDerived: parseBudget(r.monthly_token_budget ?? '') === 0 && effectiveMonthlyBudget(r) > 0,
      supportsVision: r.supports_vision === 1,
      supportsTools: r.supports_tools === 1,
      // Reasoning knobs this exact model is known to honor (#2028); absent when
      // none are, so the Playground sends no reasoning fields for it.
      reasoning: reasoningControlFor(r.platform, r.model_id),
      // 'discovered' (#1348): fetched from a built-in provider's /models because
      // the catalog carries none for it. Routes like a catalog row.
      source: r.platform === 'custom' || r.key_id != null
        ? 'custom'
        : r.model_source === 'discovered' ? 'discovered' : 'catalog',
      keyId: r.key_id ?? null,
      keyLabel: r.key_label ?? null,
      // Which relay endpoint a custom row belongs to, and the id that names it
      // unambiguously (#651). Null for catalog models only — every custom row
      // bound to an endpoint carries both, including a lone one. Deciding when
      // they are worth showing is the client's job (see memberProviderLabel /
      // providerPinId / memberEndpointTitle): it reveals them only where two
      // endpoints actually serve the same model id.
      endpointScope: r.endpoint_scope || null,
      qualifiedModelId: qualifiedModelMemberId(r.platform, r.model_id, r.endpoint_scope),
      hasOverrides: Boolean(r.has_overrides),
      // Which fields the local override actually replaces, so the model page
      // can mark the individual inputs it edits (#551).
      overrideFields: overriddenFieldNames(r.overrides_json),
      // Why the switch is off: a model auto-disabled because the provider
      // retired it upstream (410 / end of life, #634) is a different state from
      // one the user turned off, and the dashboard says so. The reason is the
      // provider's own (redacted) wording.
      retiredUpstream: r.tombstone_source === 'upstream_eol',
      retiredReason: r.tombstone_source === 'upstream_eol' ? (r.tombstone_reason ?? null) : null,
      keyCount: rowKeyCount,
      // This model's own network route (#1947), password masked; null = inherit.
      egress: presentModelEgress(getModelEgress(db, r.model_db_id)),
    };
  }));
});

const updateSchema = z.array(z.object({
  modelDbId: z.number(),
  priority: z.number(),
  enabled: z.boolean(),
}));

/**
 * Model ids that actually exist, so a stale row in a client's snapshot cannot
 * turn an INSERT into a foreign-key failure (the old UPDATE simply matched
 * nothing).
 */
function knownModelIds(db: ReturnType<typeof getDb>): Set<number> {
  return new Set((db.prepare('SELECT id FROM models').all() as { id: number }[]).map(m => m.id));
}

// Update fallback chain (full replace)
fallbackRouter.put('/', (req: Request, res: Response) => {
  const parsed = updateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: parsed.error.issues.map(e => e.message).join(', ') } });
    return;
  }

  const db = getDb();
  let activeProfileId = getActiveProfileId(db);
  // An explicit ?profile= pins the write to that chain, like the read (#1047):
  // the Models page saves a switch the moment it is clicked (#2024), and a
  // write still queued when another chain is activated must land in the chain
  // the click was made on, not "whichever is active by now".
  const requestedRaw = req.query.profile;
  if (requestedRaw !== undefined) {
    const requested = Number.parseInt(String(requestedRaw), 10);
    if (!Number.isInteger(requested) || requested <= 0
      || !db.prepare('SELECT 1 FROM profiles WHERE id = ?').get(requested)) {
      res.status(404).json({ error: { message: `no such profile: ${String(requestedRaw)}` } });
      return;
    }
    activeProfileId = requested;
  }

  // Writing to the active chain UPSERTS: the row may not be in the chain yet,
  // which is the normal state of every model in a hand-built one. The old
  // UPDATE-only write is why an empty chain could never gain its first model —
  // and why, having matched nothing, the edit was quietly redirected into the
  // single global table shared by every chain (#1021).
  const writeAll = activeProfileId != null
    ? (() => {
        const known = knownModelIds(db);
        const upsert = db.prepare(`
          INSERT INTO profile_models (profile_id, model_db_id, priority, enabled)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(profile_id, model_db_id)
          DO UPDATE SET priority = excluded.priority, enabled = excluded.enabled
        `);
        return db.transaction(() => {
          for (const entry of parsed.data) {
            if (!known.has(entry.modelDbId)) continue;
            upsert.run(activeProfileId, entry.modelDbId, entry.priority, entry.enabled ? 1 : 0);
          }
        });
      })()
    : (() => {
        const update = db.prepare('UPDATE fallback_config SET priority = ?, enabled = ? WHERE model_db_id = ?');
        return db.transaction(() => {
          for (const entry of parsed.data) update.run(entry.priority, entry.enabled ? 1 : 0, entry.modelDbId);
        });
      })();
  writeAll();

  res.json({ success: true });
});

// Sort presets — `orderBy` is selected from a fixed whitelist, never from
// user input directly, so the interpolation below is safe.
const SORT_PRESETS: Record<string, string> = {
  speed: 'm.speed_rank ASC',
};

fallbackRouter.post('/sort/:preset', (req: Request, res: Response) => {
  const preset = String(req.params.preset);
  const db = getDb();
  let models: { id: number }[] = [];
  const activeProfileId = getActiveProfileId(db);

  if (preset === 'budget') {
    const allModels = db.prepare(`SELECT id, monthly_token_budget, tpd_limit FROM models`).all() as any[];
    allModels.sort((a, b) => monthlyBudgetScore(b) - monthlyBudgetScore(a));
    models = allModels.map(m => ({ id: m.id }));
  } else if (preset === 'intelligence') {
    // `intelligence_rank` is scoped to each provider's own catalog, so a
    // provider's #1 is not globally #1 (#135). The router's own score puts the
    // cross-provider tier first, and an unknown tier in the middle (#2593).
    const all = db.prepare('SELECT id, size_label, intelligence_rank FROM models').all() as
      { id: number; size_label: string; intelligence_rank: number }[];
    models = all
      .map(m => ({ id: m.id, score: intelligenceComposite(m.size_label, m.intelligence_rank) }))
      .sort((a, b) => b.score - a.score);
  } else {
    // `Object.hasOwn`, not a bare index: a plain read answers for inherited
    // members too, so `POST /sort/constructor` used to slip past this guard
    // (the function object is truthy) and crash `prepare()` with a 500.
    const orderBy = Object.hasOwn(SORT_PRESETS, preset) ? SORT_PRESETS[preset] : undefined;
    if (!orderBy) {
      res.status(400).json({ error: { message: `Unknown preset: ${preset}. Use: intelligence, speed, budget` } });
      return;
    }
    models = db.prepare(`SELECT m.id FROM models m ORDER BY ${orderBy}`).all() as { id: number }[];
  }

  // Same upsert story as the PUT above: a preset sorts the list the dashboard
  // shows, which is the whole catalog seen through the chain, so a model the
  // chain has not named yet gets its row written here too — switched OFF, the
  // state it was displayed in. Sorting must never enable anything; a row
  // already in the chain keeps whatever flag it had.
  const reorder = activeProfileId != null
    ? (() => {
        const upsert = db.prepare(`
          INSERT INTO profile_models (profile_id, model_db_id, priority, enabled)
          VALUES (?, ?, ?, 0)
          ON CONFLICT(profile_id, model_db_id) DO UPDATE SET priority = excluded.priority
        `);
        return db.transaction(() => {
          for (let i = 0; i < models.length; i++) upsert.run(activeProfileId, models[i].id, i + 1);
        });
      })()
    : (() => {
        const update = db.prepare('UPDATE fallback_config SET priority = ? WHERE model_db_id = ?');
        return db.transaction(() => {
          for (let i = 0; i < models.length; i++) update.run(i + 1, models[i].id);
        });
      })();
  reorder();

  res.json({ success: true, preset });
});

// Token usage per model for the stacked bar
fallbackRouter.get('/token-usage', (_req: Request, res: Response) => {
  const db = getDb();

  // Get platforms that have enabled keys
  const platforms = db.prepare(`
    SELECT DISTINCT ak.platform
    FROM api_keys ak
    WHERE ak.enabled = 1
  `).all() as { platform: string }[];
  const platformSet = new Set(platforms.map(p => p.platform));

  // Check if there is an active profile
  const settingRow = db.prepare(`SELECT value FROM settings WHERE key = 'active_profile_id'`).get() as { value: string } | undefined;
  const activeProfileId = settingRow ? (parseInt(settingRow.value) || null) : null;

  // Verify active profile still exists
  const activeProfile = activeProfileId
    ? db.prepare('SELECT id FROM profiles WHERE id = ?').get(activeProfileId) as any
    : null;

  // Ordered by intelligence (rank 1 = smartest), not chain priority: the
  // dashboard's monthly-budget bar and legend follow this order, and chain
  // priority is seeded provider by provider, which read as "grouped by
  // provider" (#1243). Priority stays as the tiebreaker within a rank.
  let rawModels: { model_db_id: number; platform: string; model_id: string; display_name: string; monthly_token_budget: string; priority: number; enabled: number; intelligence_rank: number; rpm_limit: number | null; rpd_limit: number | null; tpm_limit: number | null; tpd_limit: number | null; endpoint_scope: string }[];

  if (activeProfile) {
    // Profile mode: use profile_models chain (all models in profile, checked against enabled)
    rawModels = db.prepare(`
      SELECT m.id as model_db_id, m.platform, m.model_id, m.display_name, m.monthly_token_budget,
             pm.priority, pm.enabled, m.intelligence_rank,
             m.rpm_limit, m.rpd_limit, m.tpm_limit, m.tpd_limit, m.endpoint_scope
      FROM profile_models pm
      JOIN models m ON m.id = pm.model_db_id
      WHERE pm.profile_id = ? AND m.enabled = 1
      ORDER BY m.intelligence_rank ASC, pm.priority ASC
    `).all(activeProfileId) as any[];
  } else {
    // Default mode: use fallback_config (only include enabled models)
    rawModels = db.prepare(`
      SELECT m.id as model_db_id, m.platform, m.model_id, m.display_name, m.monthly_token_budget,
             fc.priority, fc.enabled, m.intelligence_rank,
             m.rpm_limit, m.rpd_limit, m.tpm_limit, m.tpd_limit, m.endpoint_scope
      FROM fallback_config fc
      JOIN models m ON m.id = fc.model_db_id
      WHERE m.enabled = 1
      ORDER BY m.intelligence_rank ASC, fc.priority ASC
    `).all() as any[];
  }

  // Build per-model breakdown (only platforms with keys), preserving enabled state
  const usageRows = db.prepare(`
    SELECT platform, model_id, tokens AS used
    FROM model_monthly_usage
    WHERE month = strftime('%Y-%m', 'now')
  `).all() as { platform: string; model_id: string; used: number }[];
  const usageByModel = new Map(usageRows.map(r => [`${r.platform}:${r.model_id}`, r.used]));

  const keyCountMap = new Map(
    (db.prepare("SELECT platform, COUNT(*) as count FROM api_keys WHERE enabled = 1 AND status IN ('healthy', 'unknown') GROUP BY platform").all() as { platform: string; count: number }[])
      .map(k => [k.platform, k.count])
  );

  // Custom endpoints pool keys and monthly token caps per normalized base_url.
  const enabledCustomScopes = new Set<string>();
  const customScopeKeyCount = new Map<string, number>();
  const customScopeTokenCap = new Map<string, number>();
  for (const row of db.prepare(`
    SELECT base_url, status, COALESCE(monthly_token_cap, 0) AS monthly_token_cap
    FROM api_keys
    WHERE platform = 'custom' AND enabled = 1 AND base_url IS NOT NULL
  `).all() as { base_url: string; status: string; monthly_token_cap: number }[]) {
    const scope = endpointScopeForBaseUrl(row.base_url);
    if (!scope) continue;
    enabledCustomScopes.add(scope);
    if (row.status === 'healthy' || row.status === 'unknown') {
      customScopeKeyCount.set(scope, (customScopeKeyCount.get(scope) ?? 0) + 1);
      if (row.monthly_token_cap > 0) {
        customScopeTokenCap.set(scope, (customScopeTokenCap.get(scope) ?? 0) + row.monthly_token_cap);
      }
    }
  }

  const activeModels = rawModels.filter(m => {
    if (m.platform === 'custom' && m.endpoint_scope) {
      return enabledCustomScopes.has(m.endpoint_scope);
    }
    return platformSet.has(m.platform);
  });

  // First pass: model-level budgets (monthly_token_budget label or tpd_limit * 30),
  // scaled by usable keys for that platform or custom endpoint.
  const prelim = activeModels.map(m => {
    const keys = m.platform === 'custom' && m.endpoint_scope
      ? Math.max(1, customScopeKeyCount.get(m.endpoint_scope) ?? 1)
      : Math.max(1, keyCountMap.get(m.platform) ?? 1);
    return {
      m,
      budget: effectiveMonthlyBudget(m) * keys,
    };
  });

  // For custom endpoints with key-level monthly_token_cap and models lacking a
  // model-level budget, divide the endpoint cap across those models so the
  // total reflects the configured cap without double-counting.
  const uncappedCountByScope = new Map<string, number>();
  for (const { m, budget } of prelim) {
    if (budget === 0 && m.platform === 'custom' && m.endpoint_scope && (customScopeTokenCap.get(m.endpoint_scope) ?? 0) > 0) {
      uncappedCountByScope.set(m.endpoint_scope, (uncappedCountByScope.get(m.endpoint_scope) ?? 0) + 1);
    }
  }
  const seenUncappedByScope = new Map<string, number>();

  const modelBudgets = prelim.map(({ m, budget }) => {
    let resolvedBudget = budget;
    if (resolvedBudget === 0 && m.platform === 'custom' && m.endpoint_scope) {
      const cap = customScopeTokenCap.get(m.endpoint_scope) ?? 0;
      const count = uncappedCountByScope.get(m.endpoint_scope) ?? 0;
      if (cap > 0 && count > 0) {
        const idx = seenUncappedByScope.get(m.endpoint_scope) ?? 0;
        seenUncappedByScope.set(m.endpoint_scope, idx + 1);
        resolvedBudget = Math.floor(cap / count) + (idx === 0 ? cap % count : 0);
      }
    }
    return {
      modelDbId: m.model_db_id,
      displayName: m.display_name,
      platform: m.platform,
      modelId: m.model_id,
      intelligenceRank: m.intelligence_rank,
      budget: resolvedBudget,
      used: usageByModel.get(`${m.platform}:${m.model_id}`) ?? 0,
      enabled: m.enabled === 1,
      rpmLimit: m.rpm_limit,
      rpdLimit: m.rpd_limit,
      tpmLimit: m.tpm_limit,
      tpdLimit: m.tpd_limit,
    };
  });

  // Total budget counts all models (both enabled and disabled — they contribute to the pool)
  const totalBudget = modelBudgets.reduce((s, m) => s + m.budget, 0);
  const totalUsed = modelBudgets.reduce((s, m) => s + m.used, 0);
  // cappedUsed only sums usage from models that contribute to totalBudget (budget > 0)
  const cappedUsed = modelBudgets.filter(m => m.budget > 0).reduce((s, m) => s + m.used, 0);

  res.json({
    totalBudget,
    totalUsed,
    cappedUsed,
    models: modelBudgets,
  });
});

// Per-model time-window rate-limit usage (RPM/RPD/TPM: used vs limit), for the
// dashboard's remaining-quota display (#876). The monthly-budget metric says
// nothing about windowed limits, so this surfaces what the router actually
// enforces.
//
// Which key's numbers to report matters. The badge answers "how close is this
// model to being unroutable", so it has to follow the key the router would pick
// NEXT, not the worst key on the account: a platform with one exhausted key and
// one idle key routes fine, and reporting the exhausted one paints a red badge
// over a model that is wide open. So we mirror the router's key eligibility
// (`selectKeyForModel`) — enabled + healthy/unknown, model scope allows this
// model (#657), and for a custom model the key must belong to the model's own
// endpoint (#212, #619) — and then report the ELIGIBLE key with the most
// headroom (lowest used/limit ratio across its windows), which is the key the
// router lands on once the busier ones fail their gates.
//
// Cost: the naive shape is three SQL counts per model × key, which is thousands
// of statements on a real catalog. All of it comes from one table, so the whole
// page is a single grouped scan of `rate_limit_usage` over the last day.
const RATE_LIMIT_MINUTE_MS = 60 * 1000;
const RATE_LIMIT_DAY_MS = 24 * 60 * RATE_LIMIT_MINUTE_MS;

interface KeyUsage { rpm: number; rpd: number; tpm: number }
const NO_USAGE: KeyUsage = { rpm: 0, rpd: 0, tpm: 0 };

/** used/limit for one window, or null when the model has no such limit. */
function windowRatio(used: number, limit: number | null): number | null {
  if (limit == null || limit <= 0) return null;
  return used / limit;
}

/** The busiest window of one key: what would reject this key's next request. */
function keyPressure(usage: KeyUsage, limits: { rpm: number | null; rpd: number | null; tpm: number | null }): number {
  let worst = 0;
  for (const r of [
    windowRatio(usage.rpm, limits.rpm),
    windowRatio(usage.rpd, limits.rpd),
    windowRatio(usage.tpm, limits.tpm),
  ]) {
    if (r !== null && r > worst) worst = r;
  }
  return worst;
}

fallbackRouter.get('/rate-limit-usage', (_req: Request, res: Response) => {
  const db = getDb();
  const now = Date.now();

  const models = db.prepare(`
    SELECT id AS model_db_id, platform, model_id, key_id, rpm_limit, rpd_limit, tpm_limit
      FROM models
     WHERE enabled = 1
  `).all() as Array<{
    model_db_id: number;
    platform: string;
    model_id: string;
    key_id: number | null;
    rpm_limit: number | null;
    rpd_limit: number | null;
    tpm_limit: number | null;
  }>;

  // Every key row once: the routable pool needs enabled+healthy rows, while the
  // custom-endpoint pool is keyed on base_url and has to resolve a model's own
  // key_id even when that row is disabled.
  const allKeys = db.prepare(`
    SELECT id, platform, base_url, model_scope_json, enabled, status FROM api_keys
  `).all() as Array<{
    id: number;
    platform: string;
    base_url: string | null;
    model_scope_json: string | null;
    enabled: number;
    status: string;
  }>;

  const baseUrlByKeyId = new Map(allKeys.map(k => [k.id, k.base_url]));
  const routableByPlatform = new Map<string, Array<{ id: number; baseUrl: string | null; scope: Set<string> | null }>>();
  for (const k of allKeys) {
    if (k.enabled !== 1 || (k.status !== 'healthy' && k.status !== 'unknown')) continue;
    const list = routableByPlatform.get(k.platform) ?? [];
    list.push({ id: k.id, baseUrl: k.base_url, scope: parseModelScope(k.model_scope_json) });
    routableByPlatform.set(k.platform, list);
  }

  // One grouped scan replaces three counts per model × key. Same windows the
  // ratelimit service enforces: a sliding minute for RPM/TPM, and for RPD the
  // provider's day (from midnight Pacific for Google, a sliding day otherwise,
  // #2166). Rows older than a day are pruned on write, but the WHERE keeps
  // this correct even if a prune has not run yet.
  const day = dailyWindowSql(now);
  const usageRows = db.prepare(`
    SELECT platform, model_id, key_id,
           SUM(CASE WHEN kind = 'request' AND created_at_ms > ? THEN 1 ELSE 0 END) AS rpm_used,
           SUM(CASE WHEN kind = 'request' AND ${day.sql} THEN 1 ELSE 0 END) AS rpd_used,
           SUM(CASE WHEN kind = 'tokens' AND created_at_ms > ? THEN tokens ELSE 0 END) AS tpm_used
      FROM rate_limit_usage
     WHERE created_at_ms > ?
     GROUP BY platform, model_id, key_id
  `).all(now - RATE_LIMIT_MINUTE_MS, ...day.params, now - RATE_LIMIT_MINUTE_MS, now - RATE_LIMIT_DAY_MS) as Array<{
    platform: string; model_id: string; key_id: number;
    rpm_used: number; rpd_used: number; tpm_used: number;
  }>;
  const usageByKey = new Map<string, KeyUsage>();
  for (const u of usageRows) {
    usageByKey.set(`${u.platform}\u0000${u.model_id}\u0000${u.key_id}`, {
      rpm: u.rpm_used, rpd: u.rpd_used, tpm: u.tpm_used,
    });
  }

  const rows = models.map(m => {
    const limits = { rpm: m.rpm_limit, rpd: m.rpd_limit, tpm: m.tpm_limit };
    const pool = routableByPlatform.get(m.platform) ?? [];
    // A custom model belongs to one endpoint; only that endpoint's credentials
    // can serve it. Legacy rows (key_id NULL) keep the any-key match.
    const endpointBaseUrl = m.platform === 'custom' && m.key_id != null
      ? baseUrlByKeyId.get(m.key_id) ?? null
      : null;

    let best: KeyUsage | null = null;
    let bestPressure = Infinity;
    for (const k of pool) {
      if (!scopeAllows(k.scope, m.model_id)) continue;
      if (m.platform === 'custom' && m.key_id != null) {
        if (endpointBaseUrl == null ? k.id !== m.key_id : k.baseUrl !== endpointBaseUrl) continue;
      }
      const usage = usageByKey.get(`${m.platform}\u0000${m.model_id}\u0000${k.id}`) ?? NO_USAGE;
      const pressure = keyPressure(usage, limits);
      if (pressure < bestPressure) {
        bestPressure = pressure;
        best = usage;
      }
    }

    // No routable key at all: the model cannot be served, and a usage number
    // would be fiction. Report no windows so the dashboard shows no badge.
    if (!best) {
      return { modelDbId: m.model_db_id, platform: m.platform, modelId: m.model_id, rpm: null, rpd: null, tpm: null };
    }
    return {
      modelDbId: m.model_db_id,
      platform: m.platform,
      modelId: m.model_id,
      rpm: m.rpm_limit != null ? { used: best.rpm, limit: m.rpm_limit } : null,
      rpd: m.rpd_limit != null ? { used: best.rpd, limit: m.rpd_limit } : null,
      tpm: m.tpm_limit != null ? { used: best.tpm, limit: m.tpm_limit } : null,
    };
  });

  res.json({ generatedAtMs: now, rows });
});
