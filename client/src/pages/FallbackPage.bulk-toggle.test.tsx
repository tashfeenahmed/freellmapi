// @vitest-environment jsdom
//
// #2375: "Enable all / Disable all" on the Models page acts on the shown
// (filtered) rows only, so it must say how many models change before it does
// anything, and offer an Undo that puts exactly those rows back.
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

type Item = { modelDbId: number; priority: number; enabled: boolean }

function entry(modelDbId: number, modelId: string, enabled: boolean): FallbackEntry {
  return {
    modelDbId, modelId, displayName: modelId,
    priority: modelDbId, effectivePriority: modelDbId, penalty: 0, rateLimitHits: 0,
    enabled, platform: 'google', intelligenceRank: 1, speedRank: 1, sizeLabel: 'Large',
    rpmLimit: null, rpdLimit: null, monthlyTokenBudget: '0', contextWindow: 128_000,
    supportsVision: false, supportsTools: true, keyCount: 1,
  } as FallbackEntry
}

let root: Root
let container: HTMLDivElement
let server: FallbackEntry[]
let puts: Array<{ url: string; body: Item[] }>

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  server = [
    entry(101, 'gemini-a', true),
    entry(102, 'gemini-b', false),
    entry(103, 'llama-c', true),
    entry(104, 'gemini-d', true),
  ]
  puts = []
  apiFetchMock.mockReset()
  apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT' && url.startsWith('/api/fallback')) {
      const body = JSON.parse(String(init.body)) as Item[]
      puts.push({ url, body })
      for (const item of body) {
        const row = server.find(e => e.modelDbId === item.modelDbId)
        if (row) row.enabled = item.enabled
      }
      return { success: true }
    }
    if (url === '/api/profiles/active') return { activeProfileId: 7 }
    if (url === '/api/fallback?profile=7') return server.map(e => ({ ...e }))
    if (url === '/api/fallback/routing') return { strategy: 'balanced', scores: [] }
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

function button(text: string): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll('button')].find(b => b.textContent === text) as HTMLButtonElement | undefined
}

async function click(text: string) {
  const b = button(text)
  if (!b) throw new Error(`button not found: ${text}`)
  await act(async () => { b.click() })
  await flush()
}

async function search(value: string) {
  const input = container.querySelector('input[aria-label="Search models or providers…"]') as HTMLInputElement
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await flush()
}

function dialogText(): string {
  return document.body.querySelector('[data-slot="dialog-popup"]')?.textContent ?? ''
}

describe('FallbackPage bulk on/off (#2375)', () => {
  it('asks first, naming how many shown models change, and writes nothing on Cancel', async () => {
    await mount()
    await search('gemini')

    await click('Disable all')
    expect(dialogText()).toContain('Disable 2 models shown?')
    expect(dialogText()).toContain('Only the models shown in the list change.')
    expect(puts).toHaveLength(0)

    await click('Cancel')
    expect(puts).toHaveLength(0)
    expect(server.map(e => e.enabled)).toEqual([true, false, true, true])
  })

  it('changes only the shown rows, then Undo puts exactly those rows back', async () => {
    await mount()
    await search('gemini')

    await click('Disable all')
    const confirm = [...document.body.querySelectorAll('[data-slot="dialog-popup"] button')]
      .find(b => b.textContent === 'Disable all') as HTMLButtonElement
    await act(async () => { confirm.click() })
    await flush()

    // Only the shown models that were on are written, pinned to the chain.
    expect(puts).toEqual([{
      url: '/api/fallback?profile=7',
      body: [
        { modelDbId: 101, priority: 101, enabled: false },
        { modelDbId: 104, priority: 104, enabled: false },
      ],
    }])
    // llama-c is hidden by the search and keeps its flag.
    expect(server.map(e => e.enabled)).toEqual([false, false, true, false])
    expect(container.textContent).toContain('Disabled 2 models.')
    // Written like a switch: nothing is left waiting for Save.
    expect(container.textContent).not.toContain('Save changes')

    await click('Undo')
    expect(puts[1]).toEqual({
      url: '/api/fallback?profile=7',
      body: [
        { modelDbId: 101, priority: 101, enabled: true },
        { modelDbId: 104, priority: 104, enabled: true },
      ],
    })
    expect(server.map(e => e.enabled)).toEqual([true, false, true, true])
    expect(container.textContent).not.toContain('Disabled 2 models.')
  })

  it('counts and enables only the shown models that are off', async () => {
    await mount()
    await search('gemini')

    await click('Enable all')
    expect(dialogText()).toContain('Enable 1 models shown?')
    const confirm = [...document.body.querySelectorAll('[data-slot="dialog-popup"] button')]
      .find(b => b.textContent === 'Enable all') as HTMLButtonElement
    await act(async () => { confirm.click() })
    await flush()

    expect(puts.map(p => p.body)).toEqual([[{ modelDbId: 102, priority: 102, enabled: true }]])
    expect(container.textContent).toContain('Enabled 1 models.')

    await click('Undo')
    expect(puts.map(p => p.body)[1]).toEqual([{ modelDbId: 102, priority: 102, enabled: false }])
    expect(server.map(e => e.enabled)).toEqual([true, false, true, true])
  })
})
