// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import type { ApiKey } from '../../../shared/types'
import {
  formatPauseReturnTime,
  pickSuggestedProviders,
  summarizePausedKeys,
  type CatalogProviderEntry,
} from '@/lib/paused-keys'
import { PausedKeysBanner } from './paused-keys-banner'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))

function fakeKey(over: Partial<ApiKey> & Pick<ApiKey, 'id' | 'platform'>): ApiKey {
  return {
    label: '',
    maskedKey: 'sk-***',
    baseUrl: null,
    keyless: false,
    exportable: true,
    status: 'healthy',
    enabled: true,
    createdAt: '2026-12-01 00:00:00',
    lastCheckedAt: null,
    lastHealthError: null,
    ...over,
  }
}

const CATALOG_PROVIDERS: CatalogProviderEntry[] = [
  { platform: 'groq', name: 'Groq', kind: 'chat', supportsChat: true, configured: true, modelCount: 12, bestRank: 15 },
  { platform: 'openrouter', name: 'OpenRouter', kind: 'chat', supportsChat: true, configured: false, modelCount: 24, bestRank: 5 },
  { platform: 'google', name: 'Google AI Studio', kind: 'chat', supportsChat: true, configured: false, modelCount: 10, bestRank: 3 },
  { platform: 'mistral', name: 'Mistral', kind: 'chat', supportsChat: true, configured: false, modelCount: 8, bestRank: 10 },
  { platform: 'cerebras', name: 'Cerebras', kind: 'chat', supportsChat: true, configured: false, modelCount: 6, bestRank: 12 },
  { platform: 'tavily', name: 'Tavily', kind: 'search', supportsChat: false, configured: false, modelCount: 0, bestRank: null },
  { platform: 'emptyprov', name: 'EmptyProv', kind: 'chat', supportsChat: true, configured: false, modelCount: 0, bestRank: null },
]

describe('paused-keys helpers', () => {
  it('counts enabled paused chat keys, ignores checkin and search keys, and finds soonest return time', () => {
    const now = 1_700_000_000_000
    const keys: ApiKey[] = [
      fakeKey({ id: 1, platform: 'groq', cooldowns: [{ modelId: 'm1', source: 'heuristic', expiresAtMs: now + 6 * 60_000, remainingMs: 6 * 60_000 }] }),
      fakeKey({ id: 2, platform: 'google', cooldowns: [{ modelId: 'm2', source: 'authoritative', expiresAtMs: now + 12 * 60_000, remainingMs: 12 * 60_000 }] }),
      fakeKey({ id: 3, platform: 'apinex', cooldowns: [{ modelId: 'm3', source: 'checkin', expiresAtMs: now + 60_000, remainingMs: 60_000 }] }),
      fakeKey({ id: 4, platform: 'mistral', enabled: false, cooldowns: [{ modelId: 'm4', source: 'heuristic', expiresAtMs: now + 30_000, remainingMs: 30_000 }] }),
      fakeKey({ id: 5, platform: 'tavily', cooldowns: [{ modelId: 's1', source: 'heuristic', expiresAtMs: now + 30_000, remainingMs: 30_000 }] }),
    ]
    const summary = summarizePausedKeys(keys, now)
    expect(summary.pausedCount).toBe(2)
    expect(summary.soonestResumeAtMs).toBe(now + 6 * 60_000)
    expect(summary.allReturnSameMinute).toBe(false)
    expect(summary.configuredProviderCount).toBe(3)

    const sameMinuteKeys: ApiKey[] = [
      fakeKey({ id: 1, platform: 'groq', cooldowns: [{ modelId: 'm1', source: 'heuristic', expiresAtMs: now + 6 * 60_000, remainingMs: 6 * 60_000 }] }),
      fakeKey({ id: 2, platform: 'google', cooldowns: [{ modelId: 'm2', source: 'authoritative', expiresAtMs: now + 6 * 60_000 + 5_000, remainingMs: 6 * 60_000 + 5_000 }] }),
    ]
    expect(summarizePausedKeys(sameMinuteKeys, now).allReturnSameMinute).toBe(true)
  })

  it('formats 12-hour times without a leading zero and preserves 24-hour locales', () => {
    const evening = new Date(2026, 11, 2, 20, 21, 0).getTime()
    const morning = new Date(2026, 11, 2, 8, 5, 0).getTime()
    expect(formatPauseReturnTime(evening, 'en-US')).toBe('8:21 PM')
    expect(formatPauseReturnTime(morning, 'en-US')).toBe('8:05 AM')
    expect(formatPauseReturnTime(evening, 'en-GB')).toBe('20:21')
    expect(formatPauseReturnTime(morning, 'en-GB')).toBe('08:05')
  })

  it('picks top unconfigured chat providers from runtime catalog data without hard-coding names', () => {
    const picked = pickSuggestedProviders(CATALOG_PROVIDERS, 3)
    expect(picked.map(p => p.platform)).toEqual(['openrouter', 'google', 'mistral'])
  })
})

describe('PausedKeysBanner', () => {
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

  async function mount(keys: ApiKey[], onAddProvider = vi.fn()) {
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/keys') return keys
      if (path === '/api/keys/providers') return { providers: CATALOG_PROVIDERS }
      return {}
    })
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <I18nProvider initialLocale="en">
              <PausedKeysBanner onAddProvider={onAddProvider} />
            </I18nProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
    for (let i = 0; i < 6; i++) {
      await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    }
    return { onAddProvider }
  }

  it('renders nothing when no keys are paused', async () => {
    await mount([fakeKey({ id: 1, platform: 'groq' })])
    expect(container.querySelector('[data-testid="paused-keys-banner"]')).toBeNull()
  })

  it('shows calm paused message, return time, low-provider catalog suggestions, and no border lines', async () => {
    const resumeAt = Date.now() + 8 * 60_000
    const expectedTime = formatPauseReturnTime(resumeAt)
    const { onAddProvider } = await mount([
      fakeKey({
        id: 1,
        platform: 'groq',
        cooldowns: [{ modelId: 'llama-3.3-70b', source: 'heuristic', expiresAtMs: resumeAt, remainingMs: 8 * 60_000 }],
      }),
    ])

    const banner = container.querySelector('[data-testid="paused-keys-banner"]') as HTMLElement
    expect(banner).not.toBeNull()
    expect(banner.textContent).toContain(`1 key is paused by free limits. It comes back at ${expectedTime}.`)
    expect(banner.textContent).toContain('More providers mean fewer pauses.')
    expect(banner.textContent).toContain('OpenRouter')
    expect(banner.textContent).toContain('Google AI Studio')
    expect(banner.textContent).toContain('Add more providers')
    expect(banner.textContent).not.toMatch(/keyless/i)
    expect(banner.textContent).not.toContain('—')
    expect(banner.className).not.toMatch(/\bborder\b/)

    const openRouterBtn = [...banner.querySelectorAll('button')].find(b => b.textContent?.includes('OpenRouter'))!
    act(() => { openRouterBtn.click() })
    expect(onAddProvider).toHaveBeenCalledWith('openrouter')
  })

  it('says "The first comes back at" when paused keys return at different minutes, and "They come back at" when all share the same minute', async () => {
    const baseMinute = Math.ceil((Date.now() + 8 * 60_000) / 60_000) * 60_000
    const expectedTime = formatPauseReturnTime(baseMinute)

    // Different return minutes (8m vs 14m)
    await mount([
      fakeKey({ id: 1, platform: 'groq', cooldowns: [{ modelId: 'm1', source: 'heuristic', expiresAtMs: baseMinute, remainingMs: 8 * 60_000 }] }),
      fakeKey({ id: 2, platform: 'google', cooldowns: [{ modelId: 'm2', source: 'heuristic', expiresAtMs: baseMinute + 6 * 60_000, remainingMs: 14 * 60_000 }] }),
    ])
    const diffBanner = container.querySelector('[data-testid="paused-keys-banner"]') as HTMLElement
    expect(diffBanner.textContent).toContain(`2 keys are paused by free limits. The first comes back at ${expectedTime}.`)

    // Same return minute
    client.clear()
    await mount([
      fakeKey({ id: 1, platform: 'groq', cooldowns: [{ modelId: 'm1', source: 'heuristic', expiresAtMs: baseMinute + 5_000, remainingMs: 8 * 60_000 }] }),
      fakeKey({ id: 2, platform: 'google', cooldowns: [{ modelId: 'm2', source: 'heuristic', expiresAtMs: baseMinute + 20_000, remainingMs: 8 * 60_000 }] }),
    ])
    const sameBanner = container.querySelector('[data-testid="paused-keys-banner"]') as HTMLElement
    expect(sameBanner.textContent).toContain(`2 keys are paused by free limits. They come back at ${expectedTime}.`)
  })

  it('hides the low-provider hint once three or more providers are configured', async () => {
    const resumeAt = Math.ceil((Date.now() + 10 * 60_000) / 60_000) * 60_000
    await mount([
      fakeKey({ id: 1, platform: 'groq', cooldowns: [{ modelId: 'm1', source: 'heuristic', expiresAtMs: resumeAt, remainingMs: 10 * 60_000 }] }),
      fakeKey({ id: 2, platform: 'google', cooldowns: [{ modelId: 'm2', source: 'heuristic', expiresAtMs: resumeAt + 3 * 60_000, remainingMs: 13 * 60_000 }] }),
      fakeKey({ id: 3, platform: 'mistral' }),
    ])

    const banner = container.querySelector('[data-testid="paused-keys-banner"]') as HTMLElement
    expect(banner).not.toBeNull()
    expect(banner.textContent).toContain('2 keys are paused by free limits. The first comes back at')
    expect(banner.querySelector('[data-testid="paused-keys-suggestions"]')).toBeNull()
  })
})
