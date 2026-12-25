// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nProvider } from '@/i18n'
import { ThemeProvider } from '@/theme'
import { SettingsDialog } from './settings-dialog'

let root: Root
let container: HTMLDivElement

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  window.matchMedia = window.matchMedia ?? (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  vi.unstubAllGlobals()
  container.remove()
  document.body.innerHTML = ''
})

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

async function waitFor(assertion: () => void, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  let lastErr: unknown
  while (Date.now() < deadline) {
    await act(async () => { await new Promise(r => setTimeout(r, 10)) })
    try {
      assertion()
      return
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr
}

describe('SettingsDialog: list the models of each provider separately (#2634)', () => {
  it('loads the saved value, saves via PUT /api/settings/models-provider-qualified, and rolls back on failure', async () => {
    let saved = true
    let failNextPut = false
    const putCalls: unknown[] = []

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/settings/models-provider-qualified')) {
        if (init?.method === 'PUT') {
          const parsed = JSON.parse(String(init.body))
          putCalls.push(parsed)
          if (failNextPut) {
            failNextPut = false
            return json({ error: { message: 'boom' } }, 500)
          }
          saved = parsed.enabled
          return json({ enabled: saved })
        }
        return json({ enabled: saved })
      }
      return json({}, 200)
    }))

    act(() => root.render(
      <ThemeProvider>
        <I18nProvider initialLocale="en">
          <SettingsDialog open onOpenChange={() => {}} />
        </I18nProvider>
      </ThemeProvider>,
    ))

    const toggle = () => document.querySelector<HTMLElement>('[role="switch"][aria-label="List each provider\'s models separately"]')!

    await waitFor(() => {
      expect(toggle()).not.toBeNull()
      expect(toggle().getAttribute('aria-checked')).toBe('true')
    })

    await act(async () => { toggle().click() })
    await waitFor(() => {
      expect(putCalls).toEqual([{ enabled: false }])
      expect(toggle().getAttribute('aria-checked')).toBe('false')
    })

    failNextPut = true
    await act(async () => { toggle().click() })
    await waitFor(() => {
      expect(putCalls).toHaveLength(2)
      expect(toggle().getAttribute('aria-checked')).toBe('false')
    })
  })
})
