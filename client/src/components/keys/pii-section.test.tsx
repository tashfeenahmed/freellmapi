// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { PiiRedactionSection } from './pii-section'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))

let root: Root
let container: HTMLDivElement
let client: QueryClient

beforeAll(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true })

beforeEach(() => {
  vi.mocked(apiFetch).mockReset().mockImplementation(async (_path, init) =>
    init?.method === 'PUT' ? { enabled: true, source: 'setting' } : { enabled: false, source: 'default' })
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
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}

async function render() {
  act(() => root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en">
        <PiiRedactionSection />
      </I18nProvider>
    </QueryClientProvider>,
  ))
  await flush()
}

it('shows the stored state and flips it through the settings endpoint', async () => {
  await render()
  const toggle = container.querySelector<HTMLElement>('[role="switch"]')!
  expect(toggle.getAttribute('aria-checked')).toBe('false')

  await act(async () => { toggle.click() })
  await flush()

  const put = vi.mocked(apiFetch).mock.calls.find(([, init]) => init?.method === 'PUT')
  expect(put?.[0]).toBe('/api/settings/pii-redaction')
  expect(JSON.parse(String(put?.[1]?.body))).toEqual({ enabled: true })
  expect(toggle.getAttribute('aria-checked')).toBe('true')
})

it('explains when the environment provides the default', async () => {
  vi.mocked(apiFetch).mockImplementation(async () => ({ enabled: true, source: 'env' }))
  await render()
  expect(container.textContent).toContain('PII_REDACTION provides this default')
})
