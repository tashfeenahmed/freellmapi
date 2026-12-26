// @vitest-environment jsdom
//
// Priority tiers editor (#2557): loads GET /api/profiles/:id/routing-tiers,
// edits tiers locally, and replaces the list with PUT on save.
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { buildTiersPayload, type RoutingTier } from '@/lib/routing-tiers'
import { RoutingTiersEditor } from './routing-tiers-editor'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

const here = path.dirname(fileURLToPath(import.meta.url))
const localeDir = path.join(here, '../i18n/locales')
const source = readFileSync(path.join(here, 'routing-tiers-editor.tsx'), 'utf8')

const chain = [
  { modelDbId: 2, priority: 1, enabled: true, platform: 'groq', modelId: 'alpha', displayName: 'Alpha', keyCount: 1 },
  { modelDbId: 1, priority: 2, enabled: true, platform: 'groq', modelId: 'beta', displayName: 'Beta', keyCount: 1 },
  { modelDbId: 4, priority: 4, enabled: true, platform: 'nvidia', modelId: 'keyless', displayName: 'Keyless', keyCount: 0 },
  { modelDbId: 3, priority: 3, enabled: false, platform: 'groq', modelId: 'off', displayName: 'Off', keyCount: 1 },
]

let root: Root
let container: HTMLDivElement
let client: QueryClient
let puts: Array<{ url: string; body: unknown }>

function mockApi(tiers: Record<number, RoutingTier[]>) {
  apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/api/profiles/active') return { activeProfileId: 7 }
    if (url.startsWith('/api/fallback')) return chain
    const match = url.match(/^\/api\/profiles\/(\d+)\/routing-tiers$/)
    if (match) {
      const profileId = Number(match[1])
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as Array<{ name: string; rank: number; modelDbIds: number[] }>
        puts.push({ url, body })
        return body.map((t, index) => ({ id: index + 100, profileId, ...t }))
      }
      return tiers[profileId] ?? []
    }
    return {}
  })
}

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  puts = []
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  apiFetchMock.mockReset()
})

afterEach(() => {
  act(() => root.unmount())
  client.clear()
  container.remove()
})

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

async function render() {
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en"><RoutingTiersEditor /></I18nProvider>
      </QueryClientProvider>,
    )
  })
  await flush()
}

function buttonWithLabel(label: string): HTMLButtonElement {
  const button = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === label)
  expect(button, `button "${label}"`).toBeTruthy()
  return button as HTMLButtonElement
}

function typeInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

async function openPicker(tierName: string) {
  const trigger = container.querySelector(`[aria-label="Add model: ${tierName}"]`) as HTMLButtonElement
  expect(trigger, `picker for ${tierName}`).toBeTruthy()
  await act(async () => { trigger.click() })
  await flush()
}
const optionEls = () => [...document.querySelectorAll('[role="option"]')] as HTMLButtonElement[]
const optionLabels = () => optionEls().map(o => o.textContent)
async function pickOption(label: string) {
  await act(async () => { optionEls().find(o => o.textContent?.startsWith(label))!.click() })
  await flush()
}

describe('RoutingTiersEditor (#2557)', () => {
  it('is collapsed with an Add tier button when a chain has no tiers', async () => {
    mockApi({ 7: [] })
    await render()
    expect(container.textContent).toContain('With no tiers, routing behaves as today.')
    buttonWithLabel('Add tier')
    expect(container.querySelector('[aria-expanded="true"]')).toBeNull()
    expect(apiFetchMock).toHaveBeenCalledWith('/api/profiles/7/routing-tiers')
  })

  it('loads existing tiers, edits name/membership and PUTs the replacement list', async () => {
    mockApi({
      7: [
        { id: 1, profileId: 7, name: 'Paid', rank: 1, modelDbIds: [] },
        { id: 2, profileId: 7, name: 'Free', rank: 2, modelDbIds: [] },
      ],
    })
    await render()
    expect(container.textContent).toContain('Priority tiers')
    expect(container.textContent).toContain('2 tiers')

    // Models outside the tiers are a count, not a list.
    expect(container.textContent).toContain('After the tiers: 2 other models')
    expect(container.textContent).not.toContain('Alpha')

    // No strategy or quota policy controls remain.
    expect(container.querySelectorAll('select')).toHaveLength(0)

    // Rename the first tier.
    const nameInputs = [...container.querySelectorAll('input[type="text"], input:not([type])')] as HTMLInputElement[]
    await act(async () => { typeInput(nameInputs[0], 'Premium') })
    await flush()

    // The picker offers only models that are on and have a key.
    await openPicker('Premium')
    expect(optionLabels()).toEqual(['Alphagroq', 'Betagroq'].map(label => expect.stringMatching(new RegExp(label, 'i'))))
    await pickOption('Alpha')
    // It stays open for the next one, without the model just added.
    expect(optionLabels()).toEqual([expect.stringMatching(/beta/i)])

    await act(async () => { buttonWithLabel('Save').click() })
    await flush()

    expect(puts).toHaveLength(1)
    expect(puts[0].url).toBe('/api/profiles/7/routing-tiers')
    expect(puts[0].body).toEqual([
      { name: 'Premium', rank: 1, modelDbIds: [2] },
      { name: 'Free', rank: 2, modelDbIds: [] },
    ])
  })

  it('moves a model that is already in another tier, and removes one', async () => {
    mockApi({
      7: [
        { id: 1, profileId: 7, name: 'Paid', rank: 1, modelDbIds: [2] },
        { id: 2, profileId: 7, name: 'Free', rank: 2, modelDbIds: [1] },
      ],
    })
    await render()
    await openPicker('Paid')
    await pickOption('Beta')
    await act(async () => { (container.querySelector('[aria-label="Remove Alpha"]') as HTMLButtonElement).click() })
    await act(async () => { buttonWithLabel('Save').click() })
    await flush()
    expect(puts[0].body).toEqual([
      { name: 'Paid', rank: 1, modelDbIds: [1] },
      { name: 'Free', rank: 2, modelDbIds: [] },
    ])
  })

  it('keeps a tiered model visible when it is off or has no key, and saves it unchanged', async () => {
    mockApi({ 7: [{ id: 1, profileId: 7, name: 'Paid', rank: 1, modelDbIds: [3, 4] }] })
    await render()
    expect(container.textContent).toMatch(/Offgroq, Disabled/i)
    expect(container.textContent).toMatch(/Keyless.*, no key/)
    const name = container.querySelector('input') as HTMLInputElement
    await act(async () => { typeInput(name, 'Mine') })
    await act(async () => { buttonWithLabel('Save').click() })
    await flush()
    expect(puts[0].body).toEqual([{ name: 'Mine', rank: 1, modelDbIds: [3, 4] }])
  })

  it('shows the server error inline when saving fails', async () => {
    mockApi({ 7: [] })
    await render()
    const original = apiFetchMock.getMockImplementation()!
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') throw new Error('Tier ranks must be unique within a profile')
      return original(url, init)
    })

    await act(async () => { buttonWithLabel('Add tier').click() })
    await flush()
    await act(async () => { buttonWithLabel('Save').click() })
    await flush()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Tier ranks must be unique within a profile')
  })

  it('resets staged edits and reloads tiers when the active chain changes', async () => {
    mockApi({
      7: [{ id: 1, profileId: 7, name: 'Paid', rank: 1, modelDbIds: [] }],
      8: [],
    })
    await render()
    const nameInput = () => container.querySelector('input[type="text"], input:not([type])') as HTMLInputElement
    expect(nameInput().value).toBe('Paid')

    // Stage an unsaved rename on chain 7.
    await act(async () => { typeInput(nameInput(), 'Unsaved') })
    await flush()
    expect(nameInput().value).toBe('Unsaved')

    // Switch the active chain: the draft is discarded and chain 8 loads fresh.
    const original = apiFetchMock.getMockImplementation()!
    apiFetchMock.mockImplementationOnce(async (url: string, init?: RequestInit) => (
      url === '/api/profiles/active' ? { activeProfileId: 8 } : original(url, init)
    ))
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['profiles', 'active'] })
    })
    await flush()
    expect(container.textContent).toContain('0 tiers')
    expect(container.textContent).not.toContain('Unsaved')
    expect(apiFetchMock).toHaveBeenCalledWith('/api/profiles/8/routing-tiers')
  })

  it('builds ranks from display order and keeps chain order for model ids', () => {
    const payload = buildTiersPayload(
      [
        { name: ' A ', modelDbIds: [1, 2, 1] },
        { name: 'B', modelDbIds: [2] },
      ],
      [2, 1],
    )
    expect(payload).toEqual([
      { name: 'A', rank: 1, modelDbIds: [2, 1] },
      { name: 'B', rank: 2, modelDbIds: [2] },
    ])
  })

  it('calls only i18n keys that exist in every locale', () => {
    const usedKeys = [...source.matchAll(/\bt\('([^']+)'/g)].map(match => match[1])
    expect(usedKeys).toContain('tiers.title')
    const locales = readdirSync(localeDir).filter(name => name.endsWith('.json'))
    expect(locales.length).toBeGreaterThan(50)
    for (const file of locales) {
      const dictionary = JSON.parse(readFileSync(path.join(localeDir, file), 'utf8')) as Record<string, Record<string, unknown>>
      for (const key of usedKeys) {
        const [section, leaf] = key.split('.')
        expect(typeof dictionary[section]?.[leaf], `${file} is missing ${key}`).toBe('string')
      }
    }
  })
})
