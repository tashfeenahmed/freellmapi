// Routing/model-table domain types and pure helpers, extracted from
// FallbackPage so the Models page, the per-model detail page, and the command
// palette share one module instead of importing from a page component.
import type { ModelEgress } from './model-egress'

export interface FallbackEntry {
  modelDbId: number
  priority: number
  effectivePriority: number
  penalty: number
  rateLimitHits: number
  enabled: boolean
  platform: string
  modelId: string
  displayName: string
  intelligenceRank: number
  speedRank: number
  sizeLabel: string
  rpmLimit: number | null
  rpdLimit: number | null
  tpmLimit?: number | null
  tpdLimit?: number | null
  monthlyTokenBudget: string
  // Parsed token count from the server (single source of truth — see
  // server/src/lib/budget.ts). Optional only because the dev mock omits it.
  monthlyTokenBudgetTokens?: number
  // True when the server derived the budget from tpdLimit × 30 because the
  // label carries no token figure (#2030); show the number, not the label.
  monthlyTokenBudgetDerived?: boolean
  // Max context length in tokens (catalog value), or null when unrecorded.
  // Drives the catalog context-window filter on the Models page.
  contextWindow?: number | null
  supportsVision: boolean
  supportsTools: boolean
  source?: 'catalog' | 'custom' | 'discovered'
  keyId?: number | null
  keyLabel?: string | null
  // Which custom endpoint this row belongs to (its base URL), and the model id
  // that names this endpoint's copy on its own. Null for catalog models only:
  // EVERY custom row bound to an endpoint carries both, including the single
  // relay of a one-endpoint install. Neither may be rendered directly —
  // go through memberProviderLabel / providerPinId / memberEndpointTitle, which
  // reveal them only once two endpoints actually collide (#651).
  endpointScope?: string | null
  qualifiedModelId?: string | null
  hasOverrides?: boolean
  // Which fields a local override replaces, so the model page can mark the
  // individual inputs that no longer show the catalog default (#551).
  overrideFields?: string[]
  // The provider reported this model as permanently gone (410 / end of life),
  // so the gateway disabled it by itself — distinct from a switch the user
  // flipped off. `retiredReason` is the upstream wording. See #634.
  retiredUpstream?: boolean
  // Per-model network route (#1947); absent = inherit.
  egress?: ModelEgress | null
  retiredReason?: string | null
  keyCount: number
  // Logical-model grouping (sent by the server when unify is relevant). Absent
  // for ungrouped rows; the UI falls back to a per-row "solo" group then.
  groupKey?: string
  canonicalId?: string
  groupLabel?: string
  // When a provider transparently redirects this model ID (e.g. Google Gemini
  // deprecation aliases, #2622), expose the effective target for pickers.
  effectiveModelId?: string
}

export type RoutingStrategy = 'priority' | 'balanced' | 'smartest' | 'fastest' | 'reliable' | 'custom' | 'decision'

/** The 'decision' strategy's settings and since-restart picks (#1354): a
 *  decision model picks one of four presets per request, Balanced when unsure. */
export interface DecisionRoutingStatus {
  model: string
  minProbability: number
  /** False when no decision model has a usable key: every request routes as Balanced. */
  ready: boolean
  /** Whether any decision model is turned on for the setup guide to point at. */
  hasModels: boolean
  /** Providers whose key would make Decision routing ready, in priority order. */
  keyPlatforms: string[]
  counts: { smartest: number; fastest: number; balanced: number; reliable: number }
  fallbacks: Partial<Record<'low_confidence' | 'timeout' | 'unavailable' | 'error', number>>
}

// How the gateway picks between several keys of ONE platform, once a model has
// been chosen (#919). Separate from RoutingStrategy, which ranks models: the
// two are independent knobs and the Fallback page sets them side by side.
export type KeySelectionStrategy = 'auto' | 'least-remaining' | 'round-robin'

export type RoutingWeights = { reliability: number; speed: number; intelligence: number }

/** Presets the peak-hours adjustment (#760) leaves alone: they already sit at
 *  the two ends of the speed↔reliability axis, so reweighting them would make
 *  one preset behave like another the user could have picked. Kept in sync with
 *  PEAK_EXEMPT_STRATEGIES in server/src/services/scoring.ts. */
export const PEAK_EXEMPT_STRATEGIES: RoutingStrategy[] = ['fastest', 'reliable']

export interface RoutingScore {
  modelDbId: number
  reliability: number
  speed: number
  intelligence: number
  headroom: number
  rateLimit: number
  score: number
  totalRequests: number
}

export interface RoutingData {
  strategy: RoutingStrategy
  /** Optional so an older server (no decision routing) still renders. */
  decision?: DecisionRoutingStatus
  weights: RoutingWeights | null
  customWeights: RoutingWeights
  /** Exploration toggle: when on, unmeasured models get a guaranteed chance to
   *  be tried so they build reliability/speed data (#685 follow-up). Required:
   *  the server always sends it, and the checkbox renders straight from it. */
  exploreEnabled: boolean
  /** Peak-hours adjustment (#760): opt-in, off by default. `peakAdjusted` says
   *  whether `weights` above is the raw preset or a peak-hours variant of it —
   *  the weight summary is labelled from that flag so the numbers never change
   *  under the operator without an explanation. */
  peakHoursAdjust: boolean
  peakStartHour: number
  peakEndHour: number
  /** IANA timezone the peak window is read in (default 'UTC'). */
  peakTimezone: string
  peakAdjusted: boolean
  /** Key-selection policy (#919). Required for the same reason as
   *  exploreEnabled: the picker renders straight from GET /routing. */
  keySelectionStrategy: KeySelectionStrategy
  /** Ceiling on the router's own cooldown guesses in ms (#952); null = no cap
   *  (ladder tops out at 24h, 402/403 bench a day). */
  cooldownCeilingMs: number | null
  /** Concurrency limit per key: max in-flight requests per API key. When set,
   *  requests over the limit queue instead of 429-ing. Null = unlimited. */
  maxConcurrencyPerKey: number | null
  /** Providers whose cap overrides `maxConcurrencyPerKey` (#2401), as
   *  `platform -> cap`. A provider absent here follows the global cap; a stored 0
   *  is that provider opting out of it. Required: the picker renders from GET /routing. */
  maxConcurrencyPerKeyOverrides: Record<string, number>
  scores: (RoutingScore & { platform: string; modelId: string; displayName: string; enabled: boolean })[]
}

// A merged row: fallback-chain metadata + live bandit scores.
export type Row = FallbackEntry & Partial<RoutingScore>

export interface TokenUsageData {
  totalBudget: number
  totalUsed: number
  /** Usage from models that contribute to totalBudget (budget > 0), not clamped
   *  per model. The bar does not read it: summarizeBudget (lib/budget-legend)
   *  derives used/remaining from the clamped per-model rows, so it also works
   *  against an older API that does not send this field. */
  cappedUsed?: number
  /** Served smartest-first (intelligenceRank 1 = smartest); the bar and its
   *  legend keep that order. */
  models: { modelDbId?: number; displayName: string; platform: string; modelId?: string; intelligenceRank?: number; budget: number; used?: number }[]
}

// Custom endpoints all share the generic 'custom' platform id, so show the
// user's key label ("Ollama box") instead so the models list names the actual
// provider. Falls back to the platform for catalog models (and unlabeled custom
// keys, whose label defaults to "Custom"). (#469)
export function providerLabel(row: { platform: string; source?: 'catalog' | 'custom' | 'discovered'; keyLabel?: string | null }): string {
  if (row.source === 'custom' && row.keyLabel && row.keyLabel.trim()) return row.keyLabel
  return row.platform
}

// Two custom endpoints can now each serve the same model id (#651). Short
// host-ish form of an endpoint URL, used only to tell those two apart.
export function endpointShortLabel(scope: string): string {
  return scope.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/+$/, '')
}

/**
 * The provider label for one row of a group, disambiguated ONLY when it has to
 * be: another row in the same group serves the same model id from a DIFFERENT
 * endpoint. Then the endpoint's URL is appended, because that — not the key
 * label, which defaults to a generic "Custom" and is not required to be unique
 * — is what actually tells the two relays apart. Every catalog model, and every
 * install with a single custom endpoint, gets exactly the label it got before,
 * so there is nothing new to notice until a real collision exists.
 */
export function memberProviderLabel<T extends {
  platform: string; modelId: string; source?: 'catalog' | 'custom' | 'discovered'
  keyLabel?: string | null; endpointScope?: string | null
}>(row: T, siblings: readonly T[]): string {
  const base = providerLabel(row)
  if (row.source !== 'custom' || !row.endpointScope) return base
  if (!hasEndpointCollision(row, siblings)) return base
  return `${base} · ${endpointShortLabel(row.endpointScope)}`
}

/**
 * Whether another row shares this row's (platform, model_id) from a DIFFERENT
 * endpoint. Deliberately keyed on that pair alone: display name is presentation
 * (renaming one relay's copy moves it to another group but changes nothing about
 * identity), and a same-id row on another platform is already told apart by its
 * platform. Callers must pass EVERY configured row, not one display group's
 * members, or a renamed sibling goes unseen and the endpoint is hidden exactly
 * when it is needed (#651).
 */
function hasEndpointCollision<T extends {
  platform: string; modelId: string; source?: 'catalog' | 'custom' | 'discovered'; endpointScope?: string | null
}>(row: T, siblings: readonly T[]): boolean {
  if (row.source !== 'custom' || !row.endpointScope) return false
  const endpoints = new Set(siblings
    .filter(s => s.platform === row.platform && s.modelId === row.modelId
      && s.source === 'custom' && !!s.endpointScope)
    .map(s => s.endpointScope))
  return endpoints.size > 1
}

/**
 * The full endpoint URL to reveal on hover, or undefined when there is nothing
 * to disambiguate. Gated on the SAME collision test as the visible label rather
 * than on `endpointScope` alone — every custom row carries a scope, so gating on
 * the field itself would pop a tooltip with the user's own base URL on a
 * single-endpoint install, which is exactly what #651 must not do.
 */
export function memberEndpointTitle<T extends {
  platform: string; modelId: string; source?: 'catalog' | 'custom' | 'discovered'
  keyLabel?: string | null; endpointScope?: string | null
}>(row: T, siblings: readonly T[]): string | undefined {
  if (memberProviderLabel(row, siblings) === providerLabel(row)) return undefined
  return row.endpointScope ?? undefined
}

/**
 * The id to send when you want THIS provider's copy. The bare model id, as
 * always — except when two custom endpoints in the group serve it, where only
 * the endpoint-qualified id the server computed names one of them.
 */
export function providerPinId<T extends {
  platform: string; modelId: string; source?: 'catalog' | 'custom' | 'discovered'
  endpointScope?: string | null; qualifiedModelId?: string | null
}>(row: T, siblings: readonly T[]): string {
  if (!row.qualifiedModelId) return row.modelId
  return hasEndpointCollision(row, siblings) ? row.qualifiedModelId : row.modelId
}

/**
 * The member id a unify split/merge override should be written against. Unlike
 * the ids shown to users, this is ALWAYS the qualified form for a row that has
 * an endpoint: an override is persisted state, so it has to keep naming the same
 * row even after the sibling that caused the collision is removed. The server
 * matches the plain member id too, so overrides written before #651 still apply.
 */
export function memberOverrideKey(row: {
  platform: string; modelId: string; qualifiedModelId?: string | null
}): string {
  return row.qualifiedModelId ?? `${row.platform}:${row.modelId}`
}

type OverrideRow = { platform: string; modelId: string; qualifiedModelId?: string | null }
type SplitEntry = { member: string; groupKey?: string }

/**
 * Every persisted form that names this row: the qualified id written since #651,
 * and the plain "platform:modelId" that overrides saved before it use. Matching
 * both is what keeps an existing split undoable — the alternative, rewriting
 * stored keys on read, is a silent data migration for a cosmetic gain.
 */
function overrideKeyAliases(row: OverrideRow): string[] {
  const plain = `${row.platform}:${row.modelId}`
  return row.qualifiedModelId && row.qualifiedModelId !== plain
    ? [row.qualifiedModelId, plain]
    : [plain]
}

/** Whether a persisted split names this row, in either form. */
export function isMemberSplit(splits: readonly SplitEntry[], row: OverrideRow): boolean {
  const aliases = overrideKeyAliases(row)
  return splits.some(s => aliases.includes(s.member))
}

/** The splits list with this row's entry dropped, whichever form it was saved in. */
export function splitsWithoutMember(splits: readonly SplitEntry[], row: OverrideRow): SplitEntry[] {
  const aliases = overrideKeyAliases(row)
  return splits.filter(s => !aliases.includes(s.member))
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}

export function formatPercent(value: number): string {
  const pct = Math.max(0, Math.min(100, value * 100))
  if (pct > 0 && pct < 0.1) return '<0.1%'
  if (pct > 99.9 && pct < 100) {
    const floored = Math.floor(pct * 100) / 100
    return `${floored.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}%`
  }
  const digits = pct < 10 ? 1 : 0
  return `${pct.toFixed(digits).replace(/\.0$/, '')}%`
}

// Compact context-window label (whole-number K/M, base 1000): 8000 → "8K",
// 128000 → "128K", 1_000_000 → "1M". Used by the catalog context badge/filter.
export function formatContext(n: number): string {
  if (n >= 1_000_000) return `${Math.round(n / 1_000_000)}M`
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`
  return String(n)
}

// The largest context window across a logical model's providers.
export function groupMaxContext(members: Row[]): number {
  return Math.max(0, ...members.map(m => m.contextWindow ?? 0))
}

// For models with no monthly token budget, surface their rate quota instead.
// Strips the catalog's decorative bits ("free · ", " per IP", "~", "?") so e.g.
// "free · 40 RPM" → "40 RPM", "free · 200/hr per IP" → "200/hr", "~? (anon)" →
// "anon". Returns null when nothing meaningful remains.
export function cleanQuotaLabel(s: string | undefined): string | null {
  if (!s) return null
  let c = s
    .replace(/free\s*·\s*/ig, '')
    .replace(/\s*per ip\s*/ig, '')
    .replace(/[~?]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  c = c.replace(/^\(([^()]*)\)$/, '$1').trim()
  return c || null
}

// The quota badge for a logical model: its summed monthly token budget when it
// has one (you can spend all providers' budgets via failover), else the best
// rate cap (RPM/RPD, or the catalog's rate label) for rate-limited providers.
// Shared by the Models-page group header and the per-model detail page.
export function groupQuotaBadge(
  members: Row[],
  t: (key: string, vars?: Record<string, string | number>) => string,
): { text: string; title: string } | null {
  const totalBudget = members.reduce((sum, m) => sum + (m.monthlyTokenBudgetTokens ?? 0), 0)
  const maxRpm = Math.max(0, ...members.map(m => m.rpmLimit ?? 0))
  const maxRpd = Math.max(0, ...members.map(m => m.rpdLimit ?? 0))
  const rateLabelText = members.map(m => cleanQuotaLabel(m.monthlyTokenBudget)).find(Boolean) ?? null
  if (totalBudget > 0) return { text: t('models.aggregateBudget', { count: formatTokens(totalBudget) }), title: t('models.aggregateBudgetTitle') }
  if (maxRpm > 0) return { text: t('models.rateRpm', { count: maxRpm }), title: t('models.rateTitle') }
  if (maxRpd > 0) return { text: t('models.rateRpd', { count: maxRpd }), title: t('models.rateTitle') }
  if (rateLabelText) return { text: rateLabelText, title: t('models.rateTitle') }
  return null
}

// ── Remaining time-window quota (#876) ───────────────────────────────────────
// Server-reported per-model RPM/RPD/TPM usage, served by
// GET /api/fallback/rate-limit-usage. Each row already reflects the key the
// router would pick next for that model (the routable key with the most
// headroom), so the client only has to aggregate across a group's members.

export interface RateLimitWindow {
  used: number
  limit: number
}

export interface RateLimitUsageRow {
  modelDbId: number
  platform: string
  modelId: string
  rpm: RateLimitWindow | null
  rpd: RateLimitWindow | null
  tpm: RateLimitWindow | null
}

export interface RateLimitUsageData {
  generatedAtMs: number
  rows: RateLimitUsageRow[]
}

export type RateLimitKind = 'RPM' | 'RPD' | 'TPM'

// The badge answers one question: how close is this logical model to being
// unusable? A group is unusable only when EVERY provider serving it is out of
// headroom, so the group-level number is the BEST member, not the worst — a
// five-provider group with one exhausted provider and four idle ones routes
// perfectly well and must not show red.
//
// Within a single member the opposite holds: that member is blocked by its
// TIGHTEST window, so its own pressure is the max ratio across RPM/RPD/TPM.
// Returns null when there is no data, or when nothing has been used yet (an
// idle model gets no badge rather than a "0/30" that reads as a warning).
export function tightestRateLimit(
  rows: RateLimitUsageRow[],
): { kind: RateLimitKind; used: number; limit: number } | null {
  let best: { kind: RateLimitKind; used: number; limit: number } | null = null
  let bestRatio = Infinity
  for (const row of rows) {
    const windows: { kind: RateLimitKind; used: number; limit: number }[] = []
    if (row.rpm) windows.push({ kind: 'RPM', ...row.rpm })
    if (row.rpd) windows.push({ kind: 'RPD', ...row.rpd })
    if (row.tpm) windows.push({ kind: 'TPM', ...row.tpm })
    // This member's own binding constraint.
    let tight: { kind: RateLimitKind; used: number; limit: number } | null = null
    let tightRatio = 0
    for (const w of windows) {
      const ratio = w.limit > 0 ? w.used / w.limit : 0
      if (tight === null || ratio > tightRatio) {
        tightRatio = ratio
        tight = w
      }
    }
    if (!tight) continue
    if (tightRatio < bestRatio) {
      bestRatio = tightRatio
      best = tight
    }
  }
  // bestRatio === 0 means every provider is idle: no badge, same as no data.
  if (!best || bestRatio <= 0) return null
  return best
}

// ── Depleted rows (#1015) ────────────────────────────────────────────────────
// A member is depleted when its tightest time-window quota (#876) is used up —
// exactly the state that turns its RateLimitBadge red. A member with no usage
// data is never depleted: an idle provider may simply not have been polled
// yet, and there is no evidence it cannot serve.
export function isMemberDepleted(usage: RateLimitUsageRow | undefined): boolean {
  const tightest = usage ? tightestRateLimit([usage]) : null
  return tightest !== null && tightest.used >= tightest.limit
}

// A group is depleted only when EVERY member is — the group stays routable
// while any single provider has headroom, the same rule the group badge reads
// from the best member. Members without usage data count as healthy here, so
// the table only folds a row it can prove is exhausted across the board.
export function isGroupDepleted(
  members: readonly { modelDbId: number }[],
  rateUsage: ReadonlyMap<number, RateLimitUsageRow>,
): boolean {
  return members.length > 0 && members.every(m => isMemberDepleted(rateUsage.get(m.modelDbId)))
}

export const platformColors: Record<string, string> = {
  google:      '#4285f4',
  groq:        '#f55036',
  cerebras:    '#8b5cf6',
  sail:        '#0ea5e9',
  aclide:      '#6366f1',
  speka:       '#0d9488',
  kenari:      '#d97706',
  kiosapi:     '#15803d',
  typhoon:     '#e11d48',
  plugsky:     '#0284c7',
  inferbase:   '#2563eb',
  simplellm:   '#0d9488',
  llmtr:       '#0f766e',
  gizmo:       '#7c3aed',
  blockrun:    '#2563eb',
  moondream:   '#6d5dfc',
  jamai:       '#24a19c',
  nabh:        '#0ea5e9',
  zro:         '#4f46e5',
  novai:       '#8b5cf6',
  apify:       '#e45f2b',
  hfspaces:    '#ff9d00',
  varosity:    '#a855f7',
  speechflow:  '#2563eb',
  cloudinary:  '#3448c5',
  nyckel:      '#047857',
  apiverve:    '#5657ce',
  sttai:       '#2563eb',
  meldport:    '#256381',
  numes:       '#1c78bb',
  pinecone:    '#2a5bd7',
  mixlayer:    '#8a4fc9',
  gonkabroker: '#2f7d5b',
  nagaai:      '#b4552d',
  rime:        '#e96847',
  typecast:    '#6b46c1',
  cartesia:    '#1c6b4a',
  silvr:       '#64748b',
  stackbilt:   '#136f63',
  toshiv:      '#ea580c',
  replicavox:  '#0d9488',
  freetts:     '#6366f1',
  voidai: '#5e58bd',
  meganova: '#32708a',
  kado: '#7252a6',
  munito: '#39724f',
  freeinference: '#a51c30',
  freemodel:   '#16a34a',
  electronhub: '#6366f1',
  experiential: '#14b8a6',
  router9:      '#8b5cf6',
  septor:       '#0891b2',
  clod:         '#16a34a',
  speechify:    '#7c3aed',
  freeai:       '#16a34a',
  roboflow:    '#6d28d9',
  blaze:        '#f97316',
  lucidity:     '#6366f1',
  airforce:     '#0ea5e9',
  dreamprompting: '#db2777',
  waterfall:    '#0d9488',
  bai:         '#111827',
  radeon:      '#ed1c24',
  nvidia:      '#76b900',
  mistral:     '#f59e0b',
  openrouter:  '#ec4899',
  github:      '#6e7b8b',
  cohere:      '#d946ef',
  cloudflare:  '#f38020',
  zhipu:       '#06b6d4',
  ollama:      '#000000',
  kilo:        '#7c3aed',
  pollinations: '#a855f7',
  llm7:        '#0ea5e9',
  huggingface: '#ff9d00',
  routeway:    '#14b8a6',
  bazaarlink:  '#e11d48',
  ainative:    '#22c55e',
  aion:         '#6366f1',
  requesty:    '#10b981',
  navy:         '#1d4ed8',
  nara:         '#2563eb',
  sealion:     '#0ea5e9',
  orcarouter:  '#f97316',
  unorouter:   '#ec4899',
  xkiro:       '#a855f7',
  anyapi:      '#0891b2',
  powertokens: '#7c3aed',
  puter:       '#496bcb',
  cheapllm:    '#c8102e',
  arka:        '#efc487',
  llmkiwi:     '#7cb518',
  tokenreply:  '#5b5bd6',
  modelscope:  '#624aff',
  modelscopeintl: '#8b5cf6',
  aihorde:     '#dc2626',
  qianfan:     '#2932e1',
  volcengine:  '#00b8d9',
  longcat:     '#ffd100',
  xfyun:       '#1f6fd0',
  // Web search providers (#1174).
  tavily:      '#f97316',
  exa:         '#2563eb',
  firecrawl:   '#ef4444',
  linkup:      '#10b981',
  parallel:    '#0ea5e9',
  serpsearch:  '#2563eb',
  keenable:    '#7c3aed',
  brave:       '#fb542b',
  outcrawl:    '#0d9488',
  tinyfish:    '#f97316',
  serpapi:     '#4f63d2',
  contextdev:  '#2563eb',
  beatapi:     '#8b5cf6',
  apinex:      '#06b6d4',
  iteracompute:'#f59e0b',
}

// ── Grouped (unified) rendering ──────────────────────────────────────────────
// One logical model and the provider rows that serve it.
export interface ModelGroupRow {
  key: string
  label: string
  members: Row[]
}

// Group merged rows by their server-assigned groupKey (or a per-row "solo" key
// when ungrouped). Members are ordered like the flat chain — by manual priority
// under the priority strategy, by live score otherwise — and groups inherit the
// best member's position so the unified order matches the flat order.
//
// With rate-limit usage supplied (#1015) and the table ordering itself (score
// mode), members and groups whose time-window quota is used up sink to the
// bottom so healthy models stay on top. Both passes are stable sorts, so the
// score order survives inside each partition. Manual mode deliberately opts
// out: the visible order there is the operator's explicit drag-arranged ladder
// and must not reshuffle under them (the graying still applies).
export function buildGroups(
  rows: Row[],
  isManual: boolean,
  rateUsage?: ReadonlyMap<number, RateLimitUsageRow>,
): ModelGroupRow[] {
  const map = new Map<string, Row[]>()
  for (const r of rows) {
    const key = r.groupKey ?? `solo:${r.modelDbId}`
    const arr = map.get(key)
    if (arr) arr.push(r)
    else map.set(key, [r])
  }
  const groups = [...map.entries()].map(([key, members]) => ({
    key,
    label: members[0].groupLabel ?? members[0].displayName,
    members: [...members].sort((a, b) => (isManual ? a.priority - b.priority : (b.score ?? 0) - (a.score ?? 0))),
  }))
  groups.sort((a, b) =>
    isManual
      ? Math.min(...a.members.map(m => m.priority)) - Math.min(...b.members.map(m => m.priority))
      : Math.max(...b.members.map(m => m.score ?? 0)) - Math.max(...a.members.map(m => m.score ?? 0)),
  )
  if (rateUsage && !isManual) {
    const depleted = (m: Row) => isMemberDepleted(rateUsage.get(m.modelDbId))
    for (const g of groups) g.members.sort((a, b) => Number(depleted(a)) - Number(depleted(b)))
    groups.sort((a, b) => Number(isGroupDepleted(a.members, rateUsage)) - Number(isGroupDepleted(b.members, rateUsage)))
  }
  return groups
}

// Clamp a typed 1-based rank (#1317) to a valid 0-based index into the visible
// chain. Jump-to-rank edits clamp instead of erroring: 1 means "front", a
// number past the end means "last", and garbage falls back to staying put.
export function clampRankToIndex(toRank: number, length: number): number {
  if (!Number.isFinite(toRank)) return -1
  const i = Math.trunc(toRank) - 1
  if (i < 0) return 0
  return i > length - 1 ? length - 1 : i
}

/**
 * Whether a search query matches a logical-model group (#1056). The hay covers
 * everything the table can DISPLAY for the group: its label, canonical id, and
 * every member's platform, display name and model id — plus, for custom rows,
 * the key label and endpoint host the row is actually rendered with. Those last
 * two are the fix: a relay added as a custom endpoint (UnoRouter, say) carries
 * platform 'custom', so searching the provider's name found nothing even
 * though the table prints "api.unorouter.com" on the row.
 */
export function groupMatchesQuery(
  g: {
    label: string
    members: Array<{
      platform: string; modelId: string; displayName: string
      canonicalId?: string; source?: 'catalog' | 'custom' | 'discovered'
      keyLabel?: string | null; endpointScope?: string | null
    }>
  },
  query: string,
): boolean {
  const hay = [
    g.label,
    g.members[0].canonicalId ?? '',
    ...g.members.map(m => m.platform),
    ...g.members.map(m => m.displayName),
    ...g.members.map(m => m.modelId),
    ...g.members.map(m => m.keyLabel ?? ''),
    ...g.members.map(m => m.endpointScope ? endpointShortLabel(m.endpointScope) : ''),
  ].join(' ').toLowerCase()
  return hay.includes(query)
}

/** Limits both choosers offer (#2401), plus the saved one if it was set elsewhere.
 *  "Default" stores nothing; 0 means unlimited. */
export function keyCapChoices(saved: number | null | undefined): number[] {
  return [...new Set([1, 2, 5, 10, 20, 50, 100, saved ?? 0])].filter(n => n > 0).sort((a, b) => a - b)
}
