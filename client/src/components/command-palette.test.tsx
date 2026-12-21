// @vitest-environment jsdom
// #2388: the palette is modal. Tab must not walk out onto the page behind it,
// and closing it gives focus back to whatever had it before it opened.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { ThemeContext } from '@/theme-context'
import { openCommandPalette } from './command-palette-state'
import { CommandPalette } from './command-palette'

vi.mock('@/lib/api', () => ({
  apiFetch: vi.fn(async (path: string) => (path === '/api/fallback' ? [] : { apiKey: 'freellmapi-test' })),
  API_BASE: '',
}))

let root: Root
let container: HTMLDivElement
let client: QueryClient
let opener: HTMLButtonElement

beforeAll(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  opener = document.createElement('button')
  opener.textContent = 'Search'
  document.body.appendChild(opener)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en">
        <ThemeContext.Provider value={{ theme: 'light', setTheme: () => {}, resolvedDark: false }}>
          <MemoryRouter><CommandPalette /></MemoryRouter>
        </ThemeContext.Provider>
      </I18nProvider>
    </QueryClientProvider>,
  ))
})
afterEach(() => {
  act(() => root.unmount())
  client.clear()
  document.body.innerHTML = ''
})

async function flush() {
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(r => setTimeout(r, 20)) })
}

async function open() {
  opener.focus()
  act(() => openCommandPalette())
  await flush()
  return document.querySelector<HTMLInputElement>('[role="dialog"] input')!
}

function key(target: Element, k: string) {
  const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })
  act(() => { target.dispatchEvent(ev) })
  return ev
}

describe('CommandPalette focus', () => {
  it('moves focus into the search box and keeps it there on Tab', async () => {
    const input = await open()
    expect(document.activeElement).toBe(input)
    expect(key(input, 'Tab').defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(input)
    // Rows are listbox options picked with the arrows, not Tab stops.
    const options = document.querySelectorAll('[role="option"]')
    expect(options.length).toBeGreaterThan(0)
    options.forEach(o => expect(o.getAttribute('tabindex')).toBe('-1'))
  })

  it('returns focus to the opener on Escape', async () => {
    const input = await open()
    key(input, 'Escape')
    await flush()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('returns focus to the opener after a command runs', async () => {
    await open()
    const first = document.querySelector<HTMLButtonElement>('[role="option"]')!
    act(() => first.click())
    await flush()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })
})
