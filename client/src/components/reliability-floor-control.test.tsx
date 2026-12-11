// @vitest-environment jsdom
//
// #2384: the reliability floor goes to the live router, so it is saved on
// Enter or blur with a valid value, never per keystroke, and the field keeps
// focus while the person types.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { ReliabilityFloorControl } from './reliability-floor-control'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

let root: Root
let container: HTMLDivElement
let puts: unknown[]

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  puts = []
  let floor: number | null = null
  apiFetchMock.mockReset()
  apiFetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { floor: number | null }
      puts.push(body)
      floor = body.floor
      return { floor }
    }
    return { floor }
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en"><ReliabilityFloorControl /></I18nProvider>
      </QueryClientProvider>,
    )
  })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

// React tracks the input's value, so set it through the native setter.
function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('ReliabilityFloorControl (#2384)', () => {
  it('does not save while typing and keeps focus', async () => {
    await flush()
    const input = container.querySelector('input')!
    input.focus()
    for (const partial of ['0', '0.', '0.8']) {
      await act(async () => { type(input, partial) })
      await flush()
    }
    expect(puts).toEqual([])
    expect(document.activeElement).toBe(input)
    expect(input.disabled).toBe(false)
  })

  it('saves once on Enter', async () => {
    await flush()
    const input = container.querySelector('input')!
    input.focus()
    await act(async () => { type(input, '0.8') })
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    await flush()
    expect(puts).toEqual([{ floor: 0.8 }])
  })

  it('saves on blur and skips an invalid value', async () => {
    await flush()
    const input = container.querySelector('input')!
    input.focus()
    await act(async () => { type(input, '1.5') })
    await act(async () => { input.blur() })
    await flush()
    expect(puts).toEqual([])

    input.focus()
    await act(async () => { type(input, '0.5') })
    await act(async () => { input.blur() })
    await flush()
    expect(puts).toEqual([{ floor: 0.5 }])
  })
})
