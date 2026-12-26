// @vitest-environment jsdom
//
// #2384: PUT /api/settings/unify replaces the whole overrides object. The
// alias form must build its write on a fresh read, stay off while the unify
// query has not loaded, and the on/off switch must write to the chain the
// page loaded.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import ModelDetailPage from './ModelDetailPage'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

let root: Root
let container: HTMLDivElement
let unifyFails: boolean
let serverOverrides: { merges: { into: string; keys: string[] }[]; splits: { member: string }[] }
let puts: Array<{ url: string; body: unknown }>

const rows = [{
  modelDbId: 5, platform: 'groq', modelId: 'llama-x', displayName: 'Llama X', canonicalId: 'llama-x',
  priority: 1, enabled: true, keyCount: 1, intelligenceRank: 1, speedRank: 1, sizeLabel: 'Large',
  rpmLimit: null, rpdLimit: null, monthlyTokenBudget: '0', contextWindow: 128000,
  supportsVision: false, supportsTools: true, penalty: 0, rateLimitHits: 0,
}]

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  ;(globalThis as unknown as Record<string, unknown>).__SERVER_PORT__ = '3001'
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  unifyFails = false
  serverOverrides = { merges: [], splits: [{ member: 'groq:other' }] }
  puts = []
  apiFetchMock.mockReset()
  apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      puts.push({ url, body: JSON.parse(String(init.body)) })
      return { success: true }
    }
    if (url === '/api/settings/unify') {
      if (unifyFails) throw new Error('Failed to fetch')
      return { enabled: true, overrides: structuredClone(serverOverrides) }
    }
    if (url === '/api/profiles/active') return { activeProfileId: 3 }
    if (url === '/api/fallback?profile=3') return rows
    if (url === '/api/fallback/routing') return { strategy: 'balanced', scores: [] }
    if (url === '/api/fallback/rate-limit-usage') return { rows: [] }
    if (url === '/api/settings/api-key') return { apiKey: 'sk-test' }
    if (url === '/api/settings/proxy') return { proxyUrl: '', enabled: true, bypassPlatforms: [] }
    return {}
  })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function flush() {
  for (let i = 0; i < 8; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } })
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <MemoryRouter initialEntries={['/models/chat/llama-x']}>
            <Routes><Route path="/models/chat/:id" element={<ModelDetailPage />} /></Routes>
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    )
  })
}

function aliasInput(): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('input[placeholder="custom:my-alias"]')
  if (!input) throw new Error('alias input not found')
  return input
}

describe('ModelDetailPage writes (#2384)', () => {
  it('adds an alias on top of a fresh read, keeping merges and splits made elsewhere', async () => {
    mount()
    await flush()
    // Another tab adds a merge after this page loaded.
    serverOverrides = { merges: [{ into: 'Other', keys: ['custom:other'] }], splits: [{ member: 'groq:other' }] }

    const input = aliasInput()
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(input, 'custom:my-llama')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const add = [...container.querySelectorAll('button')].find(b => b.textContent === 'Add')
    await act(async () => { add!.click() })
    await flush()

    const put = puts.find(p => p.url === '/api/settings/unify')
    expect(put?.body).toEqual({
      overrides: {
        merges: [{ into: 'Other', keys: ['custom:other'] }, { into: 'Llama X', keys: ['custom:my-llama'] }],
        splits: [{ member: 'groq:other' }],
      },
    })
  })

  it('keeps the alias form off when the unify settings did not load', async () => {
    unifyFails = true
    mount()
    await flush()
    expect(aliasInput().disabled).toBe(true)
    expect(container.textContent).toContain("Couldn't load the saved aliases.")
  })

  it('writes the on/off switch to the loaded chain, one row only', async () => {
    mount()
    await flush()
    const toggle = container.querySelector<HTMLElement>('[data-slot="switch"]')
    expect(toggle).not.toBeNull()
    await act(async () => { toggle!.click() })
    await flush()
    const put = puts.find(p => p.url.startsWith('/api/fallback'))
    expect(put).toEqual({ url: '/api/fallback?profile=3', body: [{ modelDbId: 5, priority: 1, enabled: false }] })
  })
})
