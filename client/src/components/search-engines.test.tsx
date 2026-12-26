// @vitest-environment jsdom
// #1174: Models → Search lists the catalog's search engines in failover order,
// marks the first enabled one as default, badges Premium-first rows with the
// day they reach Free, and promotes an engine with PATCH priority 0.
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import type { SearchEngine } from '@/lib/search'
import { SearchEnginesView } from './search-engines'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))

const engine = (over: Partial<SearchEngine>): SearchEngine => ({
  id: 1, platform: 'tavily', engineId: 'tavily-search', displayName: 'Tavily', priority: 0,
  enabled: true, quotaLabel: '1,000 credits/month', creditsPerQuery: 1, features: null,
  premiumSince: null, keyCount: 1, healthyKeyCount: 1, searchesThisMonth: 0, ...over,
})

let root: Root
let container: HTMLDivElement
let client: QueryClient

beforeAll(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } } })
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); client.clear(); container.remove() })

async function flush() { for (let i = 0; i < 4; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) }) }
async function mount(engines: SearchEngine[], options: { fail?: string; missing?: string[]; syncError?: string } = {}) {
  vi.mocked(apiFetch).mockReset().mockImplementation(async (path: string) => {
    if (path === '/api/search/engines') { if (options.fail) throw new Error(options.fail); return engines }
    if (path === '/api/search/status') return {
      status: engines.some(e => e.enabled && e.healthyKeyCount > 0) ? 'ready' : 'needs_configuration',
      engines: engines.map(e => ({ engine: e.engineId, platform: e.platform, state: e.enabled ? e.healthyKeyCount > 0 ? 'ready' : 'needs_key' : 'disabled' })),
      missing_from_catalog: options.missing ?? [], catalog: { appliedVersion: 'test-catalog', appliedTier: 'monthly', lastSyncMs: null, lastError: options.syncError ?? null },
    }
    if (path.startsWith('/api/analytics/search')) return { total: 0, today: 3, successRate: 100, avgLatencyMs: 0, byEngine: [], series: [] }
    return {}
  })
  act(() => root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en">
        <MemoryRouter><SearchEnginesView /></MemoryRouter>
      </I18nProvider>
    </QueryClientProvider>
  ))
  await flush()
}

it('lists engines in priority order and marks the first enabled one as default', async () => {
  await mount([
    engine({ id: 2, platform: 'exa', engineId: 'exa-search', displayName: 'Exa', priority: 1, searchesThisMonth: 12 }),
    engine({ id: 1, searchesThisMonth: 40 }),
  ])
  const names = [...container.querySelectorAll('section span.font-mono')]
    .map(s => s.textContent)
    .filter(text => text?.endsWith('-search'))
  expect(names).toEqual(['tavily-search', 'exa-search'])
  expect(container.textContent).toContain('Default')
  // The month card sums the engine rows; today comes from the analytics call.
  expect(container.textContent).toContain('52 req this month')
  expect(container.textContent).toContain('3 req today')
})

it('badges a Premium-first engine with the day it reaches Free', async () => {
  const since = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString()
  await mount([engine({ id: 3, platform: 'firecrawl', engineId: 'firecrawl-search', displayName: 'Firecrawl', premiumSince: since })])
  expect(container.textContent).toMatch(/Premium · free from/)
})

it('promotes an engine to default with priority 0', async () => {
  await mount([engine({ id: 1 }), engine({ id: 2, platform: 'exa', engineId: 'exa-search', displayName: 'Exa', priority: 1 })])
  const button = [...container.querySelectorAll('button')].find(b => b.textContent === 'Make default')!
  act(() => { button.click() })
  await flush()
  const patch = vi.mocked(apiFetch).mock.calls.find(([, init]) => init?.method === 'PATCH')
  expect(patch?.[0]).toBe('/api/search/engines/2')
  expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ priority: 0 })
})

const cards = () => [...container.querySelectorAll('section')]
  .filter(s => s.querySelector('[role="switch"]')).map(s => s.querySelector('[role="switch"]')!.getAttribute('aria-label'))
const press = (label: string) => {
  const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
  expect(button).not.toBeNull()
  act(() => { button.click() })
}
const three = () => [
  engine({ id: 1 }),
  engine({ id: 2, platform: 'exa', engineId: 'exa-search', displayName: 'Exa', priority: 1, enabled: false }),
  engine({ id: 3, platform: 'brave', engineId: 'brave-search', displayName: 'Brave', priority: 2 }),
]

it('moves an engine one step, counting switched-off engines, and shows it at once (#2631)', async () => {
  await mount(three())
  let finish!: () => void
  vi.mocked(apiFetch).mockImplementation((path: string, init?: RequestInit) =>
    init?.method === 'PATCH' ? new Promise(resolve => { finish = () => resolve({}) }) : Promise.resolve(path.endsWith('/engines') ? three() : {}))
  press('Move up: Brave')
  await flush()
  // The save has not answered yet, the new order is already on screen.
  expect(cards()).toEqual(['Tavily', 'Brave', 'Exa'])
  const patch = vi.mocked(apiFetch).mock.calls.find(([, init]) => init?.method === 'PATCH')
  expect(patch?.[0]).toBe('/api/search/engines/3')
  expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ priority: 1 })
  act(() => finish()); await flush()
})

it('sends quick moves one at a time and refetches only after the last', async () => {
  await mount(three())
  const finish: Array<() => void> = []
  let reads = 0
  vi.mocked(apiFetch).mockImplementation((path: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') return new Promise(resolve => { finish.push(() => resolve({})) })
    if (path.endsWith('/engines')) reads++
    return Promise.resolve(path.endsWith('/engines') ? three() : {})
  })
  press('Move up: Brave'); await flush()
  press('Move up: Brave'); await flush()
  expect(cards()).toEqual(['Brave', 'Tavily', 'Exa'])
  expect(finish).toHaveLength(1)
  act(() => finish[0]()); await flush()
  expect(finish).toHaveLength(2)
  expect(reads).toBe(0)
  expect(cards()).toEqual(['Brave', 'Tavily', 'Exa'])
  act(() => finish[1]()); await flush()
  expect(reads).toBe(1)
})

it('puts the order back when a move cannot be saved', async () => {
  await mount(three())
  const answer = vi.mocked(apiFetch).getMockImplementation()!
  vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') throw new Error('HTTP 500')
    return answer(path, init)
  })
  press('Move down: Tavily'); await flush()
  expect(cards()).toEqual(['Tavily', 'Exa', 'Brave'])
})

it('cannot move the first engine up or the last one down', async () => {
  await mount(three())
  expect(container.querySelector<HTMLButtonElement>('button[aria-label="Move up: Tavily"]')!.disabled).toBe(true)
  expect(container.querySelector<HTMLButtonElement>('button[aria-label="Move down: Brave"]')!.disabled).toBe(true)
})

it('counts healthy keys only where the number says something', async () => {
  await mount([
    engine({ id: 1 }),
    engine({ id: 2, platform: 'exa', engineId: 'exa-search', displayName: 'Exa', priority: 1, keyCount: 3, healthyKeyCount: 2 }),
    engine({ id: 3, platform: 'brave', engineId: 'brave-search', displayName: 'Brave', priority: 2, keyCount: 0, healthyKeyCount: 0 }),
  ])
  expect(container.textContent?.match(/Healthy keys: \d+\/\d+/g)).toEqual(['Healthy keys: 2/3'])
})

it('tests the selected engine through the search test endpoint', async () => {
  await mount([engine({ id: 7 })])
  const button = [...container.querySelectorAll('button')].find(b => b.textContent === 'Test')!
  expect(button).toBeTruthy()
  act(() => button.click())
  await flush()
  const request = vi.mocked(apiFetch).mock.calls.find(([path]) => path === '/api/search/engines/7/test')
  expect(request?.[1]?.method).toBe('POST')
  expect(JSON.parse(String(request?.[1]?.body)).query).toBeTruthy()
})

it('shows the empty state before the catalog carries any engine', async () => {
  await mount([])
  expect(container.textContent).toContain('No search engines yet')
})

it('shows API errors and retry instead of claiming the catalog is empty', async () => {
  const options = { fail: 'HTTP 502' }; await mount([], options)
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('HTTP 502')
  expect(container.textContent).not.toContain('No search engines yet')
  expect(container.textContent).not.toContain('Add a search key')
  options.fail = ''
  const retry = [...container.querySelectorAll('button')].find(b => b.textContent === 'Try again')!
  act(() => retry.click()); await flush()
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(container.textContent).toContain('No search engines yet')
})

it('explains configured keys missing from the catalog without enrolling engines', async () => {
  await mount([], { missing: ['parallel', 'keenable'], syncError: 'signature verification failed' })
  expect(container.textContent).toContain('Parallel, Keenable')
  expect(container.textContent).toContain('30 days')
  expect(container.textContent).toContain('test-catalog')
  expect(container.textContent).toContain('signature verification failed')
  expect(container.querySelector('a[href="/premium"]')).not.toBeNull()
  expect(container.querySelector('a[href="/keys"]')).not.toBeNull()
  expect(vi.mocked(apiFetch).mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true)
})

it('shows a status-endpoint failure instead of using the generic add-key hint', async () => {
  await mount([engine({})])
  vi.mocked(apiFetch).mockImplementation(async path => {
    if (path === '/api/search/status') throw new Error('HTTP 404')
    if (path === '/api/search/engines') return [engine({})]
    return {}
  })
  await act(async () => { await client.invalidateQueries({ queryKey: ['search-status'] }) }); await flush()
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('HTTP 404')
  expect(container.textContent).not.toContain('No search engines yet')
})

it('treats a malformed status response as an API problem, not an empty catalog', async () => {
  await mount([engine({})])
  vi.mocked(apiFetch).mockImplementation(async path => path === '/api/search/engines' ? [engine({})] : {})
  await act(async () => { await client.invalidateQueries({ queryKey: ['search-status'] }) }); await flush()
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Invalid search-status response')
  expect(container.textContent).not.toContain('No search engines yet')
})
