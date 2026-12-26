// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { ProviderList } from './provider-list'
import type { ApiKey } from '../../../../shared/types'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))

const apiKey = (over: Partial<ApiKey>): ApiKey => ({
  id: 1,
  platform: 'groq',
  label: 'Primary key',
  maskedKey: 'gsk_…1111',
  baseUrl: null,
  priority: 0,
  status: 'healthy',
  enabled: true,
  keyless: false,
  exportable: true,
  createdAt: '2026-10-01 00:00:00',
  lastCheckedAt: null,
  lastHealthError: null,
  ...over,
})

let root: Root
let container: HTMLDivElement
let client: QueryClient

beforeAll(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
beforeEach(() => {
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

async function flush() {
  for (let i = 0; i < 3; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

async function mount(keys: ApiKey[]) {
  vi.mocked(apiFetch).mockReset().mockImplementation(async (path: string) => {
    if (path === '/api/keys') return keys
    if (path === '/api/health') return { platforms: [], keys: [], quotaStates: [] }
    if (path === '/api/settings/proxy') return { proxyUrl: '', enabled: false, bypassPlatforms: [], active: false }
    return {}
  })
  act(() => root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en">
        <ProviderList onAddKey={() => {}} />
      </I18nProvider>
    </QueryClientProvider>,
  ))
  await flush()
}

describe('ProviderList key priority controls (#2632)', () => {
  it('hides priority badges and move buttons when a provider has only one key', async () => {
    await mount([apiKey({ id: 1 })])
    expect(container.querySelector('[data-testid="key-priority-1"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Move up"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Move down"]')).toBeNull()
  })

  it('shows priority badges and calls PUT /api/keys/reorder when moving a key down', async () => {
    await mount([
      apiKey({ id: 1, label: 'First', maskedKey: 'gsk_…1111', priority: 0 }),
      apiKey({ id: 2, label: 'Second', maskedKey: 'gsk_…2222', priority: 1 }),
    ])

    expect(container.querySelector('[data-testid="key-priority-1"]')?.textContent).toBe('#1')
    expect(container.querySelector('[data-testid="key-priority-2"]')?.textContent).toBe('#2')

    const moveUps = [...container.querySelectorAll('button[aria-label="Move up"]')] as HTMLButtonElement[]
    const moveDowns = [...container.querySelectorAll('button[aria-label="Move down"]')] as HTMLButtonElement[]
    expect(moveUps).toHaveLength(2)
    expect(moveDowns).toHaveLength(2)
    expect(moveUps[0].disabled).toBe(true)
    expect(moveDowns[1].disabled).toBe(true)

    await act(async () => { moveDowns[0].click() })
    await flush()

    expect(apiFetch).toHaveBeenCalledWith('/api/keys/reorder', {
      method: 'PUT',
      body: JSON.stringify({ platform: 'groq', keyIds: [2, 1] }),
    })
  })
})
