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
  id: 1, platform: 'groq', label: 'Key', maskedKey: 'gsk_…1111', baseUrl: null,
  status: 'healthy', enabled: true, keyless: false, exportable: true, priority: 0,
  createdAt: '2026-10-01 00:00:00', lastCheckedAt: null, lastHealthError: null, ...over,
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
  for (let i = 0; i < 2; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

describe('ProviderList key priority controls (#2632)', () => {
  it('shows priority badges and accessible Move up/down controls that call PUT /api/keys/reorder', async () => {
    const keys = [
      apiKey({ id: 10, label: 'First', maskedKey: 'gsk_…1111', priority: 1 }),
      apiKey({ id: 20, label: 'Second', maskedKey: 'gsk_…2222', priority: 2 }),
    ]
    const mockApi = vi.mocked(apiFetch).mockReset().mockImplementation(async (path: string) => {
      if (path === '/api/keys') return keys
      if (path === '/api/health') return { platforms: [], keys: [], quotaStates: [] }
      if (path === '/api/settings/proxy') return { proxyUrl: '', enabled: false, bypassPlatforms: [], active: false }
      if (path === '/api/keys/reorder') return { ok: true, keyIds: [20, 10] }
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

    expect(container.textContent).toContain('#1')
    expect(container.textContent).toContain('#2')

    const moveUpButtons = [...container.querySelectorAll('button[aria-label="Move up"]')] as HTMLButtonElement[]
    const moveDownButtons = [...container.querySelectorAll('button[aria-label="Move down"]')] as HTMLButtonElement[]
    expect(moveUpButtons).toHaveLength(2)
    expect(moveDownButtons).toHaveLength(2)
    expect(moveUpButtons[0].disabled).toBe(true)
    expect(moveDownButtons[1].disabled).toBe(true)
    expect(moveUpButtons[1].disabled).toBe(false)

    await act(async () => { moveUpButtons[1].click() })
    await flush()

    expect(mockApi).toHaveBeenCalledWith('/api/keys/reorder', {
      method: 'PUT',
      body: JSON.stringify({ platform: 'groq', keyIds: [20, 10] }),
    })
  })
})
