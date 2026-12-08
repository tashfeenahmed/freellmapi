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

  const PREVIEW = {
    year: 2026,
    payload: {
      period: { from: '2026-03-14', to: '2026-12-08' },
      totals: { requests: 53112, inputTokens: 1, outputTokens: 1 },
      topProviders: [{ provider: 'groq', requests: 100 }],
    },
    video: null,
  }

  // Answer by URL: the video tab reads /video/*, the card tab reads /wrapped?range=.
  function routeApi(card: () => Promise<unknown>, video: Record<string, unknown> = {}) {
    vi.mocked(apiFetch).mockImplementation(((path: string, init?: RequestInit) => {
      if (path.startsWith('/api/analytics/wrapped/video/preview')) return Promise.resolve(video.preview ?? PREVIEW)
      if (path === '/api/analytics/wrapped/video/status') return Promise.resolve(video.status ?? { video: null })
      if (path === '/api/analytics/wrapped/video' && init?.method === 'POST') return Promise.resolve(video.post)
      return card()
    }) as typeof apiFetch)
  }

  const button = (text: string) =>
    [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)

  async function openCardTab() {
    const tab = button('Quick card')
    expect(tab).toBeDefined()
    await act(async () => {
      tab!.click()
    })
    await flush()
  }

  it('shows loading skeleton while fetching', async () => {
    vi.mocked(apiFetch).mockImplementation(() => new Promise(() => {}))
    await renderDialog(true)
    expect(document.body.querySelector('[data-slot="skeleton"]')).not.toBeNull()
  })

  it('video tab lists what is sent, shows the exact data, and sends only on the button', async () => {
    routeApi(() => Promise.resolve(SAMPLE_WRAPPED), {
      post: {
        video: { id: 'AbCdEf123456', shareUrl: 'https://freellmapi.co/wrapped/AbCdEf123456', ownerUrl: 'https://freellmapi.co/wrapped/AbCdEf123456#key=k', expiresAt: '2027-01-07T00:00:00.000Z', createdAt: '2026-12-08T00:00:00.000Z' },
        status: 'queued', position: 3, etaSeconds: 1800,
      },
    })
    await renderDialog(true)
    await flush()
    const text = document.body.textContent ?? ''
    expect(text).toContain('Make your 2026 Wrapped')
    expect(text).toContain('Request and token totals')
    expect(text).toContain('No prompts or replies')
    expect(text).not.toMatch(/\bIP\b/)
    expect(vi.mocked(apiFetch).mock.calls.some(([p]) => p === '/api/analytics/wrapped/video')).toBe(false)

    await act(async () => {
      button('See the exact data')!.click()
    })
    expect(document.body.querySelector('pre')?.textContent).toContain('"requests": 53112')

    await act(async () => {
      [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('Make my Wrapped'))!.click()
    })
    await flush()
    expect(apiFetch).toHaveBeenCalledWith('/api/analytics/wrapped/video', expect.objectContaining({ method: 'POST' }))
    expect(document.body.textContent).toContain('#3 in line. About 30 min.')
    expect(document.body.textContent).toContain('https://freellmapi.co/wrapped/AbCdEf123456')
    const open = document.body.querySelector('a[href*="#key="]')
    expect(open?.textContent).toContain('Open my Wrapped')
  })

  it('video tab shows the existing link when this install already made one', async () => {
    const video = { id: 'AbCdEf123456', shareUrl: 'https://freellmapi.co/wrapped/AbCdEf123456', ownerUrl: 'https://freellmapi.co/wrapped/AbCdEf123456#key=k', expiresAt: null, createdAt: '2026-12-08T00:00:00.000Z' }
    routeApi(() => Promise.resolve(SAMPLE_WRAPPED), { preview: { ...PREVIEW, video }, status: { video, status: 'ready' } })
    await renderDialog(true)
    await flush()
    await flush()
    expect(document.body.textContent).toContain('Your Wrapped is ready')
    expect(document.body.textContent).not.toContain('Make my Wrapped')
  })

  it('shows empty state when totalRequests is 0', async () => {
    routeApi(() => Promise.resolve({ ...SAMPLE_WRAPPED, totalRequests: 0, topModels: [], topProviders: [] }))
    await renderDialog(true)
    await flush()
    await openCardTab()
    expect(document.body.textContent).toContain('No activity yet')
    expect(drawWrapped).not.toHaveBeenCalled()
  })

  it('shows error state with retry button and refetches on click', async () => {
    const card = vi.fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce(SAMPLE_WRAPPED)
    routeApi(card)

    await renderDialog(true)
    await flush()
    await openCardTab()
    expect(document.body.textContent).toContain('Failed to load Wrapped summary.')

    const retryBtn = [...document.body.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Retry'),
    )
    expect(retryBtn).toBeDefined()

    await act(async () => {
      retryBtn!.click()
    })
    await flush()
    expect(card).toHaveBeenCalledTimes(2)
    expect(drawWrapped).toHaveBeenCalled()
  })

  it('renders canvas, Download PNG, hides Share when unsupported, and switches 30d/90d', async () => {
    routeApi(() => Promise.resolve(SAMPLE_WRAPPED))

    await renderDialog(true)
    await flush()
    await openCardTab()

    expect(apiFetch).toHaveBeenCalledWith('/api/analytics/wrapped?range=90d')
    expect(drawWrapped).toHaveBeenCalled()
    expect(document.body.textContent).toContain('Download PNG')
    expect(button('Share')).toBeUndefined()

    const btn30d = button('30d')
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

    routeApi(() => Promise.resolve(SAMPLE_WRAPPED))
    await renderDialog(true)
    await flush()
    await openCardTab()

    expect(button('Share')).toBeDefined()
  })
})
