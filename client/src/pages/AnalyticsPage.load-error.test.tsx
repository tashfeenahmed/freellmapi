// @vitest-environment jsdom
//
// #2385: a failed analytics query must not render as an empty install
// ($0.00, 0%, "No data"). The page says it failed and offers a retry.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import AnalyticsPage from './AnalyticsPage'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

let root: Root
let container: HTMLDivElement
let failing: boolean

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  failing = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  apiFetchMock.mockReset()
  apiFetchMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/analytics/summary')) {
      if (failing) throw new Error('Failed to fetch')
      return { totalRequests: 12, successRate: 90, totalInputTokens: 0, totalOutputTokens: 0, avgLatencyMs: 100, estimatedCostSavings: 1 }
    }
    if (url.startsWith('/api/analytics/wrapped')) return { active: false }
    if (url.startsWith('/api/cache/stats')) return { enabled: false }
    if (url.startsWith('/api/analytics/requests')) return { rows: [], total: 0 }
    if (url.startsWith('/api/analytics/error-distribution')) return { byStatus: [], byPlatform: [] }
    if (url.startsWith('/api/analytics/search')) return { totals: { searches: 0 } }
    return []
  })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function flush() {
  for (let i = 0; i < 8; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

describe('AnalyticsPage load errors (#2385)', () => {
  it('shows an error with a retry instead of zeros', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <I18nProvider initialLocale="en">
            <MemoryRouter><AnalyticsPage /></MemoryRouter>
          </I18nProvider>
        </QueryClientProvider>,
      )
    })
    await flush()
    expect(container.textContent).toContain("Couldn't load analytics")
    expect(container.textContent).not.toContain('$0.00')
    expect(container.textContent).not.toContain('No data')

    failing = false
    const retry = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Try again'))
    expect(retry).toBeDefined()
    await act(async () => { retry!.click() })
    await flush()
    expect(container.textContent).not.toContain("Couldn't load analytics")
  })
})
