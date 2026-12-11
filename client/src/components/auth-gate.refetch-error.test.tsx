// @vitest-environment jsdom
//
// #2385: a failed /api/auth/status refetch keeps the last answer in `data`
// (react-query v5). The gate must keep the signed-in app on screen, with a
// small notice, and show the full "server unreachable" card only when there
// has never been an answer.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { AuthGate } from './auth-gate'

let root: Root
let container: HTMLDivElement
let client: QueryClient
let statusOk: boolean

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

function mount() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <AuthGate><textarea data-testid="draft" defaultValue="" /></AuthGate>
        </I18nProvider>
      </QueryClientProvider>,
    )
  })
}

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  statusOk = true
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith('/api/auth/status')) {
      if (!statusOk) throw new TypeError('Failed to fetch')
      return json({ needsSetup: false, authenticated: true, email: 'me@example.com' })
    }
    return json({ error: { message: `unexpected ${url}` } }, 404)
  }))
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  localStorage.clear()
  vi.unstubAllGlobals()
})

describe('AuthGate when a status refetch fails (#2385)', () => {
  it('keeps the app and its draft, and shows a notice with a retry', async () => {
    mount()
    await flush()
    const draft = container.querySelector<HTMLTextAreaElement>('[data-testid="draft"]')
    expect(draft).not.toBeNull()
    draft!.value = 'unsaved prompt'

    statusOk = false
    await act(async () => { await client.refetchQueries({ queryKey: ['auth-status'] }) })
    await flush()

    const after = container.querySelector<HTMLTextAreaElement>('[data-testid="draft"]')
    expect(after).toBe(draft)
    expect(after!.value).toBe('unsaved prompt')
    expect(container.textContent).toContain("Can't reach the server. Your work here is kept.")
    expect(container.textContent).not.toContain('Make sure the backend is running')

    statusOk = true
    const retry = [...container.querySelectorAll('button')].find(b => b.textContent === 'Try again')
    expect(retry).toBeDefined()
    await act(async () => { retry!.click() })
    await flush()
    expect(container.textContent).not.toContain("Can't reach the server")
  })

  it('shows the full card when the first check fails', async () => {
    statusOk = false
    mount()
    await flush()
    expect(container.querySelector('[data-testid="draft"]')).toBeNull()
    expect(container.textContent).toContain('Make sure the backend is running')
  })
})
