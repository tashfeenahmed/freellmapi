// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import type { AgentEvent, AgentMessage, AgentSessionDetail } from '@/lib/agent-api'
import { WorkbenchEventsProvider } from './WorkbenchEventsProvider'
import { Conversation } from './Conversation'

const events = vi.hoisted(() => ({
  emit: null as ((e: AgentEvent) => void) | null,
  sessionId: null as string | null,
  /** useAgentEvents calls, i.e. renders of a component holding a stream. */
  calls: 0,
}))

// The wire: every agent-api call goes through apiFetch, so its calls are the requests.
vi.mock('@/lib/api', () => ({ apiFetch: vi.fn(), getToken: () => null }))
vi.mock('@/hooks/use-agent-events', () => ({
  useAgentEvents: (sessionId: string | null, onEvent: (e: AgentEvent) => void) => {
    events.calls++
    events.sessionId = sessionId
    events.emit = onEvent
    return { connected: true }
  },
}))

const detail = (over: Partial<AgentSessionDetail> = {}): AgentSessionDetail => ({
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
  createdAt: 1,
  updatedAt: 1,
  messages: [],
  ...over,
})

let root: Root
let container: HTMLDivElement
let session: AgentSessionDetail

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  session = detail()
  vi.mocked(apiFetch).mockReset().mockImplementation(async (path: string, init?: RequestInit) => {
    if (!init?.method) {
      if (path === '/api/agent/sessions/s1') return session
      throw new Error(`unexpected GET ${path}`)
    }
    if (path.endsWith('/prompt')) return { status: 'running' }
    return { ok: true }
  })
  events.emit = null
  events.sessionId = null
  events.calls = 0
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

async function mount() {
  act(() => root.render(
    <I18nProvider initialLocale="en">
      <WorkbenchEventsProvider sessionId="s1">
        <Conversation sessionId="s1" />
      </WorkbenchEventsProvider>
    </I18nProvider>,
  ))
  await flush()
}

const emit = (e: AgentEvent) => act(() => events.emit!(e))
const buttonByText = (text: string) =>
  [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === text)
const textarea = () => container.querySelector('textarea')!
const posts = () => vi.mocked(apiFetch).mock.calls
  .filter(([, init]) => init?.method === 'POST')
  .map(([path, init]) => ({ path, body: init?.body === undefined ? undefined : JSON.parse(init.body as string) }))

function typeInto(el: HTMLTextAreaElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
function pressEnter(el: HTMLElement, shiftKey = false) {
  act(() => { el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey, bubbles: true, cancelable: true })) })
}

const approval: AgentEvent = {
  type: 'approval_required',
  callId: 'call_7',
  command: 'npm test -- --run rate-limit',
  cwd: 'D:/code/.freellmapi-worktrees/repo/split-ratelimit/server',
}

describe('Conversation', () => {
  it('renders the command and cwd of an approval_required event', async () => {
    await mount()
    emit({ type: 'status', status: 'waiting_approval' })
    emit(approval)
    const row = container.querySelector('[aria-label="Command approval"]')
    expect(row).not.toBeNull()
    expect(row!.textContent).toContain('npm test -- --run rate-limit')
    expect(row!.textContent).toContain('D:/code/.freellmapi-worktrees/repo/split-ratelimit/server')
    // The server re-sends an open approval to a reconnecting client: still one row.
    emit(approval)
    expect(container.querySelectorAll('[aria-label="Command approval"]')).toHaveLength(1)
  })

  it('shows a long cwd in full, never truncated', async () => {
    const cwd = 'D:/code/.freellmapi-worktrees/some-long-repository-name/split-rate-limit-helpers/packages/server/src/lib'
    await mount()
    emit({ ...approval, cwd })
    const row = container.querySelector('[aria-label="Command approval"]')!
    const holder = [...row.querySelectorAll<HTMLElement>('*')].find(el => el.textContent === cwd)
    expect(holder).toBeDefined()
    // Neither the element nor any ancestor in the row clips the text.
    for (let el: HTMLElement | null = holder!; el && el !== row; el = el.parentElement) {
      expect(el.className).not.toMatch(/\b(truncate|text-ellipsis|line-clamp-\d+)\b/)
    }
    expect(holder!.className).toMatch(/\bbreak-all\b/)
    expect(holder!.hasAttribute('title')).toBe(false)
  })

  it('clicking Allow POSTs {callId, approved:true}, and Deny posts approved:false', async () => {
    await mount()
    emit({ type: 'status', status: 'waiting_approval' })
    emit(approval)
    await act(async () => { buttonByText('Allow')!.click() })
    await flush()
    expect(posts()).toEqual([{ path: '/api/agent/sessions/s1/approval', body: { callId: 'call_7', approved: true } }])
    expect(container.querySelector('[aria-label="Command approval"]')!.textContent).toContain('Allowed')
    expect(buttonByText('Allow')).toBeUndefined()

    emit({ ...approval, callId: 'call_8', command: 'rm -rf dist' })
    await act(async () => { buttonByText('Deny')!.click() })
    await flush()
    expect(posts()[1]).toEqual({ path: '/api/agent/sessions/s1/approval', body: { callId: 'call_8', approved: false } })
  })

  it('disables the composer while status is running or waiting_approval', async () => {
    await mount()
    expect(textarea().disabled).toBe(false)
    expect(buttonByText('Stop')).toBeUndefined()

    emit({ type: 'status', status: 'running' })
    expect(textarea().disabled).toBe(true)
    expect(container.textContent).toContain('Working…')
    expect(buttonByText('Stop')).toBeDefined()

    emit({ type: 'status', status: 'waiting_approval' })
    expect(textarea().disabled).toBe(true)
    expect(buttonByText('Stop')).toBeDefined()

    emit({ type: 'status', status: 'idle' })
    expect(textarea().disabled).toBe(false)
    expect(container.textContent).not.toContain('Working…')
  })

  it('starts disabled when the loaded session is already running', async () => {
    session = detail({ status: 'running' })
    await mount()
    expect(textarea().disabled).toBe(true)
  })

  it('sending a prompt POSTs /prompt', async () => {
    await mount()
    typeInto(textarea(), 'Split the helpers into their own file')
    // Shift+Enter is a newline, not a send.
    pressEnter(textarea(), true)
    expect(posts()).toEqual([])
    pressEnter(textarea())
    await flush()
    expect(posts()).toEqual([{ path: '/api/agent/sessions/s1/prompt', body: { prompt: 'Split the helpers into their own file' } }])
    expect(textarea().value).toBe('')
    expect(textarea().disabled).toBe(true)
  })

  it('shows an inline note when the prompt is refused with 409', async () => {
    vi.mocked(apiFetch).mockImplementation(async (_path: string, init?: RequestInit) => {
      if (!init?.method) return session
      throw Object.assign(new Error('The agent is still working on this session.'), { status: 409 })
    })
    await mount()
    typeInto(textarea(), 'Also rename the file')
    pressEnter(textarea())
    await flush()
    expect(container.textContent).toContain('The agent is still working on the last prompt.')
    expect(textarea().value).toBe('Also rename the file')
  })

  it('Stop calls cancel', async () => {
    await mount()
    emit({ type: 'status', status: 'running' })
    await act(async () => { buttonByText('Stop')!.click() })
    await flush()
    expect(posts()).toEqual([{ path: '/api/agent/sessions/s1/cancel', body: undefined }])
  })

  it('renders live messages and a tool row that expands to its output', async () => {
    await mount()
    emit({ type: 'message', role: 'user', content: 'Fix the typo' })
    emit({ type: 'message', role: 'assistant', content: 'Reading **the file** first.' })
    emit({ type: 'tool_call', id: 'c1', name: 'edit_file', args: { path: 'src/a.ts', target: 'teh\nfoo', replacement: 'the' } })
    emit({ type: 'tool_result', id: 'c1', name: 'edit_file', ok: true, output: 'Successfully applied 1 edit(s) to "src/a.ts".' })

    const user = container.querySelector('[data-role="user"]')!
    expect(user.textContent).toBe('Fix the typo')
    expect(container.querySelector('[data-role="assistant"] strong')?.textContent).toBe('the file')

    const tool = container.querySelector<HTMLButtonElement>('[data-tool="edit_file"] button[aria-expanded]')!
    expect(tool.textContent).toBe('edit_filesrc/a.ts+1 −2')
    expect(tool.getAttribute('aria-expanded')).toBe('false')
    expect(container.textContent).not.toContain('Successfully applied')
    act(() => tool.click())
    expect(tool.getAttribute('aria-expanded')).toBe('true')
    expect(container.textContent).toContain('Successfully applied 1 edit(s)')
  })

  it('renders history: bubbles, markdown and tool rows for both tool-call dialects', async () => {
    const messages: AgentMessage[] = [
      { role: 'system', content: 'You are a coding assistant.' },
      { role: 'user', content: 'Run the tests' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'n1', type: 'function', function: { name: 'run_command', arguments: '{"command":"npm test"}' } }],
      },
      { role: 'tool', name: 'run_command', tool_call_id: 'n1', content: '12 passed' },
      { role: 'assistant', content: 'Now the config.\n<tool_call name="write_file">{"path":"cfg.json","content":"{\\n}\\n"}</tool_call>' },
      { role: 'user', content: '[tool_result name=write_file id=call_x1]\nSuccessfully wrote 4 bytes to cfg.json' },
      { role: 'assistant', content: 'All **12** tests pass.' },
    ]
    session = detail({ messages })
    await mount()

    expect([...container.querySelectorAll('[data-role="user"]')].map(n => n.textContent)).toEqual(['Run the tests'])
    expect(container.textContent).not.toContain('You are a coding assistant.')
    expect(container.textContent).not.toContain('[tool_result')
    expect(container.textContent).not.toContain('<tool_call')
    const rows = [...container.querySelectorAll('[data-tool] button[aria-expanded]')].map(b => b.textContent)
    expect(rows).toEqual(['run_commandnpm test', 'write_filecfg.json+2'])
    expect(container.querySelector('[data-role="assistant"]')?.textContent).toBe('Now the config.')
    expect(container.querySelectorAll('[data-role="assistant"]')[1].querySelector('strong')?.textContent).toBe('12')
  })


  it('listens on the shared stream instead of opening its own', async () => {
    await mount()
    events.calls = 0
    // A status event re-renders the Conversation only, not the provider holding the stream.
    emit({ type: 'status', status: 'running' })
    expect(textarea().disabled).toBe(true)
    expect(events.calls).toBe(0)
  })

  it('streams live phases and thought process, and renders model attribution and collapsed trace on messages', async () => {
    await mount()
    emit({ type: 'status', status: 'running' })
    emit({ type: 'phase', phase: 'thinking' })
    expect(container.textContent).toContain('Thinking…')

    emit({ type: 'reasoning_delta', text: 'Checking config loader. ' })
    expect(container.textContent).toContain('Thought process')
    expect(container.textContent).toContain('Checking config loader.')

    emit({ type: 'phase', phase: 'subagent', detail: 'spawn_subagent' })
    expect(container.textContent).toContain('Running subagent (spawn_subagent)…')

    emit({ type: 'phase', phase: 'responding' })
    emit({ type: 'message_delta', text: 'Updated ' })
    expect(container.textContent).toContain('Writing response…')
    expect(container.textContent).toContain('Updated')

    emit({
      type: 'message',
      role: 'assistant',
      content: 'All set.',
      model: 'groq/llama-3.3-70b',
      reasoning: 'Verified config.',
    })
    emit({ type: 'status', status: 'idle' })

    const assistant = container.querySelector('[data-role="assistant"]')!
    expect(assistant.textContent).toContain('All set.')
    expect(assistant.textContent).toContain('groq/llama-3.3-70b')
    const traceBtn = [...assistant.querySelectorAll('button')].find(b => b.textContent?.includes('Thought process'))!
    expect(traceBtn.getAttribute('aria-expanded')).toBe('false')
    expect(assistant.textContent).not.toContain('Verified config.')
    act(() => traceBtn.click())
    expect(traceBtn.getAttribute('aria-expanded')).toBe('true')
    expect(assistant.textContent).toContain('Verified config.')
  })
})
