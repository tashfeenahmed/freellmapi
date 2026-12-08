// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { WrappedButton, WrappedDialog } from './wrapped-dialog'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))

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

  // Answer by URL.
  function routeApi(other: () => Promise<unknown>, video: Record<string, unknown> = {}) {
    vi.mocked(apiFetch).mockImplementation(((path: string, init?: RequestInit) => {
      if (path.startsWith('/api/analytics/wrapped/video/preview')) return Promise.resolve(video.preview ?? PREVIEW)
      if (path === '/api/analytics/wrapped/video/status') return Promise.resolve(video.status ?? { video: null })
      if (path === '/api/analytics/wrapped/video' && init?.method === 'POST') return Promise.resolve(video.post)
      return other()
    }) as typeof apiFetch)
  }

  const button = (text: string) =>
    [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)

  it('shows loading skeleton while fetching', async () => {
    vi.mocked(apiFetch).mockImplementation(() => new Promise(() => {}))
    await renderDialog(true)
    expect(document.body.querySelector('[data-slot="skeleton"]')).not.toBeNull()
  })

  it('video tab lists what is sent, shows the exact data, and sends only on the button', async () => {
    routeApi(() => Promise.reject(new Error('unexpected')), {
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
    routeApi(() => Promise.reject(new Error('unexpected')), { preview: { ...PREVIEW, video }, status: { video, status: 'ready' } })
    await renderDialog(true)
    await flush()
    await flush()
    expect(document.body.textContent).toContain('Your Wrapped is ready')
    expect(document.body.textContent).not.toContain('Make my Wrapped')
  })

  it('shows the empty state when there is no activity this year', async () => {
    routeApi(() => Promise.reject(new Error('unexpected')), { preview: { ...PREVIEW, payload: null } })
    await renderDialog(true)
    await flush()
    expect(document.body.textContent).toContain('No activity yet')
    expect(document.body.textContent).not.toContain('Make my Wrapped')
  })

  it('the Analytics button reads "2026 Wrapped" with a NEW badge', async () => {
    const onClick = vi.fn()
    await act(async () => {
      root.render(<I18nProvider><WrappedButton onClick={onClick} /></I18nProvider>)
    })
    const b = container.querySelector('button')!
    expect(b.textContent).toBe('2026 WrappedNEW')
    await act(async () => { b.click() })
    expect(onClick).toHaveBeenCalledOnce()
  })
})
