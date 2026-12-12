// @vitest-environment jsdom
// The two guards added with the persistence fix, driven through the page
// rather than their helpers: a save the server REFUSES raises a sticky banner
// (it used to be a console.error, so the transcript vanished on the next
// reload with nothing said), and a request over the server's body limit is
// refused before anything is sent, leaving the composer's text where it was.
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch, type ApiError } from '@/lib/api'
import { getToasts } from '@/lib/toast'
import en from '@/i18n/locales/en.json'
import PlaygroundPage from './PlaygroundPage'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))

// Only the page's own persistence and size wiring is under test; the rails,
// the artifact panel and the markdown renderer are stubbed out. The composer
// is replaced by two buttons — one that types, one that sends — so the test
// drives handleSend directly instead of the composer's own input handling.
vi.mock('@/components/playground/liquid-composer', () => ({
  LiquidComposer: ({
    value,
    onChange,
    onSend,
  }: {
    value: string
    onChange: (next: string) => void
    onSend: () => void
  }) => (
    <div>
      <span data-testid="composer-value">{value}</span>
      <button data-testid="type" onClick={() => onChange('ping')}>type</button>
      <button data-testid="send" onClick={() => void onSend()}>send</button>
    </div>
  ),
}))
vi.mock('@/components/playground/conversation-sidebar', () => ({ ConversationSidebar: () => null }))
vi.mock('@/components/playground/settings-rail', () => ({ SettingsRail: () => null }))
vi.mock('@/components/playground/search-sources', () => ({ SearchSources: () => null }))
vi.mock('@/components/playground/artifact-panel', () => ({
  ArtifactPanel: () => null,
  ARTIFACT_PANEL_TRANSITION_MS: 0,
}))
vi.mock('@/components/markdown', () => ({
  Markdown: ({ children }: { children: string }) => <div data-testid="bubble">{children}</div>,
}))

const TOO_LARGE = 'Conversation is too large to save (3104 KB; the limit is 2048 KB)'

/** The refusal /api/conversations answers with, as apiFetch shapes it. */
function tooLargeError(): ApiError {
  const err = new Error(TOO_LARGE) as ApiError
  err.status = 413
  err.code = 'conversation_too_large'
  return err
}

let root: Root
let container: HTMLDivElement
// Replaced per test: what POST /api/conversations does.
let onCreate: () => Promise<unknown>
let requestBodyLimitBytes: number

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  // jsdom implements neither, and the page uses both on mount.
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
  Element.prototype.scrollIntoView = () => {}
})

beforeEach(() => {
  localStorage.clear()
  requestBodyLimitBytes = 25 * 1024 * 1024
  onCreate = async () => ({ id: 1, title: 'ping', model: null, messages: [], systemPrompt: null, createdAt: 0, updatedAt: 0 })

  vi.mocked(apiFetch).mockReset().mockImplementation(async (path: string, options?: RequestInit) => {
    if (path === '/api/conversations' && options?.method === 'POST') return onCreate()
    if (path === '/api/conversations') return []
    if (path.startsWith('/api/conversations/') && options?.method === 'PUT') {
      return { id: 1, title: 'ping', model: null, messages: [], systemPrompt: null, createdAt: 0, updatedAt: 0 }
    }
    if (path === '/api/settings/api-key') return { apiKey: 'test-key' }
    if (path === '/api/settings/limits') return { requestBodyLimitBytes, conversationMaxBytes: 2 * 1024 * 1024 }
    if (path === '/api/media') return { models: [] }
    if (path === '/api/search/engines') return []
    if (path === '/api/fallback') return []
    if (path === '/api/profiles') return []
    return {}
  })

  // One buffered (non-SSE) answer, which is the shortest path through
  // handleSend that still ends in a save.
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    headers: new Headers({ 'Content-Type': 'application/json' }),
    body: null,
    json: async () => ({ choices: [{ message: { content: 'pong' } }] }),
  })))

  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

async function flush(times = 6) {
  for (let i = 0; i < times; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  act(() => root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en">
        <MemoryRouter initialEntries={['/playground']}>
          <PlaygroundPage />
        </MemoryRouter>
      </I18nProvider>
    </QueryClientProvider>
  ))
  await flush()
}

function click(testId: string) {
  const el = container.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement | null
  if (!el) throw new Error(`no [data-testid="${testId}"] in the tree`)
  act(() => el.click())
}

async function send() {
  click('type')
  await flush(1)
  click('send')
  await flush()
}

const banner = () => container.querySelector('[role="alert"]')?.textContent ?? ''
const composerValue = () => container.querySelector('[data-testid="composer-value"]')?.textContent ?? ''

it('raises a sticky banner carrying the server\'s own refusal', async () => {
  onCreate = async () => { throw tooLargeError() }
  await mount()
  await send()

  // The answer is still on screen — a save that cannot happen never costs you
  // the exchange — but the page now says it is not being kept.
  expect([...container.querySelectorAll('[data-testid="bubble"]')].map(b => b.textContent)).toContain('pong')
  expect(banner()).toContain(en.playground.notSavedTitle)
  // Verbatim, numbers included: the page does not restate the cap.
  expect(banner()).toContain(TOO_LARGE)
  expect(banner()).toContain(en.playground.notSavedCopy)
})

it('prefixes a failure that is not about size, and clears on a save that lands', async () => {
  onCreate = async () => { throw new Error('database is locked') }
  await mount()
  await send()
  expect(banner()).toContain('The server refused the save: database is locked')

  // Next exchange saves: the banner goes, because only a save that actually
  // landed is allowed to clear it.
  onCreate = async () => ({ id: 1, title: 'ping', model: null, messages: [], systemPrompt: null, createdAt: 0, updatedAt: 0 })
  await send()
  expect(container.querySelector('[role="alert"]')).toBeNull()
})

it('refuses an over-limit request before anything is sent', async () => {
  requestBodyLimitBytes = 16
  await mount()
  await send()

  // Nothing left the page, and the question is still in the composer to be
  // shortened rather than retyped.
  expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  expect(composerValue()).toBe('ping')
  expect([...container.querySelectorAll('[data-testid="bubble"]')]).toHaveLength(0)
  expect(getToasts().some(t => t.kind === 'error' && t.message.startsWith('Not sent:'))).toBe(true)
})

it('stays quiet when the server does not publish its limits', async () => {
  // An older server 404s /api/settings/limits: fail open, since it still
  // enforces the real ceiling and a guessed one would refuse good requests.
  vi.mocked(apiFetch).mockImplementation(async (path: string, options?: RequestInit) => {
    if (path === '/api/settings/limits') throw new Error('HTTP 404')
    if (path === '/api/conversations' && options?.method === 'POST') return onCreate()
    if (path === '/api/conversations') return []
    // A save answers with the stored conversation, images included: the page
    // reads them back to learn which reference each sent image became (#2383).
    if (path.startsWith('/api/conversations/') && options?.method === 'PUT') {
      return { id: 1, title: 'ping', model: null, messages: [], systemPrompt: null, createdAt: 0, updatedAt: 0 }
    }
    if (path === '/api/settings/api-key') return { apiKey: 'test-key' }
    if (path === '/api/media') return { models: [] }
    return []
  })
  await mount()
  await send()

  expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
  expect(container.querySelector('[role="alert"]')).toBeNull()
})
