// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { WebhooksSection } from './webhooks-section'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))

let root: Root
let container: HTMLDivElement
let client: QueryClient

const payload = {
  endpoints: [
    { id: 'wh_1', url: 'https://hooks.example.test/llm', enabled: true, events: [], createdAtMs: 1 },
    { id: 'wh_2', url: 'https://hooks.example.test/errors', enabled: true, events: ['request.failed'], createdAtMs: 2 },
  ],
  eventTypes: ['request.failed', 'key.exhausted', 'provider.down', 'batch.completed', 'cache.milestone'],
  stats: { delivered: 12, failed: 1, queued: 0 },
}

beforeAll(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true })

beforeEach(() => {
  vi.mocked(apiFetch).mockReset().mockResolvedValue(payload)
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

function render() {
  act(() => root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en">
        <WebhooksSection />
      </I18nProvider>
    </QueryClientProvider>,
  ))
}

async function expand() {
  const toggle = container.querySelector<HTMLButtonElement>('button[aria-expanded]')!
  act(() => toggle.click())
  await flush()
}

function type(value: string) {
  const input = container.querySelector<HTMLInputElement>('#webhook-url')!
  // React tracks the previous value on the node, so the native setter is what
  // makes a programmatic edit look like a keystroke to the onChange handler.
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function submitForm() {
  const form = container.querySelector('form')!
  act(() => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
  await flush()
}

function submitButton() {
  return [...container.querySelectorAll<HTMLButtonElement>('button')]
    .find(el => el.textContent === 'Add endpoint' || el.textContent === 'Adding…')!
}

it('loads the endpoints only once expanded, with their subscriptions and delivery counters', async () => {
  render()
  expect(vi.mocked(apiFetch).mock.calls).toHaveLength(0)
  await expand()
  expect(vi.mocked(apiFetch).mock.calls[0]?.[0]).toBe('/api/webhooks')
  expect(container.textContent).toContain('https://hooks.example.test/llm')
  expect(container.textContent).toContain('All events')
  expect(container.textContent).toContain('request.failed')
  expect(container.textContent).toContain('12 delivered · 1 failed · 0 queued')
})

it('posts the URL and the ticked events, then clears the form', async () => {
  render()
  await expand()
  type('https://hooks.example.test/new')
  const keyExhausted = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    .find(el => el.parentElement?.textContent?.includes('key.exhausted'))!
  await act(async () => { keyExhausted.click() })
  await submitForm()

  const posted = vi.mocked(apiFetch).mock.calls.find(([path, init]) => path === '/api/webhooks' && init?.method === 'POST')
  expect(posted).toBeTruthy()
  expect(JSON.parse(String(posted?.[1]?.body))).toEqual({
    url: 'https://hooks.example.test/new',
    events: ['key.exhausted'],
  })
  expect(container.querySelector<HTMLInputElement>('#webhook-url')?.value).toBe('')
})

it('does not submit a URL without a scheme', async () => {
  render()
  await expand()
  type('hooks.example.test/new')
  expect(submitButton().disabled).toBe(true)
  expect(container.textContent).toContain('Enter an http(s) URL.')
  await submitForm()
  expect(vi.mocked(apiFetch).mock.calls.some(([path, init]) => path === '/api/webhooks' && init?.method === 'POST')).toBe(false)
})
