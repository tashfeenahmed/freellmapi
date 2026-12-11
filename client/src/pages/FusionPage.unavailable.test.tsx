// @vitest-environment jsdom
//
// #2384: a saved panel member that the picker no longer lists (turned off, no
// key, or unified) used to stay in the panel with no row to untick it.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import FusionPage from './FusionPage'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

let root: Root
let container: HTMLDivElement
let saved: unknown

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  saved = null
  const config = { mode: 'explicit', models: ['live-model', 'gone-model'], judge: null, k: 4, strategy: 'synthesize', expose_panel: false }
  apiFetchMock.mockReset()
  apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/api/settings/fusion' && init?.method === 'PUT') {
      saved = JSON.parse(String(init.body))
      return { config: saved, maxK: 8 }
    }
    if (url === '/api/settings/fusion') return { config, maxK: 8 }
    if (url === '/api/settings/unify') return { enabled: false }
    if (url === '/api/fallback') {
      return [
        { modelDbId: 1, platform: 'groq', modelId: 'live-model', displayName: 'Live Model', enabled: true, keyCount: 1 },
        { modelDbId: 2, platform: 'groq', modelId: 'gone-model', displayName: 'Gone Model', enabled: false, keyCount: 1 },
      ]
    }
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

describe('FusionPage unavailable panel members (#2384)', () => {
  it('lists a hidden member as unavailable and lets the person remove it', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <I18nProvider initialLocale="en"><MemoryRouter><FusionPage /></MemoryRouter></I18nProvider>
        </QueryClientProvider>,
      )
    })
    await flush()
    expect(container.textContent).toContain('Not available now')
    expect(container.textContent).toContain('Gone Model')

    const remove = [...container.querySelectorAll('button')].find(b => b.textContent === 'Remove')
    expect(remove).toBeDefined()
    await act(async () => { remove!.click() })
    await flush()
    expect(container.textContent).not.toContain('Not available now')

    const save = [...document.querySelectorAll('button')].find(b => b.textContent === 'Save')
    expect(save).toBeDefined()
    await act(async () => { save!.click() })
    await flush()
    expect((saved as { models: string[] }).models).toEqual(['live-model'])
  })
})
