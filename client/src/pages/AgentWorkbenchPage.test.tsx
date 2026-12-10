// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import type { AgentEvent, AgentProject, AgentSession, AgentStatus, ChangeSet } from '@/lib/agent-api'
import {
  attachAgentRepo,
  createAgentProject,
  createAgentSession,
  deleteAgentProject,
  deleteAgentSession,
  getAgentStatus,
  getChanges,
  listAgentProjects,
  listAgentSessions,
  updateAgentProject,
  updateAgentSession,
} from '@/lib/agent-api'
import AgentWorkbenchPage from './AgentWorkbenchPage'

const events = vi.hoisted(() => ({
  emit: null as ((e: AgentEvent) => void) | null,
  sessionId: null as string | null,
  conversationMounts: 0,
}))

vi.mock('@/lib/agent-api', () => ({
  getAgentStatus: vi.fn(),
  listAgentProjects: vi.fn(),
  createAgentProject: vi.fn(),
  updateAgentProject: vi.fn(),
  deleteAgentProject: vi.fn(),
  listAgentSessions: vi.fn(),
  getChanges: vi.fn(),
  createAgentSession: vi.fn(),
  attachAgentRepo: vi.fn(),
  updateAgentSession: vi.fn(),
  deleteAgentSession: vi.fn(),
}))
vi.mock('@/hooks/use-agent-events', () => ({
  useAgentEvents: (sessionId: string | null, onEvent: (e: AgentEvent) => void) => {
    events.sessionId = sessionId
    events.emit = onEvent
    return { connected: true }
  },
}))
// The slots are filled by later work; the page only decides where they go.
vi.mock('@/components/agent-workbench/Conversation', async () => {
  const { useEffect } = await import('react')
  return {
    Conversation: ({ sessionId }: { sessionId: string }) => {
      useEffect(() => { events.conversationMounts++ }, [])
      return <div data-stub="conversation">{sessionId}</div>
    },
  }
})
vi.mock('@/components/agent-workbench/ChangesPanel', () => ({
  ChangesPanel: ({ sessionId }: { sessionId: string }) => <div data-stub="changes">{sessionId}</div>,
}))
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogPopup: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
}))

const session: AgentSession = {
  id: 's1',
  projectId: '',
  title: 'Split rate-limit helpers',
  status: 'idle',
  model: 'auto',
  repoPath: 'D:/code/repo',
  worktreePath: 'D:/code/.freellmapi-worktrees/repo/split-ratelimit',
  branch: 'agent/split-ratelimit',
  baseCommit: '0123456789abcdef0123456789abcdef01234567',
  allowCommands: false,
  hasNodeModules: true,
  todos: [],
  usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0, calls: 0, contextTokens: 0, contextBudget: 0, estimated: false },
  contextStart: 0,
  digest: '',
  compactions: 0,
  createdAt: 1,
  updatedAt: 1,
}

const enabled: AgentStatus = { enabled: true, local: true, gitAvailable: true }
const emptyChanges: ChangeSet = { uncommitted: [], commits: [] }
const twoFiles: ChangeSet = {
  uncommitted: ['a.ts', 'b.ts'].map(path => ({
    path, status: 'modified' as const, additions: 1, deletions: 0, binary: false, kept: false, changedSinceKept: false,
  })),
  commits: [],
}

let root: Root
let container: HTMLDivElement

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  vi.mocked(getAgentStatus).mockReset().mockResolvedValue(enabled)
  vi.mocked(listAgentSessions).mockReset().mockResolvedValue([session])
  vi.mocked(getChanges).mockReset().mockResolvedValue(emptyChanges)
  vi.mocked(createAgentSession).mockReset()
  vi.mocked(attachAgentRepo).mockReset()
  vi.mocked(updateAgentSession).mockReset()
  vi.mocked(deleteAgentSession).mockReset()
  vi.mocked(listAgentProjects).mockReset().mockResolvedValue([])
  vi.mocked(createAgentProject).mockReset()
  vi.mocked(updateAgentProject).mockReset()
  vi.mocked(deleteAgentProject).mockReset()
  events.emit = null
  events.sessionId = null
  events.conversationMounts = 0
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

async function flush() {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  act(() => root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en"><AgentWorkbenchPage /></I18nProvider>
    </QueryClientProvider>,
  ))
  await flush()
}

async function remount() {
  act(() => root.unmount())
  root = createRoot(container)
  await mount()
}

const buttonByText = (text: string) =>
  [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === text)
const changesToggle = () => container.querySelector<HTMLButtonElement>('button[aria-pressed]')
const changesColumn = () => container.querySelector('aside')
const viewSwitch = () => container.querySelector('[role="tablist"][aria-label="Layout"]')
const panelTabs = () => [...container.querySelectorAll('[role="tablist"][aria-label="Session panels"] [role="tab"]')]
const click = (el: Element | null | undefined) => {
  if (!el) throw new Error('element not found')
  act(() => { (el as HTMLElement).click() })
}
function type(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('AgentWorkbenchPage', () => {
  it('starts in side view with no Changes column', async () => {
    await mount()
    expect(viewSwitch()?.querySelector('[aria-selected="true"]')?.textContent).toBe('Side by side')
    expect(container.querySelector('[data-stub="conversation"]')?.textContent).toBe('s1')
    expect(changesToggle()).not.toBeNull()
    expect(changesToggle()!.getAttribute('aria-pressed')).toBe('false')
    expect(changesColumn()).toBeNull()
    expect(container.querySelector('[data-stub="changes"]')).toBeNull()
  })

  it('opens the Changes column on click and closes it on a second click', async () => {
    await mount()
    click(changesToggle())
    expect(changesColumn()?.querySelector('[data-stub="changes"]')?.textContent).toBe('s1')
    expect(changesToggle()!.getAttribute('aria-pressed')).toBe('true')
    click(changesToggle())
    expect(changesColumn()).toBeNull()
  })

  it('updates the badge from a changes event without opening the column', async () => {
    await mount()
    expect(events.sessionId).toBe('s1')
    expect(changesToggle()!.textContent).toBe('Changes')
    act(() => events.emit!({ type: 'changes', count: 3 }))
    expect(changesToggle()!.textContent).toBe('Changes3')
    expect(changesColumn()).toBeNull()
  })

  it('re-enables Delete when a status event says the turn ended, without a refetch', async () => {
    vi.mocked(listAgentSessions).mockResolvedValue([{ ...session, status: 'running' }])
    await mount()
    const deleteBtn = () => container.querySelector<HTMLButtonElement>('button[aria-label="Delete"]')!
    expect(deleteBtn().disabled).toBe(true)
    // React Query hands cache updates to subscribers on its next tick.
    await act(async () => {
      events.emit!({ type: 'status', status: 'idle' })
      await new Promise(r => setTimeout(r, 0))
    })
    expect(deleteBtn().disabled).toBe(false)
  })

  it('switching to Tabs shows the Conversation and Changes tabs and hides the toggle', async () => {
    await mount()
    click(buttonByText('Tabs'))
    expect(panelTabs().map(t => t.textContent)).toEqual(['Conversation', 'Changes'])
    expect(changesToggle()).toBeNull()
    expect(container.querySelector('[data-stub="conversation"]')).not.toBeNull()
    click(panelTabs()[1])
    // The inactive tab is hidden, not unmounted.
    expect(container.querySelector('[data-stub="conversation"]')!.closest('[role="tabpanel"]')!.hasAttribute('hidden')).toBe(true)
    expect(container.querySelector('[role="tabpanel"]:not([hidden]) [data-stub="changes"]')?.textContent).toBe('s1')
  })

  it('keeps the one Conversation mounted across tab and view switches', async () => {
    await mount()
    expect(events.conversationMounts).toBe(1)
    click(buttonByText('Tabs'))
    click(panelTabs()[1])
    click(panelTabs()[0])
    expect(container.querySelector('[data-stub="conversation"]')!.closest('[role="tabpanel"]')!.hasAttribute('hidden')).toBe(false)
    click(buttonByText('Side by side'))
    expect(container.querySelectorAll('[data-stub="conversation"]')).toHaveLength(1)
    expect(events.conversationMounts).toBe(1)
  })

  it('turning the switch on PATCHes {allowCommands:true} and shows the warning text', async () => {
    vi.mocked(updateAgentSession).mockResolvedValue({ ...session, allowCommands: true })
    await mount()
    const warning = 'Shell commands run in this worktree without asking first'
    expect(container.textContent).not.toContain(warning)
    const toggle = container.querySelector<HTMLElement>('[role="switch"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    await act(async () => { toggle.click() })
    await flush()
    expect(updateAgentSession).toHaveBeenCalledWith('s1', { allowCommands: true })
    expect(container.querySelector('[role="switch"]')!.getAttribute('aria-checked')).toBe('true')
    expect(container.textContent).toContain(warning)
  })

  it('turns the switch back off when the PATCH fails', async () => {
    vi.mocked(updateAgentSession).mockRejectedValue(new Error('nope'))
    await mount()
    await act(async () => { container.querySelector<HTMLElement>('[role="switch"]')!.click() })
    await flush()
    expect(container.querySelector('[role="switch"]')!.getAttribute('aria-checked')).toBe('false')
    expect(container.textContent).toContain('Could not change this setting.')
    expect(container.textContent).not.toContain('Shell commands run in this worktree without asking first')
  })

  it('keeps the Tabs view across a remount, read from localStorage', async () => {
    await mount()
    click(buttonByText('Tabs'))
    expect(localStorage.getItem('agentWorkbench.view')).toBe('tabs')
    await remount()
    expect(viewSwitch()?.querySelector('[aria-selected="true"]')?.textContent).toBe('Tabs')
    expect(panelTabs()).toHaveLength(2)
  })

  it('remembers an open Changes column', async () => {
    await mount()
    click(changesToggle())
    expect(localStorage.getItem('agentWorkbench.changesOpen')).toBe('1')
    await remount()
    expect(changesColumn()).not.toBeNull()
  })

  it('renders the defaults when localStorage getters throw', async () => {
    localStorage.setItem('agentWorkbench.view', 'tabs')
    localStorage.setItem('agentWorkbench.changesOpen', '1')
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('denied') },
      // Only the workbench's own writes throw (the i18n provider's are not this page's).
      setItem: (key: string) => { if (key.startsWith('agentWorkbench.')) throw new Error('denied') },
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
    })
    await mount()
    expect(viewSwitch()?.querySelector('[aria-selected="true"]')?.textContent).toBe('Side by side')
    expect(changesColumn()).toBeNull()
    // A throwing setter does not break the toggle either.
    click(changesToggle())
    expect(changesColumn()).not.toBeNull()
  })

  it('forces tabs and disables the view switch on a narrow screen', async () => {
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: query === '(max-width: 767px)',
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })))
    await mount()
    expect(panelTabs()).toHaveLength(2)
    expect(changesToggle()).toBeNull()
    const segments = [...viewSwitch()!.querySelectorAll('button')]
    expect(segments).toHaveLength(2)
    expect(segments.every(b => b.disabled)).toBe(true)
  })

  it('renders WorkbenchUnavailable when the workbench is turned off', async () => {
    vi.mocked(getAgentStatus).mockResolvedValue({ ...enabled, enabled: false })
    await mount()
    expect(container.textContent).toContain('Turn on Agent workbench in Settings')
    expect(container.querySelector('[data-stub="conversation"]')).toBeNull()
    expect(listAgentSessions).not.toHaveBeenCalled()
  })

  it('renders WorkbenchUnavailable away from this computer and without git', async () => {
    vi.mocked(getAgentStatus).mockResolvedValue({ ...enabled, local: false })
    await mount()
    expect(container.textContent).toContain('Only available on this computer')
    vi.mocked(getAgentStatus).mockResolvedValue({ ...enabled, gitAvailable: false })
    await remount()
    expect(container.textContent).toContain('Git not found')
  })

  it('lists sessions with title, branch and file count, and heads the session with its base commit', async () => {
    vi.mocked(getChanges).mockResolvedValue(twoFiles)
    vi.mocked(listAgentSessions).mockResolvedValue([session, { ...session, id: 's2', title: 'Typo sweep', branch: 'agent/typo-sweep' }])
    await mount()
    const rows = [...container.querySelectorAll('[aria-label="Sessions"] li')]
    expect(rows.map(r => r.textContent)).toEqual([
      'Split rate-limit helpersagent/split-ratelimit2 files',
      'Typo sweepagent/typo-sweep2 files',
    ])
    expect(container.textContent).toContain('based on 0123456')
    expect(container.textContent).not.toContain('Dependencies not installed in this worktree')
    expect(changesToggle()!.textContent).toBe('Changes2')
    click(rows[1].querySelector('button'))
    expect(container.querySelector('[data-stub="conversation"]')?.textContent).toBe('s2')
  })

  it('shows the dependencies notice when the worktree has no node_modules', async () => {
    vi.mocked(listAgentSessions).mockResolvedValue([{ ...session, hasNodeModules: false }])
    await mount()
    expect(container.textContent).toContain('Dependencies not installed in this worktree')
  })

  it('creates a session from the dialog and selects it', async () => {
    const created = { ...session, id: 's9', title: 'Extract window helper', branch: 'agent/extract-window-helper' }
    vi.mocked(createAgentSession).mockResolvedValue(created)
    await mount()
    vi.mocked(listAgentSessions).mockResolvedValue([session, created])
    click(buttonByText('New session'))
    type(container.querySelector<HTMLInputElement>('#workbench-repo-path')!, 'D:/code/repo')
    type(container.querySelector<HTMLInputElement>('#workbench-session-title')!, 'Extract window helper')
    act(() => { container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    await flush()
    expect(createAgentSession).toHaveBeenCalledWith({ repoPath: 'D:/code/repo', title: 'Extract window helper' })
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    expect(container.querySelector('[data-stub="conversation"]')?.textContent).toBe('s9')
  })

  it('shows the server error inline when creating a session fails', async () => {
    vi.mocked(createAgentSession).mockRejectedValue(new Error('Not a git repository: D:/nope'))
    await mount()
    click(buttonByText('New session'))
    type(container.querySelector<HTMLInputElement>('#workbench-repo-path')!, 'D:/nope')
    act(() => { container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    await flush()
    expect(createAgentSession).toHaveBeenCalledWith({ repoPath: 'D:/nope' })
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('Not a git repository: D:/nope')
  })

  it('starts an independent chat session without a repoPath and can attach a repo later', async () => {
    const chatOnly: AgentSession = {
      ...session,
      id: 'c1',
      title: 'Brainstorm',
      repoPath: '',
      worktreePath: '',
      branch: '',
      baseCommit: '',
      hasNodeModules: false,
    }
    const attached: AgentSession = {
      ...chatOnly,
      repoPath: 'D:/code/repo',
      worktreePath: 'D:/code/.freellmapi-worktrees/repo/brainstorm',
      branch: 'agent/brainstorm',
      baseCommit: 'abcdef1234567890abcdef1234567890abcdef12',
    }
    vi.mocked(listAgentSessions).mockResolvedValue([])
    vi.mocked(createAgentSession).mockResolvedValue(chatOnly)
    vi.mocked(attachAgentRepo).mockResolvedValue(attached)

    await mount()
    vi.mocked(listAgentSessions).mockResolvedValue([chatOnly])
    click(buttonByText('New session'))
    type(container.querySelector<HTMLInputElement>('#workbench-session-title')!, 'Brainstorm')
    expect(buttonByText('Start chat')).toBeDefined()
    act(() => { container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    await flush()

    expect(createAgentSession).toHaveBeenCalledWith({ title: 'Brainstorm' })
    expect(getChanges).not.toHaveBeenCalled()
    expect(changesToggle()).toBeNull()
    expect(viewSwitch()).toBeNull()
    expect(container.textContent).toContain('Independent chat · stored locally')
    expect(events.conversationMounts).toBe(1)

    vi.mocked(listAgentSessions).mockResolvedValue([attached])
    click(buttonByText('Attach repo…'))
    type(container.querySelector<HTMLInputElement>('#workbench-attach-repo-path')!, 'D:/code/repo')
    act(() => { container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    await flush()

    expect(attachAgentRepo).toHaveBeenCalledWith('c1', 'D:/code/repo')
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    expect(changesToggle()).not.toBeNull()
    expect(viewSwitch()).not.toBeNull()
    expect(container.textContent).toContain('based on abcdef1')
    expect(events.conversationMounts).toBe(1)
  })

  it('groups sessions by project, renames a session, and deletes a session', async () => {
    const project: AgentProject = { id: 'p1', name: 'Core API', repoPath: 'D:/code/repo', createdAt: 1, updatedAt: 1 }
    const projSession: AgentSession = { ...session, id: 's-proj', projectId: 'p1', title: 'Grouped session' }
    const chat: AgentSession = {
      ...session,
      id: 'c-ind',
      projectId: '',
      title: 'Loose brainstorm',
      repoPath: '',
      worktreePath: '',
      branch: '',
      baseCommit: '',
    }
    vi.mocked(listAgentProjects).mockResolvedValue([project])
    vi.mocked(listAgentSessions).mockResolvedValue([projSession, chat])
    vi.mocked(updateAgentSession).mockResolvedValue({ ...projSession, title: 'Renamed session' })
    vi.mocked(deleteAgentSession).mockResolvedValue({ branchDeleted: false })

    await mount()
    expect(container.textContent).toContain('Core API')
    expect(container.textContent).toContain('Independent chats')
    expect(container.textContent).toContain('Grouped session')
    expect(container.textContent).toContain('Loose brainstorm')

    const renameBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Rename"]')!
    act(() => renameBtn.click())
    const renameInput = container.querySelector<HTMLInputElement>('#workbench-rename-session')!
    type(renameInput, 'Renamed session')
    act(() => { container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    await flush()
    expect(updateAgentSession).toHaveBeenCalledWith('s-proj', { title: 'Renamed session' })

    const deleteBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Delete"]')!
    act(() => deleteBtn.click())
    expect(container.textContent).toContain('Delete session')
    click(buttonByText('Delete session'))
    await flush()
    expect(deleteAgentSession).toHaveBeenCalledWith('s-proj', false)
  })
})
