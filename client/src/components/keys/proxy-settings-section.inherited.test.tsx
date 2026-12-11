// @vitest-environment jsdom
//
// #2384: GET /api/settings/proxy reports the proxy in effect, which can come
// from HTTPS_PROXY, ALL_PROXY or the OS. The form shows it as a hint and must
// not save it back as the dashboard setting.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { ProxySettingsSection } from './proxy-settings-section'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

let root: Root
let container: HTMLDivElement
let puts: unknown[]

const settings = {
  proxyUrl: 'http://corp-proxy.local:3128',
  storedProxyUrl: '',
  proxySource: 'HTTPS_PROXY',
  proxyMode: 'forward',
  fetchRelayTokenConfigured: false,
  enabled: true,
  bypassPlatforms: [],
  active: true,
}

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  puts = []
  apiFetchMock.mockReset()
  apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/api/settings/proxy' && init?.method === 'PUT') {
      puts.push(JSON.parse(String(init.body)))
      return settings
    }
    if (url === '/api/settings/proxy') return settings
    return []
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en"><MemoryRouter><ProxySettingsSection /></MemoryRouter></I18nProvider>
      </QueryClientProvider>,
    )
  })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

describe('ProxySettingsSection with an inherited proxy (#2384)', () => {
  it('shows the inherited proxy as a hint and does not save it', async () => {
    await flush()
    const urlInput = container.querySelector<HTMLInputElement>('input.font-mono')!
    expect(urlInput.value).toBe('')
    expect(urlInput.placeholder).toBe('http://corp-proxy.local:3128')
    expect(container.textContent).toContain('In use from HTTPS_PROXY.')

    const save = [...container.querySelectorAll('button')].find(b => b.textContent === 'Save')
    expect(save).toBeDefined()
    await act(async () => { save!.click() })
    await flush()
    expect(puts).toHaveLength(1)
    expect(puts[0]).not.toHaveProperty('proxyUrl')
    expect(puts[0]).not.toHaveProperty('proxyMode')
  })
})
