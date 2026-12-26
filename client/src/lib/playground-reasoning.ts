// The Playground's reasoning controls (#2028): effort and an optional thinking
// budget, remembered per model, as the settings rail edits them and as
// /v1/chat/completions receives them.
//
// Nothing here decides which model can reason. The server says so per model
// row on GET /api/fallback (`reasoning`, from server/src/lib/reasoning-
// control.ts) and is silent for every model it has no evidence for. This file
// only combines those rows for the picked option and turns the remembered
// choice into request fields, using the gateway's existing contract:
//
//   reasoning_effort: 'none' | 'low' | 'medium' | 'high'
//   reasoning: { max_tokens: N }   (the thinking budget, OpenRouter's spelling)
//
// When the picked option has no known support (Auto, Fusion, a chain, a model
// the server lists without `reasoning`, a group where any member lacks it) the
// request carries no reasoning field at all, so the provider default stands.
//
// Pure on purpose (bar the two localStorage wrappers at the bottom). No `@/`
// alias: the unit tests run under the standalone vitest config.

/** localStorage key holding per-model reasoning choices. */
export const REASONING_KEY = 'playground.reasoning'

/** Oldest-first cap on remembered models, so the entry cannot grow forever. */
export const REASONING_PREFS_MAX = 50

export const REASONING_EFFORTS = ['none', 'low', 'medium', 'high'] as const
export type ReasoningEffort = typeof REASONING_EFFORTS[number]

/** What one model row supports, exactly as GET /api/fallback sends it. */
export interface ReasoningControl {
  efforts: ReasoningEffort[]
  thinkingBudget?: { min: number; max: number }
}

export interface ReasoningRow {
  modelId: string
  canonicalId?: string
  reasoning?: ReasoningControl
}

/** One model's remembered choice. Like the sampling knobs, switching the
 *  budget off keeps the number for the next time it is switched on. */
export interface ReasoningChoice {
  effort: ReasoningEffort
  budgetOn: boolean
  budget: number
}

export type ReasoningPrefs = Record<string, ReasoningChoice>

export interface ReasoningRequestParams {
  reasoning_effort?: ReasoningEffort
  reasoning?: { max_tokens: number }
}

/** The effort a supported model starts on before you pick one. */
export const DEFAULT_EFFORT: ReasoningEffort = 'medium'
/** The number the budget box starts on when first switched on (then clamped). */
export const DEFAULT_THINKING_BUDGET = 8192

function isEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && (REASONING_EFFORTS as readonly string[]).includes(value)
}

function isControl(value: unknown): value is ReasoningControl {
  if (!value || typeof value !== 'object') return false
  const efforts = (value as { efforts?: unknown }).efforts
  return Array.isArray(efforts) && efforts.every(isEffort)
}

/**
 * The control for the picked option, or null when nothing is known. Auto,
 * Fusion and chains (`auto:<name>`) are routed by the server, so the model is
 * not known yet. A pinned option can be a group served by several rows; a
 * knob is offered only when EVERY row honors it (the router may pick any).
 */
export function reasoningControlFor(selected: string, rows: ReadonlyArray<ReasoningRow>): ReasoningControl | null {
  if (selected === 'auto' || selected === 'fusion' || selected.startsWith('auto:')) return null
  const members = rows.filter(r => (r.canonicalId ?? r.modelId) === selected)
  if (members.length === 0) return null
  const controls = members.map(m => m.reasoning)
  if (!controls.every(isControl)) return null
  const efforts = REASONING_EFFORTS.filter(e => controls.every(c => c.efforts.includes(e)))
  if (efforts.length === 0) return null
  let thinkingBudget: ReasoningControl['thinkingBudget']
  if (controls.every(c => c.thinkingBudget)) {
    const min = Math.max(...controls.map(c => c.thinkingBudget!.min))
    const max = Math.min(...controls.map(c => c.thinkingBudget!.max))
    if (Number.isFinite(min) && Number.isFinite(max) && min <= max) thinkingBudget = { min, max }
  }
  return thinkingBudget ? { efforts, thinkingBudget } : { efforts }
}

/** Nearest supported effort, ties going to the stronger one. */
function nearestEffort(want: ReasoningEffort, efforts: readonly ReasoningEffort[]): ReasoningEffort {
  if (efforts.includes(want)) return want
  const target = REASONING_EFFORTS.indexOf(want)
  let best = efforts[0]
  for (const e of efforts) {
    const d = Math.abs(REASONING_EFFORTS.indexOf(e) - target)
    const bestD = Math.abs(REASONING_EFFORTS.indexOf(best) - target)
    if (d < bestD || (d === bestD && REASONING_EFFORTS.indexOf(e) > REASONING_EFFORTS.indexOf(best))) best = e
  }
  return best
}

export function clampBudget(value: number, range: { min: number; max: number }): number {
  if (!Number.isFinite(value)) return Math.min(range.max, Math.max(range.min, DEFAULT_THINKING_BUDGET))
  return Math.min(range.max, Math.max(range.min, Math.round(value)))
}

/**
 * What the rail shows and the request sends for this model, or null when the
 * model has no known support. The budget is only on while the model takes a
 * budget and thinking is not Off; the number is always clamped into range.
 */
export function resolveReasoning(
  prefs: ReasoningPrefs,
  modelKey: string,
  control: ReasoningControl | null,
): ReasoningChoice | null {
  if (!control) return null
  const saved = prefs[modelKey]
  const effort = nearestEffort(saved?.effort ?? DEFAULT_EFFORT, control.efforts)
  const range = control.thinkingBudget
  return {
    effort,
    budgetOn: Boolean(range && effort !== 'none' && saved?.budgetOn),
    budget: range ? clampBudget(saved?.budget ?? DEFAULT_THINKING_BUDGET, range) : saved?.budget ?? DEFAULT_THINKING_BUDGET,
  }
}

/** The fields to merge into a /v1/chat/completions body. Empty for null. */
export function reasoningRequestParams(choice: ReasoningChoice | null): ReasoningRequestParams {
  if (!choice) return {}
  return {
    reasoning_effort: choice.effort,
    ...(choice.budgetOn ? { reasoning: { max_tokens: choice.budget } } : {}),
  }
}

/** Copy with one model's choice replaced, moved to the young end, oldest
 *  entries dropped past the cap. Never mutates the input. */
export function setReasoningChoice(prefs: ReasoningPrefs, modelKey: string, choice: ReasoningChoice): ReasoningPrefs {
  const next: ReasoningPrefs = {}
  for (const [key, value] of Object.entries(prefs)) if (key !== modelKey) next[key] = value
  next[modelKey] = choice
  const keys = Object.keys(next)
  for (const key of keys.slice(0, Math.max(0, keys.length - REASONING_PREFS_MAX))) delete next[key]
  return next
}

/** Whatever was stored, forced back into shape: bad entries dropped, the
 *  newest REASONING_PREFS_MAX kept. */
export function normalizeReasoningPrefs(source: unknown): ReasoningPrefs {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {}
  const entries: Array<[string, ReasoningChoice]> = []
  for (const [key, raw] of Object.entries(source as Record<string, unknown>)) {
    if (!key || key.length > 200 || !raw || typeof raw !== 'object') continue
    const { effort, budgetOn, budget } = raw as { effort?: unknown; budgetOn?: unknown; budget?: unknown }
    if (!isEffort(effort)) continue
    const okBudget = typeof budget === 'number' && Number.isSafeInteger(budget) && budget > 0
      ? budget
      : DEFAULT_THINKING_BUDGET
    entries.push([key, { effort, budgetOn: budgetOn === true, budget: okBudget }])
  }
  return Object.fromEntries(entries.slice(-REASONING_PREFS_MAX))
}

export function parseReasoningPrefs(raw: string | null | undefined): ReasoningPrefs {
  if (!raw) return {}
  try {
    return normalizeReasoningPrefs(JSON.parse(raw))
  } catch {
    return {}
  }
}

export function readReasoningPrefs(): ReasoningPrefs {
  try {
    return parseReasoningPrefs(localStorage.getItem(REASONING_KEY))
  } catch {
    return {}
  }
}

export function writeReasoningPrefs(prefs: ReasoningPrefs): void {
  try {
    localStorage.setItem(REASONING_KEY, JSON.stringify(normalizeReasoningPrefs(prefs)))
  } catch {
    // Private mode or full storage: the choice lasts for this session only.
  }
}
