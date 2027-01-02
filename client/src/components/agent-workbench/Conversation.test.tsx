// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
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
  todos: [],
  usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0, calls: 0, contextTokens: 0, contextBudget: 0, estimated: false },
  contextStart: 0,
  digest: '',
  compactions: 0,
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
      if (path === '/api/agent/sessions/s1/context') return { tokens: 1200, budget: 100000, contextStart: 0, digest: '', compactions: 0, usage: session.usage }
      if (path === '/api/agent/sessions/s1/jobs') return { jobs: [] }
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
    <QueryClientProvider client={new QueryClient()}>
      <I18nProvider initialLocale="en">
        <WorkbenchEventsProvider sessionId="s1">
          <Conversation sessionId="s1" />
        </WorkbenchEventsProvider>
      </I18nProvider>
    </QueryClientProvider>,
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

  it('turns Send into Stop while status is running or waiting, and keeps the box open for typing ahead', async () => {
    await mount()
    expect(textarea().disabled).toBe(false)
    expect(buttonByText('Stop')).toBeUndefined()

    emit({ type: 'status', status: 'running' })
    expect(textarea().disabled).toBe(false)
    expect(container.textContent).toContain('Working…')
    expect(buttonByText('Stop')).toBeDefined()

    emit({ type: 'status', status: 'waiting_approval' })
    expect(buttonByText('Stop')).toBeDefined()

    emit({ type: 'status', status: 'waiting_answer' })
    expect(container.textContent).toContain('Waiting for your answer…')
    expect(buttonByText('Stop')).toBeDefined()

    emit({ type: 'status', status: 'idle' })
    expect(buttonByText('Stop')).toBeUndefined()
    expect(container.textContent).not.toContain('Working…')
  })

  it('starts with Stop when the loaded session is already running', async () => {
    session = detail({ status: 'running' })
    await mount()
    expect(buttonByText('Stop')).toBeDefined()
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
    expect(buttonByText('Stop')).toBeDefined()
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
    expect(buttonByText('Stop')).toBeDefined()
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

describe('Conversation harness features', () => {
  it('shows the plan from todos events with progress', async () => {
    await mount()
    emit({ type: 'todos', todos: [
      { id: '1', text: 'Read the loader', status: 'done' },
      { id: '2', text: 'Split the helpers', status: 'in_progress' },
      { id: '3', text: 'Run the tests', status: 'pending' },
    ] })
    const plan = container.querySelector('[aria-label="Plan"]')!
    expect(plan.textContent).toContain('1/3')
    expect(plan.querySelector('[data-status="in_progress"]')!.textContent).toBe('Split the helpers')
  })

  it('shows the context meter from the context endpoint and live context events', async () => {
    await mount()
    expect(container.textContent).toContain('1.2k / 100k')
    emit({ type: 'context', tokens: 54_000, budget: 100_000 })
    expect(container.textContent).toContain('54.0k / 100k')
    expect(container.querySelector('[role="meter"]')!.getAttribute('aria-valuenow')).toBe('54000')
  })

  it('answers an ask_user question with an option and records the answer', async () => {
    await mount()
    emit({ type: 'status', status: 'waiting_answer' })
    emit({ type: 'question', questionId: 'q1', question: 'Which file layout?', options: ['One file', 'Per helper'] })
    act(() => buttonByText('Per helper')!.click())
    await flush()
    expect(posts()).toContainEqual({ path: '/api/agent/sessions/s1/answer', body: { questionId: 'q1', answer: 'Per helper' } })
    expect(container.textContent).toContain('Answered: Per helper')
  })

  it('offers Always allow for a simple command and warns for one outside the repository copy', async () => {
    await mount()
    emit({ ...approval, prefix: 'npm test', canAlwaysAllow: true } as AgentEvent)
    act(() => buttonByText('Always allow npm test')!.click())
    await flush()
    expect(posts()).toContainEqual({ path: '/api/agent/sessions/s1/approval', body: { callId: 'call_7', approved: true, always: 'project' } })

    emit({ type: 'approval_required', callId: 'call_8', command: 'ls', cwd: 'D:/elsewhere', outside: true, canAlwaysAllow: false })
    expect(container.textContent).toContain("runs outside the session's copy")
    expect(buttonByText('Always allow ls')).toBeUndefined()
  })

  it('folds consecutive tool calls into one steps row, and hides plan updates', async () => {
    await mount()
    emit({ type: 'status', status: 'running' })
    emit({ type: 'tool_call', id: 'a', name: 'read_file', args: { path: 'a.ts' } })
    emit({ type: 'tool_result', id: 'a', name: 'read_file', ok: true, output: 'x' })
    emit({ type: 'tool_call', id: 't', name: 'update_todos', args: {} })
    emit({ type: 'tool_call', id: 'b', name: 'grep_search', args: { query: 'limit' } })
    emit({ type: 'tool_result', id: 'b', name: 'grep_search', ok: true, output: 'y' })
    expect(container.textContent).toContain('2 steps')
    expect(container.querySelector('[data-tool="update_todos"]')).toBeNull()
    // The group still being worked in stays open.
    expect(container.querySelector('[data-tool="read_file"]')).not.toBeNull()
  })

  it('runs /compact with a focus and shows the divider the server announces', async () => {
    vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
      if (!init?.method) {
        if (path.endsWith('/context')) return { tokens: 0, budget: 0 }
        if (path.endsWith('/jobs')) return { jobs: [] }
        return session
      }
      if (path.endsWith('/compact')) return { compacted: true, contextStart: 4, digest: '## Goal' }
      return { ok: true }
    })
    await mount()
    typeInto(textarea(), '/compact the rate limiter')
    pressEnter(textarea())
    await flush()
    expect(posts()).toContainEqual({ path: '/api/agent/sessions/s1/compact', body: { focus: 'the rate limiter' } })
    emit({ type: 'compaction', digest: '## Goal\nSplit helpers', contextStart: 4, beforeTokens: 90_000, afterTokens: 12_000, auto: false })
    expect(container.textContent).toContain('Earlier turns summarized (90.0k → 12.0k)')
  })

  it('picks a file for an @ mention from the file search', async () => {
    vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
      if (!init?.method) {
        if (path.includes('/files?q=')) return { files: ['server/src/rate-limit.ts', 'server/src/index.ts'] }
        if (path.endsWith('/context')) return { tokens: 0, budget: 0 }
        if (path.endsWith('/jobs')) return { jobs: [] }
        return session
      }
      return { status: 'running' }
    })
    await mount()
    typeInto(textarea(), 'Look at @rate')
    await flush()
    const options = container.querySelectorAll('[role="option"]')
    expect(options).toHaveLength(2)
    pressEnter(textarea())
    expect(textarea().value).toBe('Look at @server/src/rate-limit.ts ')
    expect(posts()).toEqual([])
  })

  it('shows attached files as chips instead of their contents', async () => {
    session = detail({ messages: [
      { role: 'user', content: 'Explain @a.ts\n\n[Attached files]\n<file path="a.ts">\nconst secret = 1\n</file>' },
    ] })
    await mount()
    expect(container.querySelector('[data-role="user"]')!.textContent).toBe('Explain @a.ts')
    expect(container.textContent).not.toContain('const secret')
    expect(container.textContent).toContain('a.ts')
  })

  it('offers Continue when the agent paused', async () => {
    await mount()
    emit({ type: 'status', status: 'paused' })
    act(() => buttonByText('Continue')!.click())
    await flush()
    expect(posts()).toContainEqual({ path: '/api/agent/sessions/s1/continue', body: undefined })
  })

  it('streams a background command and stops it', async () => {
    await mount()
    emit({ type: 'job_start', jobId: 'j1', command: 'npm run dev', cwd: '.' })
    emit({ type: 'job_output', jobId: 'j1', text: 'ready on :5173\n' })
    expect(container.querySelector('[data-job="j1"]')!.textContent).toContain('ready on :5173')
    act(() => (container.querySelector('[data-job="j1"] button') as HTMLButtonElement).click())
    await flush()
    expect(posts()).toContainEqual({ path: '/api/agent/sessions/s1/jobs/j1/stop', body: undefined })
    emit({ type: 'job_exit', jobId: 'j1', exitCode: 0 })
    expect(container.querySelector('[data-job="j1"]')!.textContent).toContain('Exited (0)')
  })
})

describe('Conversation guardrails and turn summary', () => {
  it('allows a command everywhere, and answers from the keyboard', async () => {
    await mount()
    emit({ ...approval, prefix: 'npm test', canAlwaysAllow: true } as AgentEvent)
    act(() => buttonByText('Everywhere')!.click())
    await flush()
    expect(posts()).toContainEqual({ path: '/api/agent/sessions/s1/approval', body: { callId: 'call_7', approved: true, always: 'global' } })

    emit({ type: 'approval_required', callId: 'call_9', command: 'npm run lint', cwd: 'D:/repo', canAlwaysAllow: false })
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', altKey: true })) })
    await flush()
    expect(posts()).toContainEqual({ path: '/api/agent/sessions/s1/approval', body: { callId: 'call_9', approved: true } })
  })

  it('marks a refused call as blocked, shows the check and closes the turn with a summary', async () => {
    await mount()
    emit({ type: 'status', status: 'running' })
    emit({ type: 'tool_call', id: 'w', name: 'write_file', args: { path: '.env', content: 'X=1' } })
    emit({ type: 'guardrail', callId: 'w', name: 'write_file', reason: '".env" is a protected path (.env) and cannot be changed' })
    emit({ type: 'tool_result', id: 'w', name: 'write_file', ok: false, output: 'Blocked by a guardrail: ".env" is a protected path' })
    expect(container.querySelector('[data-tool="write_file"]')!.textContent).toContain('Blocked')

    emit({ type: 'message', role: 'assistant', content: 'Done.', model: 'kilo/m', ms: 12_300 })
    expect(container.textContent).toContain('kilo/m · 12s')

    emit({ type: 'verify', command: 'npm test', status: 'running' })
    expect(container.querySelector('[data-check="running"]')!.textContent).toContain('npm test')
    emit({ type: 'verify', command: 'npm test', status: 'failed', output: 'FAIL cart' })
    expect(container.querySelector('[data-check="running"]')).toBeNull()
    expect(container.querySelector('[data-check="failed"]')).not.toBeNull()

    emit({
      type: 'turn_summary',
      summary: {
        durationMs: 125_000, steps: 9, promptTokens: 40_000, completionTokens: 1_500,
        files: ['src/cart.js'], verify: { command: 'npm test', ok: true }, blocked: 1, outcome: 'done',
      },
    })
    const card = container.querySelector('[data-turn-summary="done"]')!
    expect(card.textContent).toContain('2m 05s')
    expect(card.textContent).toContain('Steps: 9')
    expect(card.textContent).toContain('41.5k tokens')
    expect(card.textContent).toContain('Files changed: 1')
    expect(card.textContent).toContain('Checked')
    expect(card.textContent).toContain('Calls refused by guardrails: 1')
  })

  it('rebuilds checks, blocked calls and summaries from the saved conversation', async () => {
    const messages: AgentMessage[] = [
      { role: 'user', content: 'Fix the cart' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'g', type: 'function', function: { name: 'run_command', arguments: '{"command":"git push"}' } }] },
      { role: 'tool', tool_call_id: 'g', name: 'run_command', content: 'Blocked by a guardrail: this command is not allowed because it publishes commits to a remote. Do not try to get around this.' },
      { role: 'assistant', content: 'Done.', ms: 900 },
      { role: 'user', content: '[Harness check] `npm test` failed after your changes, so the task is not done yet:\n\n```text\nFAIL cart\n```\n\nRe-read.' },
      {
        role: 'assistant', content: 'Fixed.',
        summary: { durationMs: 4_000, steps: 3, promptTokens: 900, completionTokens: 100, files: [], blocked: 1, outcome: 'done', verify: { command: 'npm test', ok: true } },
      },
    ]
    session = detail({ messages })
    await mount()
    expect(container.querySelector('[data-tool="run_command"]')!.textContent).toContain('Blocked')
    expect(container.querySelector('[data-check="failed"]')!.textContent).toContain('npm test')
    expect([...container.querySelectorAll('[data-role="user"]')].map(n => n.textContent)).toEqual(['Fix the cart'])
    expect(container.querySelector('[data-turn-summary="done"]')!.textContent).toContain('No files changed')
    expect(container.textContent).toContain('900ms')
  })
})


describe('Conversation, Claude Code style conveniences', () => {
  const calls = (method: string) => vi.mocked(apiFetch).mock.calls
    .filter(([, init]) => init?.method === method)
    .map(([path, init]) => ({ path, body: init?.body === undefined ? undefined : JSON.parse(init.body as string) }))
  const key = (el: HTMLElement, key: string, opts: KeyboardEventInit = {}) =>
    act(() => { el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts })) })

  /** Extra GET answers on top of the default mock. */
  function withGets(extra: Record<string, unknown>) {
    const base = vi.mocked(apiFetch).getMockImplementation()!
    vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
      if (!init?.method && path in extra) return extra[path]
      if (path.endsWith('/rewind')) return extra['rewind']
      return base(path, init)
    })
  }

  it('queues a message typed while the agent works and sends it when the turn ends', async () => {
    await mount()
    emit({ type: 'status', status: 'running' })
    typeInto(textarea(), 'Also update the README')
    pressEnter(textarea())
    await flush()
    expect(posts()).toEqual([])
    expect(container.querySelector('[data-queued]')!.textContent).toContain('Also update the README')
    emit({ type: 'status', status: 'idle' })
    await flush()
    expect(posts()).toEqual([{ path: '/api/agent/sessions/s1/prompt', body: { prompt: 'Also update the README' } }])
    expect(container.querySelector('[data-queued]')).toBeNull()
  })

  it('stops the agent on Esc and walks back through earlier prompts with Up', async () => {
    session = detail({ messages: [{ role: 'user', content: 'First prompt' }, { role: 'assistant', content: 'ok' }] })
    await mount()
    key(textarea(), 'ArrowUp')
    expect(textarea().value).toBe('First prompt')
    key(textarea(), 'ArrowDown')
    expect(textarea().value).toBe('')

    emit({ type: 'status', status: 'running' })
    key(textarea(), 'Escape')
    await flush()
    expect(posts().map(p => p.path)).toContain('/api/agent/sessions/s1/cancel')
  })

  it('plan mode: Shift+Tab turns it on, and approving the plan turns it off and runs it', async () => {
    await mount()
    key(textarea(), 'Tab', { shiftKey: true })
    await flush()
    expect(calls('PATCH')).toContainEqual({ path: '/api/agent/sessions/s1', body: { planMode: true } })
    expect(container.textContent).toContain('Plan mode')

    emit({ type: 'message', role: 'assistant', content: '1. Edit cart.js\n2. Run the tests' })
    emit({
      type: 'turn_summary',
      summary: { durationMs: 1000, steps: 1, promptTokens: 10, completionTokens: 5, files: [], blocked: 0, outcome: 'done' },
    })
    expect(container.querySelector('[data-plan-ready]')).not.toBeNull()
    act(() => buttonByText('Approve and run')!.click())
    await flush()
    expect(calls('PATCH')).toContainEqual({ path: '/api/agent/sessions/s1', body: { planMode: false } })
    expect(posts()).toContainEqual({
      path: '/api/agent/sessions/s1/prompt',
      body: { prompt: 'The plan is approved. Carry it out now, step by step, and check the result when you are done.' },
    })
  })

  it('offers the project commands and sends them expanded', async () => {
    withGets({
      '/api/agent/sessions/s1/commands': {
        commands: [{ name: 'fix-issue', description: 'Fix a GitHub issue', body: 'Fix issue $ARGUMENTS with a test.', source: '.claude/commands/fix-issue.md' }],
      },
    })
    await mount()
    typeInto(textarea(), '/fi')
    expect(container.querySelector('[role="listbox"]')!.textContent).toContain('Fix a GitHub issue')
    typeInto(textarea(), '/fix-issue #42')
    pressEnter(textarea())
    await flush()
    expect(posts()).toContainEqual({ path: '/api/agent/sessions/s1/prompt', body: { prompt: 'Fix issue #42 with a test.' } })
  })

  it('edits an earlier prompt: rewinds there and puts its text back in the box', async () => {
    session = detail({ messages: [
      { role: 'user', content: 'Fix the cart' }, { role: 'assistant', content: 'Done.' },
      { role: 'user', content: 'Now the slug' }, { role: 'assistant', content: 'Done too.' },
    ] })
    withGets({ rewind: { session: { ...detail({ messages: [{ role: 'user', content: 'Fix the cart' }, { role: 'assistant', content: 'Done.' }] }) }, prompt: 'Now the slug' } })
    await mount()
    const edits = [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Edit and resend from here"]')]
    expect(edits).toHaveLength(2)
    act(() => edits[1].click())
    act(() => buttonByText('Edit only')!.click())
    await flush()
    expect(posts()).toContainEqual({ path: '/api/agent/sessions/s1/rewind', body: { ordinal: 1 } })
    expect(textarea().value).toBe('Now the slug')
    expect([...container.querySelectorAll('[data-role="user"]')].map(n => n.textContent)).toEqual(['Fix the cart'])
  })

  it('edit and restore files: rewinds with files, shows what came back and refills the images', async () => {
    session = detail({ messages: [{ role: 'user', content: 'Match the mockup', images: ['data:image/png;base64,AAAA'], checkpoint: 'abc' }, { role: 'assistant', content: 'Done.' }] })
    withGets({ rewind: { session: detail({ messages: [] }), prompt: 'Match the mockup', images: ['data:image/png;base64,AAAA'], files: { restored: ['a.css'], removed: ['b.css'] } } })
    await mount()
    // The pasted image shows in the message.
    expect(container.querySelectorAll('[data-image] img')).toHaveLength(1)
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Edit and resend from here"]')!.click())
    act(() => buttonByText('Edit and restore files')!.click())
    await flush()
    expect(posts()).toContainEqual({ path: '/api/agent/sessions/s1/rewind', body: { ordinal: 0, files: true } })
    expect(container.textContent).toContain('2 file(s) put back')
    expect(textarea().value).toBe('Match the mockup')
    // The image is back in the composer, ready to send again.
    expect(container.querySelectorAll('[aria-label="Attached images"] img')).toHaveLength(1)
  })

  it('sends pasted images with the prompt, and they can be removed first', async () => {
    const OrigReader = globalThis.FileReader
    class FakeReader {
      result: string | null = null
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      readAsDataURL(file: File) {
        this.result = `data:${file.type};base64,${btoa(file.name)}`
        queueMicrotask(() => this.onload?.())
      }
    }
    vi.stubGlobal('FileReader', FakeReader)
    // jsdom never loads images; the reader's data URL goes as it is.
    const OrigImage = globalThis.Image
    vi.stubGlobal('Image', class { onerror: (() => void) | null = null; set src(_v: string) { queueMicrotask(() => this.onerror?.()) } })
    try {
      await mount()
      const paste = (names: string[]) => act(() => {
        const e = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown }
        e.clipboardData = { files: names.map(n => new File(['x'], n, { type: 'image/png' })) }
        textarea().dispatchEvent(e)
      })
      paste(['one.png', 'two.png'])
      await flush()
      expect(container.querySelectorAll('[aria-label="Attached images"] img')).toHaveLength(2)
      act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Remove image 2"]')!.click())
      typeInto(textarea(), 'Make it look like this')
      pressEnter(textarea())
      await flush()
      expect(posts()).toContainEqual({
        path: '/api/agent/sessions/s1/prompt',
        body: { prompt: 'Make it look like this', images: [`data:image/png;base64,${btoa('one.png')}`] },
      })
      expect(container.querySelector('[aria-label="Attached images"]')).toBeNull()
    } finally {
      vi.stubGlobal('FileReader', OrigReader)
      vi.stubGlobal('Image', OrigImage)
    }
  })

  it('has a copy button on replies', async () => {
    session = detail({ messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello there' }] })
    await mount()
    expect(container.querySelector('button[aria-label="Copy reply"]')).not.toBeNull()
  })
})
