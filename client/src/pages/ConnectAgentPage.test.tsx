// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import ConnectAgentPage from './ConnectAgentPage'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))
const api = vi.mocked(apiFetch)

let root: Root
let container: HTMLDivElement
beforeAll(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
beforeEach(() => { api.mockReset(); container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container) })
afterEach(() => { act(() => root.unmount()); container.remove() })

const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) }) }
async function mount(url: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  act(() => root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en"><MemoryRouter initialEntries={[url]}><ConnectAgentPage /></MemoryRouter></I18nProvider>
    </QueryClientProvider>
  ))
  await settle()
}
const click = async (label: string) => {
  const button = [...container.querySelectorAll('button')].find(b => b.textContent === label)!
  await act(async () => { button.click() })
  await settle()
}

it('shows the code and the client, and approves only on click', async () => {
  api.mockImplementation(async (path: string) => (path.endsWith('/approve')
    ? { status: 'approved' }
    : { code: 'ABCD-2345', client: 'Claude Code', status: 'pending' }) as never)
  await mount('/connect?request=r1')
  expect(container.querySelector('[data-testid="link-code"]')?.textContent).toBe('ABCD-2345')
  expect(container.textContent).toContain('Claude Code on this computer')
  expect(api).toHaveBeenCalledTimes(1)

  await click('Approve')
  expect(api).toHaveBeenCalledWith('/api/agent-link/r1/approve', { method: 'POST' })
  expect(container.textContent).toContain('Connected.')
})

it('denies', async () => {
  api.mockImplementation(async (path: string) => (path.endsWith('/deny')
    ? { status: 'denied' }
    : { code: 'ABCD-2345', client: 'x', status: 'pending' }) as never)
  await mount('/connect?request=r1')
  await click('Deny')
  expect(container.textContent).toContain('Request denied.')
})

it('says so when the request expired or is missing', async () => {
  api.mockRejectedValue(new Error('gone'))
  await mount('/connect?request=old')
  expect(container.textContent).toContain('expired')
  act(() => root.unmount()); root = createRoot(container); api.mockClear()
  await mount('/connect')
  expect(container.textContent).toContain('expired')
  expect(api).not.toHaveBeenCalled()
})

it.each([[false, true], [true, false]])('after approval, with hasKey %s, shows the Premium line: %s', async (hasKey, shown) => {
  api.mockImplementation(async (path: string) => (path === '/api/premium'
    ? { hasKey, license: null, siteUrl: 'https://freellmapi.co' }
    : { code: 'ABCD-2345', client: 'x', status: 'approved' }) as never)
  await mount('/connect?request=r1')
  expect(container.textContent).toContain('Connected.')
  expect(container.querySelector('a[href^="https://freellmapi.co/pricing"]') !== null).toBe(shown)
})
