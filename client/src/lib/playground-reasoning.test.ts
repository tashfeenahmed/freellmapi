import { describe, expect, it } from 'vitest'
import {
  DEFAULT_THINKING_BUDGET,
  REASONING_PREFS_MAX,
  normalizeReasoningPrefs,
  parseReasoningPrefs,
  reasoningControlFor,
  reasoningRequestParams,
  resolveReasoning,
  setReasoningChoice,
  type ReasoningRow,
} from './playground-reasoning'

const flash: ReasoningRow = {
  modelId: 'gemini-2.5-flash',
  reasoning: { efforts: ['none', 'low', 'medium', 'high'], thinkingBudget: { min: 1, max: 24576 } },
}
const ossGroq: ReasoningRow = { modelId: 'openai/gpt-oss-120b', canonicalId: 'gpt-oss-120b', reasoning: { efforts: ['low', 'medium', 'high'] } }
const ossCerebras: ReasoningRow = { modelId: 'gpt-oss-120b', canonicalId: 'gpt-oss-120b', reasoning: { efforts: ['low', 'medium', 'high'] } }
const ossCustom: ReasoningRow = { modelId: 'gpt-oss-120b', canonicalId: 'gpt-oss-120b' }
const llama: ReasoningRow = { modelId: 'llama-3.3-70b-versatile' }
const rows = [flash, ossGroq, ossCerebras, llama]

describe('reasoningControlFor', () => {
  it('Auto, Fusion and chains are routed by the server, so nothing is known', () => {
    for (const selected of ['auto', 'fusion', 'auto:coding']) {
      expect(reasoningControlFor(selected, rows)).toBeNull()
    }
  })

  it('uses the server row for a pinned model', () => {
    expect(reasoningControlFor('gemini-2.5-flash', rows)).toEqual(flash.reasoning)
  })

  it('a model the server lists without reasoning, or does not list, gets nothing', () => {
    expect(reasoningControlFor('llama-3.3-70b-versatile', rows)).toBeNull()
    expect(reasoningControlFor('not-listed', rows)).toBeNull()
  })

  it('a group is supported only when every member is (the router may pick any)', () => {
    expect(reasoningControlFor('gpt-oss-120b', rows)).toEqual({ efforts: ['low', 'medium', 'high'] })
    expect(reasoningControlFor('gpt-oss-120b', [...rows, ossCustom])).toBeNull()
  })

  it('intersects efforts and budget ranges across members', () => {
    const lite: ReasoningRow = { modelId: 'x', canonicalId: 'g', reasoning: { efforts: ['none', 'low', 'medium', 'high'], thinkingBudget: { min: 512, max: 24576 } } }
    const pro: ReasoningRow = { modelId: 'y', canonicalId: 'g', reasoning: { efforts: ['low', 'medium', 'high'], thinkingBudget: { min: 128, max: 32768 } } }
    expect(reasoningControlFor('g', [lite, pro])).toEqual({ efforts: ['low', 'medium', 'high'], thinkingBudget: { min: 512, max: 24576 } })
    const noBudget: ReasoningRow = { modelId: 'z', canonicalId: 'g', reasoning: { efforts: ['medium'] } }
    expect(reasoningControlFor('g', [lite, noBudget])).toEqual({ efforts: ['medium'] })
  })

  it('ignores malformed server data instead of trusting it', () => {
    const bad = { modelId: 'm', reasoning: { efforts: ['max'] } } as unknown as ReasoningRow
    expect(reasoningControlFor('m', [bad])).toBeNull()
  })
})

describe('resolveReasoning + reasoningRequestParams (the outgoing body)', () => {
  const control = flash.reasoning!

  it('unsupported: the body carries no reasoning field at all', () => {
    expect(resolveReasoning({}, 'llama', null)).toBeNull()
    expect(reasoningRequestParams(null)).toEqual({})
  })

  it('supported and untouched: Medium, no budget', () => {
    const choice = resolveReasoning({}, 'gemini-2.5-flash', control)
    expect(reasoningRequestParams(choice)).toEqual({ reasoning_effort: 'medium' })
  })

  it('each effort level is sent as the existing reasoning_effort field', () => {
    for (const effort of ['none', 'low', 'medium', 'high'] as const) {
      const prefs = { 'gemini-2.5-flash': { effort, budgetOn: false, budget: 4096 } }
      expect(reasoningRequestParams(resolveReasoning(prefs, 'gemini-2.5-flash', control))).toEqual({ reasoning_effort: effort })
    }
  })

  it('a budget rides as reasoning.max_tokens, clamped into the model range', () => {
    const prefs = { 'gemini-2.5-flash': { effort: 'high' as const, budgetOn: true, budget: 4096 } }
    expect(reasoningRequestParams(resolveReasoning(prefs, 'gemini-2.5-flash', control)))
      .toEqual({ reasoning_effort: 'high', reasoning: { max_tokens: 4096 } })
    const huge = { 'gemini-2.5-flash': { effort: 'high' as const, budgetOn: true, budget: 999_999 } }
    expect(reasoningRequestParams(resolveReasoning(huge, 'gemini-2.5-flash', control)))
      .toEqual({ reasoning_effort: 'high', reasoning: { max_tokens: 24576 } })
  })

  it('Off drops the budget even when it is switched on', () => {
    const prefs = { 'gemini-2.5-flash': { effort: 'none' as const, budgetOn: true, budget: 4096 } }
    expect(reasoningRequestParams(resolveReasoning(prefs, 'gemini-2.5-flash', control))).toEqual({ reasoning_effort: 'none' })
  })

  it('a model without a budget never sends one', () => {
    const prefs = { 'gpt-oss-120b': { effort: 'high' as const, budgetOn: true, budget: 4096 } }
    expect(reasoningRequestParams(resolveReasoning(prefs, 'gpt-oss-120b', { efforts: ['low', 'medium', 'high'] })))
      .toEqual({ reasoning_effort: 'high' })
  })

  it('a saved Off on a model that cannot turn thinking off becomes the nearest level', () => {
    const prefs = { 'gpt-oss-120b': { effort: 'none' as const, budgetOn: false, budget: 1 } }
    expect(resolveReasoning(prefs, 'gpt-oss-120b', { efforts: ['low', 'medium', 'high'] })!.effort).toBe('low')
  })
})

describe('per-model storage', () => {
  it('remembers each model separately', () => {
    let prefs = setReasoningChoice({}, 'a', { effort: 'high', budgetOn: false, budget: 1 })
    prefs = setReasoningChoice(prefs, 'b', { effort: 'low', budgetOn: true, budget: 2048 })
    expect(prefs.a.effort).toBe('high')
    expect(prefs.b).toEqual({ effort: 'low', budgetOn: true, budget: 2048 })
  })

  it('is bounded: the least recently changed model is dropped past the cap', () => {
    let prefs = {}
    for (let i = 0; i < REASONING_PREFS_MAX + 10; i++) {
      prefs = setReasoningChoice(prefs, `m${i}`, { effort: 'low', budgetOn: false, budget: 1 })
    }
    // Touching m10 moves it to the young end, so it survives the next push.
    prefs = setReasoningChoice(prefs, 'm10', { effort: 'high', budgetOn: false, budget: 1 })
    prefs = setReasoningChoice(prefs, 'new', { effort: 'high', budgetOn: false, budget: 1 })
    const keys = Object.keys(prefs)
    expect(keys).toHaveLength(REASONING_PREFS_MAX)
    expect(keys).toContain('m10')
    expect(keys).not.toContain('m11')
    expect(keys.at(-1)).toBe('new')
  })

  it('survives corrupt or hostile storage', () => {
    for (const raw of [null, '', 'not json', '[]', '42', '"x"', 'null', '{"a":null}', '{"a":{"effort":"max"}}']) {
      expect(parseReasoningPrefs(raw)).toEqual({})
    }
    expect(parseReasoningPrefs('{"a":{"effort":"low","budgetOn":"yes","budget":-5}}'))
      .toEqual({ a: { effort: 'low', budgetOn: false, budget: DEFAULT_THINKING_BUDGET } })
  })

  it('caps an oversized stored map to the newest entries', () => {
    const big: Record<string, unknown> = {}
    for (let i = 0; i < 500; i++) big[`m${i}`] = { effort: 'low', budgetOn: false, budget: 1 }
    const keys = Object.keys(normalizeReasoningPrefs(big))
    expect(keys).toHaveLength(REASONING_PREFS_MAX)
    expect(keys.at(-1)).toBe('m499')
  })
})
