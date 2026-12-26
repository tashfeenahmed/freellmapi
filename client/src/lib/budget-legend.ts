import type { TokenUsageData } from './routing'

// The monthly-budget legend: one flat list of models, smartest first.
//
// It used to nest model rows under provider pool headers (#1010), which read
// as "arranged by provider" — the first thing on the Models page and the one
// place it was grouped that way. The legend is back to models only, ordered by
// intelligence so the top of the list is what the router reaches for first
// under the smartest strategy. Pool-level quota readings live on each model's
// own page.

export type LegendModel = TokenUsageData['models'][number]

export interface LegendRow extends LegendModel {
  usedTokens: number
  remainingTokens: number
  /** Share of the whole budget this model's remaining allowance is. */
  widthPct: number
}

export interface BudgetLegend {
  /** Rows with a budget to show, smartest first. */
  rows: LegendRow[]
  /** Rows with no published quota, folded into the "+N" summary line. */
  unpublishedCount: number
}

/** Smartest first (rank 1 = smartest). Rows without a rank sort last, and the
 *  incoming order is kept as the tiebreaker so equal ranks stay stable. */
export function sortByIntelligence<T extends { intelligenceRank?: number }>(models: readonly T[]): T[] {
  const rank = (m: T) => (typeof m.intelligenceRank === 'number' && Number.isFinite(m.intelligenceRank)
    ? m.intelligenceRank
    : Number.POSITIVE_INFINITY)
  return models
    .map((m, i) => ({ m, i }))
    .sort((a, b) => rank(a.m) - rank(b.m) || a.i - b.i)
    .map(({ m }) => m)
}

export function buildBudgetLegend(models: readonly LegendModel[], totalBudget: number): BudgetLegend {
  const ordered = sortByIntelligence(models)
  const rows: LegendRow[] = []
  let unpublishedCount = 0
  for (const m of ordered) {
    const usedTokens = m.used ?? 0
    const remainingTokens = Math.max(0, m.budget - usedTokens)
    if (m.budget <= 0) {
      unpublishedCount += 1
      continue
    }
    rows.push({
      ...m,
      usedTokens,
      remainingTokens,
      widthPct: totalBudget > 0 ? (remainingTokens / totalBudget) * 100 : 0,
    })
  }
  return { rows, unpublishedCount }
}

export interface BudgetSummary extends BudgetLegend {
  /** Sum of the published budgets (the rows). */
  totalBudget: number
  /** Sum of rows[].remainingTokens: each row is clamped at 0 first, so a model
   *  over its own budget cannot eat into the other models' share. */
  remaining: number
  /** totalBudget - remaining: usage on quota models, counted up to each one's
   *  budget, so remaining + used = totalBudget (#2226). */
  used: number
  /** Width of the bar's used segment. With the rows this is exactly 100%. */
  usedPct: number
  /** Usage on every model, models with no published quota included. Only
   *  shown in the tooltip, labelled as an all-models figure. */
  allModelsUsed: number
}

// One source of truth for the header, the bar and the legend. Usage on models
// with no published quota (budget 0, e.g. NVIDIA NIM) is not taken off the
// pool, and the server's own totals are not needed, so an older API without
// cappedUsed gives the same result.
export function summarizeBudget(data: Pick<TokenUsageData, 'models'> & { totalUsed?: number }): BudgetSummary {
  const totalBudget = data.models.reduce((s, m) => s + (m.budget > 0 ? m.budget : 0), 0)
  const legend = buildBudgetLegend(data.models, totalBudget)
  const remaining = legend.rows.reduce((s, r) => s + r.remainingTokens, 0)
  const used = totalBudget - remaining
  return {
    ...legend,
    totalBudget,
    remaining,
    used,
    usedPct: totalBudget > 0 ? (used / totalBudget) * 100 : 0,
    allModelsUsed: data.totalUsed ?? data.models.reduce((s, m) => s + (m.used ?? 0), 0),
  }
}
