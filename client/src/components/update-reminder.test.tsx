// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nProvider } from '@/i18n'
import type { DesktopUpdateState } from '@/lib/desktop-updater'
import { OPEN_UPDATES_EVENT } from '@/lib/updates'
import { UpdateReminder } from './update-reminder'

const shell = window as Window & { __FREEAPI_UPDATER__?: unknown; __FREEAPI_VERSION__?: string | null }
let root: Root
let container: HTMLDivElement
let fetchMock: ReturnType<typeof vi.fn<(url: string) => Promise<Response>>>

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
})

beforeEach(() => {
  window.localStorage.clear()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  shell.__FREEAPI_VERSION__ = '0.16.38'
  fetchMock = vi.fn(async (url) => {
    if (url === '/api/update/release') {
      return Response.json({ tagName: 'v0.16.60', body: null, htmlUrl: 'https://example.test', publishedAt: null })
    }
    throw new Error(`Unexpected request to ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  delete shell.__FREEAPI_UPDATER__
  delete shell.__FREEAPI_VERSION__
  vi.unstubAllGlobals()
})

async function render(state: DesktopUpdateState | null) {
  if (state) {
    shell.__FREEAPI_UPDATER__ = {
      state: async () => state,
      check: async () => state,
      subscribe: () => () => {},
    }
  }
  await act(async () => {
    root.render(<I18nProvider initialLocale="en"><UpdateReminder /></I18nProvider>)
  })
}

describe('UpdateReminder', () => {
  it('shows the pill when a newer release exists', async () => {
    await render({ phase: 'unsupported', reason: 'package' })
    expect(fetchMock).toHaveBeenCalledWith('/api/update/release', expect.any(Object))
    expect(document.body.textContent).toContain('v0.16.60')
  })

  it('shows the pill without a desktop shell bridge', async () => {
    await render(null)
    expect(document.body.textContent).toContain('v0.16.60')
  })

  it('never shows the pill in a Microsoft Store build (#2235)', async () => {
    await render({ phase: 'unsupported', reason: 'store' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain('v0.16.60')
  })

  it('still shows the pill when the shell bridge fails', async () => {
    shell.__FREEAPI_UPDATER__ = {
      state: async () => { throw new Error('bridge gone') },
      check: async () => { throw new Error('bridge gone') },
      subscribe: () => () => {},
    }
    await act(async () => {
      root.render(<I18nProvider initialLocale="en"><UpdateReminder /></I18nProvider>)
    })
    expect(document.body.textContent).toContain('v0.16.60')
  })

  // #2388: the dismiss X used to be a span role="button" nested inside the
  // pill's <button>, which is invalid and hides it from assistive tech.
  it('puts open and dismiss in two sibling buttons, none nested', async () => {
    const opened = vi.fn()
    window.addEventListener(OPEN_UPDATES_EVENT, opened)
    await render(null)
    expect(document.querySelector('button button, button [role="button"]')).toBeNull()
    const dismiss = document.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!
    expect(dismiss).not.toBeNull()
    act(() => { dismiss.click() })
    expect(opened).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain('v0.16.60')
    window.removeEventListener(OPEN_UPDATES_EVENT, opened)
  })
})
