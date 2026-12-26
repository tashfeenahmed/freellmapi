// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import PremiumPage from './PremiumPage'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))
const api = vi.mocked(apiFetch)

let root: Root
let container: HTMLDivElement
beforeAll(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
beforeEach(() => { api.mockReset(); container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container) })
afterEach(() => { act(() => root.unmount()); container.remove() })

const free = {
  hasKey: false, maskedKey: null, license: null, siteUrl: 'https://freellmapi.co',
  catalog: { baseUrl: '', appliedVersion: '2026.12.24', appliedTier: 'monthly', lastSyncMs: null, lastError: null },
}
const license = { valid: true, plan: 'lifetime', status: 'active', expiresAt: null, checkedAtMs: 0 }

async function mount(status: object, lead: () => Promise<unknown>) {
  api.mockImplementation(((path: string) => (path === '/api/premium/lead' ? lead() : Promise.resolve(status))) as never)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  act(() => root.render(
    <QueryClientProvider client={client}><I18nProvider initialLocale="en"><PremiumPage /></I18nProvider></QueryClientProvider>
  ))
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}
const offer = () => container.querySelector('section[aria-labelledby="premium-offer"]')

it('puts the offer first for a free install, with the number and a link that names its source', async () => {
  await mount(free, async () => ({ newModels: 1331 }))
  expect(container.querySelector('section')).toBe(offer())
  expect(offer()!.textContent).toContain('1,331')
  expect(offer()!.textContent).toContain('your own provider keys')
  expect(offer()!.querySelector('a')!.getAttribute('href'))
    .toBe('https://freellmapi.co/pricing?utm_source=dashboard&utm_medium=premium_page&utm_campaign=premium')
})

it.each([
  ['unknown', async () => ({ newModels: null })],
  ['zero', async () => ({ newModels: 0 })],
  ['failed', async () => { throw new Error('offline') }],
])('leaves the number out when it is %s, and keeps the offer', async (_name, lead) => {
  await mount(free, lead)
  expect(offer()).not.toBeNull()
  expect(offer()!.textContent).not.toContain('not in the free catalog yet')
  expect(offer()!.querySelector('a')).not.toBeNull()
})

it('shows the offer again when the key is no longer valid', async () => {
  await mount({ ...free, hasKey: true, maskedKey: 'fla_…', license: { ...license, valid: false, reason: 'expired' } }, async () => ({ newModels: 5 }))
  expect(offer()).not.toBeNull()
})

it('shows no offer and asks for no number with a valid license', async () => {
  await mount({ ...free, hasKey: true, maskedKey: 'fla_…', license }, async () => ({ newModels: 5 }))
  expect(offer()).toBeNull()
  expect(api).not.toHaveBeenCalledWith('/api/premium/lead')
})
