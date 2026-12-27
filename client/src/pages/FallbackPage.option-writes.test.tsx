// @vitest-environment jsdom
//
// #2384: writes from the Models page must not change settings the person did
// not touch. An option change must carry the real routing strategy (never the
// 'balanced' placeholder used before /routing answers), and Save must write to
// the chain the page loaded.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import FallbackPage from './FallbackPage'
import type { FallbackEntry } from '@/lib/routing'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))
vi.mock('@/components/getting-started', () => ({ GettingStarted: () => null }))
vi.mock('@/components/chain-manager', () => ({ ChainManager: () => null }))
vi.mock('@/components/penalty-inspector', () => ({ PenaltyInspector: () => null }))
vi.mock('@/components/reliability-floor-control', () => ({ ReliabilityFloorControl: () => null }))
vi.mock('@/components/provider-moment-control', () => ({ ProviderMomentControl: () => null }))

function entry(modelDbId: number, enabled: boolean): FallbackEntry {
  return {
    modelDbId, modelId: `m-${modelDbId}`, displayName: `Model ${modelDbId}`,
    priority: modelDbId, effectivePriority: modelDbId, penalty: 0, rateLimitHits: 0,
    enabled, platform: 'google', intelligenceRank: 1, speedRank: 1, sizeLabel: 'Large',
    rpmLimit: null, rpdLimit: null, monthlyTokenBudget: '0', contextWindow: 128_000,
    supportsVision: false, supportsTools: true, keyCount: 1,
  } as FallbackEntry
}

let root: Root
let container: HTMLDivElement
let resolveRouting: ((value: unknown) => void) | null
let puts: Array<{ url: string; body: unknown }>

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  localStorage.setItem('freellmapi.routingMoreOptions.collapsed', '0')
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  resolveRouting = null
  puts = []
  apiFetchMock.mockReset()
  apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      puts.push({ url, body: JSON.parse(String(init.body)) })
      return { success: true }
    }
    if (url === '/api/profiles/active') return { activeProfileId: 7 }
    if (url === '/api/fallback?profile=7') return [entry(101, true), entry(102, true)]
    if (url === '/api/fallback/routing') return new Promise(resolve => { resolveRouting = resolve })
    if (url === '/api/fallback/token-usage') return { totalBudget: 0, totalUsed: 0, models: [] }
    if (url === '/api/fallback/rate-limit-usage') return { rows: [] }
    return {}
  })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  localStorage.clear()
})

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <MemoryRouter initialEntries={['/models/chat']}><FallbackPage /></MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    )
  })
  await flush()
}

function keySelect(): HTMLSelectElement {
  const select = [...container.querySelectorAll('select')].find(s => s.querySelector('option[value="round-robin"]'))
  if (!select) throw new Error('key selection select not found')
  return select as HTMLSelectElement
}

describe('FallbackPage writes (#2384)', () => {
  it('keeps option controls off until the real strategy is known, then sends it', async () => {
    await mount()
    expect(keySelect().disabled).toBe(true)

    await act(async () => { resolveRouting!({ strategy: 'smartest', scores: [], keySelectionStrategy: 'auto', exploreEnabled: false }) })
    await flush()
    expect(keySelect().disabled).toBe(false)

    const select = keySelect()
    await act(async () => {
      select.value = 'round-robin'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await flush()
    const routingPut = puts.find(p => p.url === '/api/fallback/routing')
    expect(routingPut?.body).toEqual({ strategy: 'smartest', keySelectionStrategy: 'round-robin' })
  })

  it('pins Save to the chain the page loaded', async () => {
    await mount()
    await act(async () => { resolveRouting!({ strategy: 'priority', scores: [], keySelectionStrategy: 'auto', exploreEnabled: false }) })
    await flush()
    // Stage a reorder (jump-to-rank, #1317): move the second model to rank 1.
    const rankButton = [...container.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'Jump to rank' && b.textContent === '2')
    expect(rankButton).toBeDefined()
    await act(async () => { rankButton!.click() })
    const input = container.querySelector('input[type="number"]') as HTMLInputElement
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setValue.call(input, '1')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    await flush()
    const save = [...container.querySelectorAll('button')].find(b => b.textContent === 'Save changes')
    expect(save).toBeDefined()
    await act(async () => { save!.click() })
    await flush()
    const savePut = puts.find(p => p.url.startsWith('/api/fallback?'))
    expect(savePut?.url).toBe('/api/fallback?profile=7')
    expect(puts.some(p => p.url === '/api/fallback')).toBe(false)
  })
})
