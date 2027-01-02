// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import type { AgentEvent, ChangeSet, CommitDetails, FileChange } from '@/lib/agent-api'
import { WorkbenchEventsProvider } from './WorkbenchEventsProvider'
import { ChangesPanel } from './ChangesPanel'

const events = vi.hoisted(() => ({ emit: null as ((e: AgentEvent) => void) | null }))

// The wire: every agent-api call goes through apiFetch, so its calls are the requests.
vi.mock('@/lib/api', () => ({ apiFetch: vi.fn(), getToken: () => null }))
vi.mock('@/hooks/use-agent-events', () => ({
  useAgentEvents: (_sessionId: string | null, onEvent: (e: AgentEvent) => void) => {
    events.emit = onEvent
    return { connected: true }
  },
}))

const file = (over: Partial<FileChange> & { path: string }): FileChange => ({
  status: 'modified',
  additions: 0,
  deletions: 0,
  binary: false,
  kept: false,
  changedSinceKept: false,
  ...over,
})

const WINDOW = file({ path: 'src/lib/window.ts', status: 'added', additions: 48, deletions: 0 })
const RATE = file({ path: 'src/middleware/rateLimit.ts', additions: 6, deletions: 41, kept: true, changedSinceKept: true })
const LOGO = file({ path: 'assets/logo.png', status: 'added', additions: null, deletions: null, binary: true })

const SHA_A = 'a'.repeat(40)
const fixture = (over: Partial<ChangeSet> = {}): ChangeSet => ({
  uncommitted: [WINDOW, RATE, LOGO],
  commits: [
    { sha: SHA_A, subject: 'Extract the window math', time: 1_700_000_000 },
    { sha: 'b'.repeat(40), subject: 'Add window tests', time: 1_700_000_100 },
  ],
  ...over,
})

const WINDOW_DIFF = [
  'diff --git a/src/lib/window.ts b/src/lib/window.ts',
  'new file mode 100644',
  'index 0000000..e69de29',
  '--- /dev/null',
  '+++ b/src/lib/window.ts',
  '@@ -0,0 +1,3 @@',
  '+export function windowStart(now: number, windowMs: number): number {',
  '+  return now - (now % windowMs)',
  '+}',
  '',
].join('\n')

const COMMIT: CommitDetails = {
  files: [{ path: 'src/lib/window.ts', additions: 3, deletions: 1 }],
  diff: [
    'diff --git a/src/lib/window.ts b/src/lib/window.ts',
    'index 1111111..2222222 100644',
    '--- a/src/lib/window.ts',
    '+++ b/src/lib/window.ts',
    '@@ -1,2 +1,4 @@',
    '-const start = now - (now % this.windowMs)',
    '+const start = windowStart(now, this.windowMs)',
    ' const used = this.count(key, start)',
    '',
  ].join('\n'),
}

let root: Root
let container: HTMLDivElement
let changes: ChangeSet
let draft: Promise<{ message: string }>

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

const S = '/api/agent/sessions/s1'

beforeEach(() => {
  changes = fixture()
  draft = Promise.resolve({ message: 'Extract the window math into lib' })
  vi.mocked(apiFetch).mockReset().mockImplementation(async (path: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(init.body as string) : undefined
    if (!init?.method) {
      if (path === `${S}/changes`) return changes
      if (path.startsWith(`${S}/changes/diff?path=`)) return { diff: WINDOW_DIFF, binary: false }
      if (path.startsWith(`${S}/commits/`)) return COMMIT
      throw new Error(`unexpected GET ${path}`)
    }
    if (path === `${S}/changes/keep`) {
      return { ...changes, uncommitted: changes.uncommitted.map(c => (c.path === body.path ? { ...c, kept: true, changedSinceKept: false } : c)) }
    }
    if (path === `${S}/changes/undo`) return { ...changes, uncommitted: changes.uncommitted.filter(c => c.path !== body.path) }
    if (path === `${S}/changes/undo-all`) return { ...changes, uncommitted: [] }
    if (path === `${S}/commit-draft`) return draft
    if (path === `${S}/commit`) {
      return {
        sha: 'c'.repeat(40),
        changes: {
          uncommitted: changes.uncommitted.filter(c => !c.kept),
          commits: [...changes.commits, { sha: 'c'.repeat(40), subject: body.message, time: 1_700_000_200 }],
        },
      }
    }
    throw new Error(`unexpected ${init.method} ${path}`)
  })
  events.emit = null
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function flush() {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}

async function mount(opts: { folder?: boolean } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  act(() => root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en">
        <WorkbenchEventsProvider sessionId="s1">
          <ChangesPanel sessionId="s1" folder={opts.folder} />
        </WorkbenchEventsProvider>
      </I18nProvider>
    </QueryClientProvider>,
  ))
  await flush()
}

const rows = () => [...container.querySelectorAll<HTMLButtonElement>('[data-file]')]
const row = (path: string) => rows().find(r => r.dataset.file === path)!
// The commit dialog renders in a portal, so buttons are looked up in the whole document.
const buttonByText = (text: string) =>
  [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === text)
const click = async (el: Element | undefined) => {
  expect(el).toBeDefined()
  await act(async () => { (el as HTMLElement).click() })
  await flush()
}
const gets = () => vi.mocked(apiFetch).mock.calls.filter(([, init]) => !init?.method).map(([path]) => path)
const posts = () => vi.mocked(apiFetch).mock.calls
  .filter(([, init]) => init?.method === 'POST')
  .map(([path, init]) => ({ path, body: init?.body === undefined ? undefined : JSON.parse(init.body as string) }))

function typeInto(el: HTMLTextAreaElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('ChangesPanel', () => {
  it('renders one row per changed file with its +/− counts', async () => {
    await mount()
    expect(rows().map(r => r.dataset.file)).toEqual(['src/lib/window.ts', 'src/middleware/rateLimit.ts', 'assets/logo.png'])
    expect(row('src/lib/window.ts').querySelector('[data-stats]')!.textContent).toBe('+48')
    expect(row('src/middleware/rateLimit.ts').querySelector('[data-stats]')!.textContent).toBe('+6 −41')
    // Paths are mono.
    expect(row('src/lib/window.ts').querySelector('.font-mono')!.textContent).toBe('src/lib/window.ts')
  })

  it('marks a kept file that changed again since it was kept', async () => {
    await mount()
    expect(row('src/middleware/rateLimit.ts').textContent).toContain('kept')
    expect(row('src/middleware/rateLimit.ts').textContent).toContain('changed since kept')
    expect(row('src/lib/window.ts').textContent).not.toContain('kept')
  })

  it('selecting a file loads its diff, coloured by line', async () => {
    await mount()
    expect(row('src/lib/window.ts').getAttribute('aria-pressed')).toBe('true')
    expect(gets()).toContain(`${S}/changes/diff?path=src%2Flib%2Fwindow.ts`)
    const added = [...container.querySelectorAll('[data-line="add"]')].map(l => l.textContent)
    expect(added).toEqual([
      '+export function windowStart(now: number, windowMs: number): number {',
      '+  return now - (now % windowMs)',
      '+}',
    ])
    // The file header is not shown as diff lines.
    expect(container.textContent).not.toContain('+++ b/src/lib/window.ts')
    expect(container.textContent).not.toContain('new file mode')
  })

  it('labels a binary file and never requests its diff', async () => {
    await mount()
    expect(row('assets/logo.png').querySelector('[data-stats]')!.textContent).toBe('binary file')
    await click(row('assets/logo.png'))
    expect(row('assets/logo.png').getAttribute('aria-pressed')).toBe('true')
    expect(container.querySelector('[data-diff]')!.textContent).toBe('binary file')
    expect(gets().filter(p => p.includes('logo.png'))).toEqual([])
  })

  it('Keep file POSTs {path} and shows the returned change set', async () => {
    await mount()
    await click(buttonByText('Keep file'))
    expect(posts()).toEqual([{ path: `${S}/changes/keep`, body: { path: 'src/lib/window.ts' } }])
    expect(row('src/lib/window.ts').textContent).toContain('kept')
    // Kept and unchanged since: nothing more to keep.
    expect(buttonByText('Keep file')!.disabled).toBe(true)
  })

  it('Undo file asks to confirm, and confirming POSTs', async () => {
    await mount()
    await click(buttonByText('Undo file'))
    expect(posts()).toEqual([])
    await click(buttonByText('Confirm'))
    expect(posts()).toEqual([{ path: `${S}/changes/undo`, body: { path: 'src/lib/window.ts' } }])
    expect(rows().map(r => r.dataset.file)).toEqual(['src/middleware/rateLimit.ts', 'assets/logo.png'])
  })

  it('Undo all asks to confirm, and confirming POSTs', async () => {
    await mount()
    await click(buttonByText('Undo all'))
    expect(posts()).toEqual([])
    await click(buttonByText('Confirm'))
    expect(posts()).toEqual([{ path: `${S}/changes/undo-all`, body: undefined }])
    expect(rows()).toEqual([])
    expect(container.textContent).toContain('No uncommitted changes')
  })

  it('in a plain folder, offers no commit or branch history and explains Keep', async () => {
    await mount({ folder: true })
    expect(container.textContent).toContain('Changed in this folder')
    expect(container.textContent).toContain('Keep accepts a change for good')
    expect(buttonByText('Commit branch…')).toBeUndefined()
    expect(container.textContent).not.toContain('On this branch')
    await click(buttonByText('Keep file'))
    expect(posts()).toContainEqual({ path: '/api/agent/sessions/s1/changes/keep', body: { path: 'src/lib/window.ts' } })
  })

  it('disables Commit when no file is kept', async () => {
    changes = fixture({ uncommitted: [WINDOW, { ...RATE, kept: false, changedSinceKept: false }] })
    await mount()
    expect(buttonByText('Commit branch…')!.disabled).toBe(true)
    await click(buttonByText('Keep file'))
    expect(buttonByText('Commit branch…')!.disabled).toBe(false)
  })

  it('the commit dialog prefills the draft and submits {message}', async () => {
    await mount()
    await click(buttonByText('Commit branch…'))
    expect(posts()).toEqual([{ path: `${S}/commit-draft`, body: undefined }])
    const box = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!
    expect(box.value).toBe('Extract the window math into lib')
    typeInto(box, 'Extract the window math')
    await click(buttonByText('Commit'))
    expect(posts()[1]).toEqual({ path: `${S}/commit`, body: { message: 'Extract the window math' } })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    // The returned change set replaces the cached one.
    expect(rows().map(r => r.dataset.file)).toEqual(['src/lib/window.ts', 'assets/logo.png'])
  })

  it('never overwrites a message typed before the draft arrives, and needs a message to commit', async () => {
    let resolveDraft!: (v: { message: string }) => void
    draft = new Promise(r => { resolveDraft = r })
    await mount()
    await click(buttonByText('Commit branch…'))
    const box = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!
    expect(box.value).toBe('')
    expect(box.placeholder).toBe('Drafting a message…')
    expect(buttonByText('Commit')!.disabled).toBe(true)
    typeInto(box, 'My own words')
    await act(async () => { resolveDraft({ message: 'Late draft' }) })
    await flush()
    expect(box.value).toBe('My own words')
    typeInto(box, '   ')
    expect(buttonByText('Commit')!.disabled).toBe(true)
  })

  it('lists the commits on this branch, each expandable to its files and diff', async () => {
    await mount()
    const commits = [...container.querySelectorAll<HTMLButtonElement>('[data-commit]')]
    expect(commits.map(c => c.querySelector('[data-subject]')!.textContent)).toEqual(['Extract the window math', 'Add window tests'])
    expect(gets().filter(p => p.includes('/commits/'))).toEqual([])
    await click(commits[0])
    expect(commits[0].getAttribute('aria-expanded')).toBe('true')
    expect(gets()).toContain(`${S}/commits/${SHA_A}`)
    const detail = container.querySelector('[data-commit-detail]')!
    expect(detail.textContent).toContain('src/lib/window.ts')
    expect(detail.textContent).toContain('+3 −1')
    expect([...detail.querySelectorAll('[data-line="del"]')].map(l => l.textContent)).toEqual(['-const start = now - (now % this.windowMs)'])
  })

  it('refetches the change set on each changes event', async () => {
    await mount()
    const before = gets().filter(p => p === `${S}/changes`).length
    changes = fixture({ uncommitted: [WINDOW] })
    act(() => events.emit!({ type: 'changes', count: 1 }))
    await flush()
    expect(gets().filter(p => p === `${S}/changes`).length).toBe(before + 1)
    expect(rows().map(r => r.dataset.file)).toEqual(['src/lib/window.ts'])
  })
})
