import { describe, it, expect } from 'vitest'
import { buildBudgetLegend, sortByIntelligence, summarizeBudget, type LegendModel } from './budget-legend'

function model(platform: string, modelId: string, intelligenceRank: number | undefined, budget: number, used = 0): LegendModel {
  return { displayName: `${platform}/${modelId}`, platform, modelId, intelligenceRank, budget, used }
}

describe('sortByIntelligence', () => {
  it('orders smartest first regardless of the incoming (chain-priority) order', () => {
    // Chain priority is seeded provider by provider, so the server used to hand
    // the legend groq, groq, google, google… — the "arranged by provider" look.
    const chainOrder = [
      model('groq', 'llama-8b', 40, 1),
      model('groq', 'llama-70b', 12, 1),
      model('google', 'gemini-flash', 8, 1),
      model('google', 'gemma', 30, 1),
      model('cerebras', 'qwen-235b', 5, 1),
    ]
    expect(sortByIntelligence(chainOrder).map(m => m.modelId)).toEqual([
      'qwen-235b', 'gemini-flash', 'llama-70b', 'gemma', 'llama-8b',
    ])
  })

  it('keeps equal ranks in their incoming order and puts unranked rows last', () => {
    const rows = [
      model('a', 'unranked-first', undefined, 1),
      model('b', 'rank3-first', 3, 1),
      model('c', 'rank3-second', 3, 1),
      model('d', 'rank1', 1, 1),
      model('e', 'unranked-second', undefined, 1),
    ]
    expect(sortByIntelligence(rows).map(m => m.modelId)).toEqual([
      'rank1', 'rank3-first', 'rank3-second', 'unranked-first', 'unranked-second',
    ])
  })

  it('does not mutate its input', () => {
    const rows = [model('a', 'x', 2, 1), model('b', 'y', 1, 1)]
    const before = rows.map(m => m.modelId)
    sortByIntelligence(rows)
    expect(rows.map(m => m.modelId)).toEqual(before)
  })
})

describe('buildBudgetLegend', () => {
  it('is one flat list of budgeted models, smartest first, with no provider grouping', () => {
    const legend = buildBudgetLegend([
      model('groq', 'llama-70b', 12, 1_000_000, 250_000),
      model('google', 'gemini-flash', 8, 2_000_000),
      model('groq', 'llama-8b', 40, 500_000),
    ], 3_500_000)
    expect(legend.rows.map(r => r.modelId)).toEqual(['gemini-flash', 'llama-70b', 'llama-8b'])
    // Only model rows — nothing in the shape names a pool or a provider header.
    for (const row of legend.rows) expect(Object.keys(row)).not.toContain('pool')
  })

  it('computes used / remaining / width per row against the whole budget', () => {
    const legend = buildBudgetLegend([model('groq', 'llama-70b', 1, 1_000_000, 250_000)], 4_000_000)
    expect(legend.rows[0]).toMatchObject({ usedTokens: 250_000, remainingTokens: 750_000, widthPct: 18.75 })
  })

  it('folds rows without a published budget into the unpublished count', () => {
    const legend = buildBudgetLegend([
      model('groq', 'llama-70b', 1, 1_000_000),
      model('pollinations', 'openai', 5, 0),
      model('llm7', 'gpt', 9, 0),
    ], 1_000_000)
    expect(legend.rows.map(r => r.modelId)).toEqual(['llama-70b'])
    expect(legend.unpublishedCount).toBe(2)
  })

  it('never divides by a zero budget', () => {
    const legend = buildBudgetLegend([model('groq', 'x', 1, 10)], 0)
    expect(legend.rows[0].widthPct).toBe(0)
  })
})

// #2226: the issue's numbers. 535M of published quota; 0.9M used on Gemini;
// 40.7M on models with no published quota (36M of it NVIDIA NIM).
const issueModels = [
  model('google', 'gemini-3.6-flash', 1, 3_000_000, 800_000),
  model('google', 'gemini-flash-lite', 2, 3_000_000, 100_000),
  model('groq', 'llama-70b', 3, 529_000_000, 0),
  model('nvidia', 'nim-big', 4, 0, 36_000_000),
  model('pollinations', 'openai', 5, 0, 4_700_000),
]

describe('summarizeBudget', () => {
  it('does not take usage on models with no published quota off the pool (#2226)', () => {
    const s = summarizeBudget({ totalUsed: 41_600_000, cappedUsed: 900_000, models: issueModels } as never)
    expect(s.totalBudget).toBe(535_000_000)
    expect(s.remaining).toBe(534_100_000)
    expect(s.used).toBe(900_000)
    expect(s.remaining + s.used).toBe(s.totalBudget)
    expect(s.allModelsUsed).toBe(41_600_000)
    expect(s.unpublishedCount).toBe(2)
    const barPct = s.rows.reduce((t, r) => t + r.widthPct, 0) + s.usedPct
    expect(barPct).toBeCloseTo(100, 9)
  })

  it('counts a model over its own budget only up to that budget', () => {
    const s = summarizeBudget({
      totalUsed: 9_000_000,
      models: [
        model('groq', 'over', 1, 1_000_000, 5_000_000),
        model('google', 'fine', 2, 3_000_000, 1_000_000),
        model('nvidia', 'nim', 3, 0, 3_000_000),
      ],
    })
    expect(s.totalBudget).toBe(4_000_000)
    // The over-budget row is clamped at 0; the other row keeps its 2M.
    expect(s.rows.map(r => r.remainingTokens)).toEqual([0, 2_000_000])
    expect(s.remaining).toBe(2_000_000)
    expect(s.used).toBe(2_000_000)
    const barPct = s.rows.reduce((t, r) => t + r.widthPct, 0) + s.usedPct
    expect(barPct).toBeCloseTo(100, 9)
    expect(s.usedPct).toBeLessThanOrEqual(100)
  })

  it('handles usage only on models with no published quota (no budget anywhere)', () => {
    const s = summarizeBudget({
      totalUsed: 36_000_000,
      models: [model('nvidia', 'nim', 1, 0, 36_000_000), model('llm7', 'gpt', 2, 0, 0)],
    })
    expect(s).toMatchObject({ totalBudget: 0, remaining: 0, used: 0, usedPct: 0, allModelsUsed: 36_000_000, unpublishedCount: 2 })
    expect(s.rows).toEqual([])
    expect(Number.isFinite(s.usedPct)).toBe(true)
  })

  it('gives the same result against an older API without cappedUsed or totalUsed', () => {
    const newer = summarizeBudget({ totalUsed: 41_600_000, cappedUsed: 900_000, models: issueModels } as never)
    const older = summarizeBudget({ models: issueModels })
    expect(older).toEqual(newer)
  })
})
