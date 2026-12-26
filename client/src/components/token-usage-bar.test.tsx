// @vitest-environment jsdom
// #2226: the header reads remaining + used = budget, usage on models with no
// published quota is not taken off the pool, and the all-models total sits in
// the tooltip only.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nProvider } from '@/i18n'
import { TokenUsageBar } from './token-usage-bar'
import type { TokenUsageData } from '@/lib/routing'

let root: Root
let container: HTMLDivElement

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  // jsdom has no ResizeObserver; the legend only uses it to size the collapse.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
})
beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function render(data: TokenUsageData) {
  act(() => root.render(<I18nProvider><TokenUsageBar data={data} /></I18nProvider>))
  const header = container.querySelector('h2')!.nextElementSibling as HTMLElement
  const bar = container.querySelector('.h-2\\.5') as HTMLElement
  const widths = Array.from(bar.children).map(el => parseFloat((el as HTMLElement).style.width))
  return { header, text: header.textContent!.replace(/\s*·\s*/g, ' · ').replace(/\s+/g, ' ').trim(), widths }
}

const m = (platform: string, modelId: string, rank: number, budget: number, used: number) =>
  ({ displayName: modelId, platform, modelId, intelligenceRank: rank, budget, used })

describe('TokenUsageBar header (#2226)', () => {
  it('shows the issue numbers so remaining + used = budget', () => {
    const { header, text, widths } = render({
      totalBudget: 535_000_000,
      totalUsed: 41_600_000,
      cappedUsed: 900_000,
      models: [
        m('google', 'gemini-3.6-flash', 1, 3_000_000, 800_000),
        m('google', 'gemini-flash-lite', 2, 3_000_000, 100_000),
        m('groq', 'llama-70b', 3, 529_000_000, 0),
        m('nvidia', 'nim-big', 4, 0, 36_000_000),
        m('pollinations', 'openai', 5, 0, 4_700_000),
      ],
    })
    expect(text).toBe('534.1M remaining · 100% of 535.0M · 900.0K used')
    const hint = header.querySelector('[title]')!.getAttribute('title')!
    expect(hint).toContain('41.6M')
    expect(widths.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 6)
  })

  it('never goes past 100% when a model is over its own budget', () => {
    const { text, widths } = render({
      totalBudget: 4_000_000,
      totalUsed: 6_000_000,
      models: [m('groq', 'over', 1, 1_000_000, 5_000_000), m('google', 'fine', 2, 3_000_000, 1_000_000)],
    })
    expect(text).toBe('2.0M remaining · 50% of 4.0M · 2.0M used')
    expect(widths.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 6)
  })

  it('shows 0 of 0 with the all-models total in the tooltip when no model has a quota', () => {
    const { header, text, widths } = render({
      totalBudget: 0,
      totalUsed: 36_000_000,
      models: [m('nvidia', 'nim', 1, 0, 36_000_000)],
    })
    expect(text).toBe('0 remaining · 0% of 0 · 0 used')
    expect(header.querySelector('[title]')!.getAttribute('title')).toContain('36.0M')
    expect(widths).toEqual([])
    expect(container.textContent).toContain('+1')
  })

  it('works against an older API without cappedUsed', () => {
    const { text } = render({
      totalBudget: 535_000_000,
      totalUsed: 41_600_000,
      models: [
        m('google', 'gemini-3.6-flash', 1, 3_000_000, 800_000),
        m('google', 'gemini-flash-lite', 2, 3_000_000, 100_000),
        m('groq', 'llama-70b', 3, 529_000_000, 0),
        m('nvidia', 'nim-big', 4, 0, 36_000_000),
      ],
    })
    expect(text).toBe('534.1M remaining · 100% of 535.0M · 900.0K used')
  })
})
