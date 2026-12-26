// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { AllowedWebsitesSection } from './allowed-websites-section'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

let root: Root
let container: HTMLDivElement

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  vi.mocked(apiFetch).mockReset()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function flush() {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}

function mount() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  act(() => root.render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider initialLocale="en"><AllowedWebsitesSection /></I18nProvider>
    </QueryClientProvider>,
  ))
  return flush()
}

function findButton(label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === label)
}

async function click(el: HTMLElement) {
  await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await flush()
}

async function type(value: string) {
  const input = container.querySelector('input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

it('adds only full website addresses, as their origin, and removes them', async () => {
  let origins = ['https://one.example.com']
  vi.mocked(apiFetch).mockImplementation(async (_path, init) => {
    if (init?.method === 'PUT') origins = JSON.parse(String(init.body)).origins
    return { origins }
  })
  await mount()

  for (const bad of ['*', 'app.example.com', 'ftp://example.com', 'https://*.example.com', 'https://a.com,https://b.com']) {
    await type(bad)
    expect(findButton('Add')!.disabled, bad).toBe(true)
  }
  await type('https://two.example.com/some/page')
  await act(async () => { container.querySelector('form')!.requestSubmit() })
  await flush()
  expect(origins).toEqual(['https://one.example.com', 'https://two.example.com'])
  expect(container.querySelector('input')!.value).toBe('')

  expect(findButton('Remove')!.getAttribute('aria-label')).toBe('Remove https://one.example.com')
  await click(findButton('Remove')!)
  expect(origins).toEqual(['https://two.example.com'])
  expect(container.textContent).not.toContain('one.example.com')

  // Removed in another tab: adding here must not bring it back.
  origins = []
  await type('https://three.example.com')
  await act(async () => { container.querySelector('form')!.requestSubmit() })
  await flush()
  expect(origins).toEqual(['https://three.example.com'])
})
