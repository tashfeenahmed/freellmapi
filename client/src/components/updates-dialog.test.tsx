// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nProvider } from '@/i18n'
import type { DesktopUpdateState } from '@/lib/desktop-updater'
import { UpdatesDialog } from './updates-dialog'

const current: DesktopUpdateState = { phase: 'current', checkedAt: '2026-11-23T00:00:00Z' }
const unsupported: DesktopUpdateState = { phase: 'unsupported', reason: 'package' }
const shell = window as Window & { __FREEAPI_UPDATER__?: unknown }
let root: Root
let container: HTMLDivElement
let updateResponse: Response
let fetchMock: ReturnType<typeof vi.fn<(url: string) => Promise<Response>>>

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  updateResponse = Response.json({ installation: 'desktop', status: 'available', version: '0.16.37' })
  fetchMock = vi.fn(async (url) => {
    if (url === '/api/update/check' || url === '/api/update/check?force=1') return updateResponse
    if (url === '/api/settings/version') return Response.json({ version: '0.16.37' })
    if (url === '/api/settings/update-check') return Response.json({ enabled: true })
    throw new Error(`Unexpected request to ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  delete shell.__FREEAPI_UPDATER__
  vi.unstubAllGlobals()
})

async function render(state: DesktopUpdateState) {
  shell.__FREEAPI_UPDATER__ = {
    state: async () => state,
    check: async () => state,
    subscribe: () => () => {},
  }
  await act(async () => {
    root.render(<I18nProvider initialLocale="en"><UpdatesDialog open onOpenChange={() => {}} /></I18nProvider>)
  })
}

describe('desktop update checks', () => {
  it('checks the server and links to releases when the package cannot update itself', async () => {
    await render(unsupported)
    expect(fetchMock).toHaveBeenCalledWith('/api/update/check', expect.any(Object))
    expect(document.body.textContent).toContain('Update available')
    expect(document.querySelector('a[href="https://github.com/tashfeenahmed/freellmapi/releases/latest"]')).not.toBeNull()
    expect(document.body.textContent).not.toContain('Checking…')
  })

  it('offers a retry when the server update check fails', async () => {
    updateResponse = Response.json({ error: { message: 'GitHub unavailable' } }, { status: 502 })
    await render(unsupported)
    expect(document.body.textContent).toContain('Could not check for updates.')
    const retry = [...document.querySelectorAll('button')].find(button => button.textContent === 'Try again')
    expect(retry).toBeDefined()

    updateResponse = Response.json({ installation: 'desktop', status: 'current', version: '0.16.37' })
    await act(async () => { retry?.click() })
    expect(fetchMock).toHaveBeenLastCalledWith('/api/update/check?force=1', expect.any(Object))
    expect(document.body.textContent).toContain('Up to date')
  })

  it('offers the manual download when the native check fails (#2168)', async () => {
    await render({ phase: 'error', during: 'check', message: 'The update check ended without an answer' })
    expect(document.body.textContent).toContain('Could not check for updates.')
    expect(document.body.textContent).not.toContain('Checking…')
    const link = document.querySelector('a[href="https://github.com/tashfeenahmed/freellmapi/releases/latest"]')
    expect(link?.textContent).toContain('Download update')
    expect([...document.querySelectorAll('button')].some(button => button.textContent === 'Try again')).toBe(true)
  })

  it('points a Microsoft Store build at the Store, never at the setup .exe (#2235)', async () => {
    await render({ phase: 'unsupported', reason: 'store' })
    expect(fetchMock).not.toHaveBeenCalledWith('/api/update/check', expect.any(Object))
    expect(document.body.textContent).toContain('Updates come from the Microsoft Store')
    expect(document.body.textContent).toContain('It installs a second app with separate data.')
    expect(document.body.textContent).not.toContain('Update available')
    expect(document.querySelector('a[href="https://apps.microsoft.com/detail/9PBN6G8K2B7F"]')?.textContent).toContain('Open Store')
    expect(document.querySelector('a[href="https://github.com/tashfeenahmed/freellmapi/releases/latest"]')).toBeNull()
    // The pill this switch controls never shows in a Store build.
    expect(document.body.textContent).not.toContain('Automatic update check')
  })

  it('uses only the native updater when the package supports it', async () => {
    await render(current)
    expect(document.body.textContent).toContain('Up to date')
    expect(fetchMock).not.toHaveBeenCalledWith('/api/update/check', expect.any(Object))
  })

  it('does not label a packaged desktop build as a custom build when status is unknown (#2208)', async () => {
    updateResponse = Response.json({ installation: 'desktop', status: 'unknown', localSha: 'b41805b', version: '0.16.56' })
    await render(unsupported)
    expect(document.body.textContent).not.toContain('This custom build cannot be compared with official main.')
    expect(document.body.textContent).toContain('Could not check for updates.')
    expect(document.querySelector('a[href="https://github.com/tashfeenahmed/freellmapi/releases/latest"]')).not.toBeNull()
    expect([...document.querySelectorAll('button')].some(button => button.textContent === 'Try again')).toBe(true)
  })

  it('keeps the custom build message for source checkouts when status is unknown', async () => {
    updateResponse = Response.json({ installation: 'source', status: 'unknown', localSha: '1234567', version: '0.16.56' })
    await render(unsupported)
    expect(document.body.textContent).toContain('This custom build cannot be compared with official main.')
  })

  it('shows the checking state while retrying an unknown packaged status', async () => {
    updateResponse = Response.json({ installation: 'desktop', status: 'unknown', localSha: 'b41805b', version: '0.16.56' })
    await render(unsupported)

    let resolveRetry!: (res: Response) => void
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveRetry = resolve }))

    const retryBtn = [...document.querySelectorAll('button')].find(button => button.textContent === 'Try again')
    expect(retryBtn).toBeDefined()

    await act(async () => {
      retryBtn!.click()
    })

    expect(document.querySelector('svg.animate-spin')).not.toBeNull()
    expect(document.body.textContent).not.toContain('Could not check for updates.')
    expect([...document.querySelectorAll('button')].some(button => button.textContent === 'Try again')).toBe(false)

    await act(async () => {
      resolveRetry(Response.json({ installation: 'desktop', status: 'current', version: '0.16.56' }))
    })

    expect(document.body.textContent).toContain('Up to date')
  })
})

describe('FREELLMAPI_UPDATE_CHECK=off (#2385)', () => {
  it('says the server turned checks off and locks the automatic check switch', async () => {
    updateResponse = Response.json({ installation: 'unknown', status: 'disabled', localSha: null, version: null })
    await render(unsupported)
    expect(document.body.textContent).toContain('Update checks are off')
    expect(document.body.textContent).toContain('FREELLMAPI_UPDATE_CHECK=off')
    expect(document.body.textContent).not.toContain('does not include commit information')
    const toggle = document.querySelector<HTMLElement>('[data-slot="switch"]')
    expect(toggle).not.toBeNull()
    expect(toggle!.hasAttribute('data-disabled')).toBe(true)
    expect(toggle!.getAttribute('aria-checked')).toBe('false')
    expect(document.body.textContent).toContain('Turned off by the server setting.')
  })
})
