// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { drawWrapped, type WrappedData } from '@/lib/wrapped-canvas'
import { WrappedDialog } from './wrapped-dialog'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/wrapped-canvas', () => ({
  drawWrapped: vi.fn(() => Promise.resolve()),
}))

const SAMPLE_WRAPPED: WrappedData = {
  range: '90d',
  since: '2026-09-09T00:00:00.000Z',
  until: '2026-12-08T00:00:00.000Z',
  topModels: [{ name: 'Llama 3.3 70B', requests: 100, tokens: 50_000 }],
  topProviders: [{ name: 'groq', requests: 100, tokens: 50_000 }],
  tokens: { input: 30_000, output: 20_000, total: 50_000 },
  genre: { title: 'Provider Loyalist', reason: '100% of requests went to groq.' },
  totalRequests: 100,
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

describe('WrappedDialog', () => {
  let container: HTMLDivElement
  let root: Root

  beforeAll(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  })

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    vi.clearAllMocks()
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    vi.restoreAllMocks()
  })

  function renderDialog(open = true) {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    return act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <I18nProvider>
            <WrappedDialog open={open} onOpenChange={() => {}} />
          </I18nProvider>
        </QueryClientProvider>,
      )
    })
  }

  it('shows loading skeleton while fetching', async () => {
    vi.mocked(apiFetch).mockImplementation(() => new Promise(() => {}))
    await renderDialog(true)
    expect(document.body.querySelector('[data-slot="skeleton"]')).not.toBeNull()
  })

  it('shows empty state when totalRequests is 0', async () => {
    vi.mocked(apiFetch).mockResolvedValue({ ...SAMPLE_WRAPPED, totalRequests: 0, topModels: [], topProviders: [] })
    await renderDialog(true)
    await flush()
    expect(document.body.textContent).toContain('No activity yet')
    expect(drawWrapped).not.toHaveBeenCalled()
  })

  it('shows error state with retry button and refetches on click', async () => {
    vi.mocked(apiFetch)
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce(SAMPLE_WRAPPED)

    await renderDialog(true)
    await flush()
    expect(document.body.textContent).toContain('Failed to load Wrapped summary.')

    const retryBtn = [...document.body.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Retry'),
    )
    expect(retryBtn).toBeDefined()

    await act(async () => {
      retryBtn!.click()
    })
    await flush()
    expect(apiFetch).toHaveBeenCalledTimes(2)
    expect(drawWrapped).toHaveBeenCalled()
  })

  it('renders canvas, Download PNG, hides Share when unsupported, and switches 30d/90d', async () => {
    vi.mocked(apiFetch).mockResolvedValue(SAMPLE_WRAPPED)

    await renderDialog(true)
    await flush()

    expect(apiFetch).toHaveBeenCalledWith('/api/analytics/wrapped?range=90d')
    expect(drawWrapped).toHaveBeenCalled()
    expect(document.body.textContent).toContain('Download PNG')
    expect(document.body.textContent).not.toContain('Share')

    const btn30d = [...document.body.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === '30d',
    )
    expect(btn30d).toBeDefined()

    await act(async () => {
      btn30d!.click()
    })
    await flush()
    expect(apiFetch).toHaveBeenCalledWith('/api/analytics/wrapped?range=30d')
  })

  it('shows Share button when navigator.share + canShare support files', async () => {
    const shareMock = vi.fn(() => Promise.resolve())
    const canShareMock = vi.fn(() => true)
    Object.defineProperty(navigator, 'share', { value: shareMock, configurable: true })
    Object.defineProperty(navigator, 'canShare', { value: canShareMock, configurable: true })

    vi.mocked(apiFetch).mockResolvedValue(SAMPLE_WRAPPED)
    await renderDialog(true)
    await flush()

    expect(document.body.textContent).toContain('Share')
  })
})
