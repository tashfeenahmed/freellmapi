// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { ApiKeyUsageSection } from './api-key-usage-section'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))

const REPORT = {
  range: '30d',
  since: '2026-11-03 00:00:00',
  totals: { requests: 5, successCount: 4, errorCount: 1, inputTokens: 300, outputTokens: 100, totalTokens: 400 },
  keys: [
    { id: 2, kind: 'client', name: 'mobile-app', maskedKey: 'vic_...beef', enabled: true, deleted: false,
      lastUsedHour: '2026-12-03 10:00:00', tokenShare: 0.75,
      requests: 3, successCount: 3, errorCount: 0, inputTokens: 225, outputTokens: 75, totalTokens: 300 },
    { id: 0, kind: 'unified', name: 'Unified key', maskedKey: null, enabled: true, deleted: false,
      lastUsedHour: '2026-12-02 09:00:00', tokenShare: 0.25,
      requests: 1, successCount: 1, errorCount: 0, inputTokens: 75, outputTokens: 25, totalTokens: 100 },
    { id: 7, kind: 'client', name: 'Deleted key #7', maskedKey: null, enabled: false, deleted: true,
      lastUsedHour: '2026-11-20 08:00:00', tokenShare: 0,
      requests: 1, successCount: 0, errorCount: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  ],
}

describe('ApiKeyUsageSection', () => {
  let root: Root
  let container: HTMLDivElement
  let client: QueryClient

  beforeAll(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  })

  beforeEach(() => {
    vi.mocked(apiFetch).mockReset()
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    client.clear()
    container.remove()
  })

  async function mount() {
    vi.mocked(apiFetch).mockImplementation(async () => REPORT)
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <I18nProvider initialLocale="en">
            <ApiKeyUsageSection />
          </I18nProvider>
        </QueryClientProvider>,
      )
    })
    for (let i = 0; i < 6; i++) {
      await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    }
  }

  it('loads the 30-day per-key report by default', async () => {
    await mount()
    expect(apiFetch).toHaveBeenCalledWith('/api/analytics/api-keys?range=30d')
  })

  it('shows the combined totals and one row per key with its share', async () => {
    await mount()
    const text = container.textContent ?? ''
    expect(text).toContain('Usage by API key')
    expect(text).toContain('80% success')
    const rows = Array.from(container.querySelectorAll('tbody tr'))
    expect(rows).toHaveLength(3)
    expect(rows[0].textContent).toContain('mobile-app')
    expect(rows[0].textContent).toContain('vic_...beef')
    expect(rows[0].textContent).toContain('75%')
    expect(rows[1].textContent).toContain('Unified key')
    expect(rows[2].textContent).toContain('deleted')
  })

  it('refetches when the period changes', async () => {
    await mount()
    const allTime = Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'All time')
    expect(allTime).toBeTruthy()
    await act(async () => { allTime!.click() })
    for (let i = 0; i < 4; i++) {
      await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    }
    expect(apiFetch).toHaveBeenCalledWith('/api/analytics/api-keys?range=all')
  })
})
