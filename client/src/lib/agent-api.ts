// Typed wrappers over the Agent Workbench API (server/src/routes/agent.ts).
// The DTO shapes are copied from the server; the client never imports server code.

import { apiFetch } from '@/lib/api'

export type AgentSessionStatus = 'idle' | 'running' | 'waiting_approval' | 'waiting_answer' | 'paused' | 'interrupted' | 'error'

export type TodoStatus = 'pending' | 'in_progress' | 'done'

export interface TodoItem {
  id: string
  text: string
  status: TodoStatus
}

export interface AgentUsage {
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  calls: number
  contextTokens: number
  contextBudget: number
  estimated: boolean
}

export interface AgentMemory {
  scope: string
  key: string
  text: string
  source: 'agent' | 'learned' | 'user'
  uses: number
  global: boolean
  createdAt: number
  updatedAt: number
}

export interface AgentJob {
  id: string
  command: string
  cwd: string
  running: boolean
  exitCode: number | null
  startedAt: number
}

export interface AgentStatus {
  enabled: boolean
  local: boolean
  gitAvailable: boolean
}

export interface AgentProject {
  id: string
  name: string
  repoPath: string
  createdAt: number
  updatedAt: number
}

export interface AgentSession {
  id: string
  projectId: string
  title: string
  status: AgentSessionStatus
  model: string
  repoPath: string
  worktreePath: string
  /** Its own git worktree on a branch, or directly in a plain folder (older servers send nothing). */
  kind?: 'worktree' | 'folder' | 'chat'
  branch: string
  baseCommit: string
  allowCommands: boolean
  /** The agent investigates and proposes a plan; it may not change anything. */
  planMode?: boolean
  hasNodeModules: boolean
  /** A Node project (has package.json) whose dependencies are not installed. */
  depsMissing?: boolean
  /** The worktree folder was deleted from disk after the session was created. */
  worktreeMissing?: boolean
  todos: TodoItem[]
  usage: AgentUsage
  /** Index in the saved messages of the first one the model still sees. */
  contextStart: number
  /** Summary of everything before contextStart. */
  digest: string
  compactions: number
  createdAt: number
  updatedAt: number
}

export interface AgentToolCall {
  id: string
  type: string
  function: { name: string; arguments: string }
}

export interface AgentMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  /** Images pasted with a prompt, as data URLs. */
  images?: string[]
  /** Set on prompts that have a file checkpoint to rewind to. */
  checkpoint?: string
  name?: string
  tool_call_id?: string
  tool_calls?: AgentToolCall[]
  model?: string
  reasoning?: string
  timestamp?: number
  /** How long the model took for this message, in ms. */
  ms?: number
  /** Set on the last message of a turn. */
  summary?: TurnSummary
}

/** What one turn did (TurnSummary on the server). */
export interface TurnSummary {
  durationMs: number
  steps: number
  promptTokens: number
  completionTokens: number
  files: string[]
  verify?: { command: string; ok: boolean }
  blocked: number
  protectedTouched?: string[]
  outcome: 'done' | 'paused' | 'error' | 'cancelled'
}

export interface GuardrailSettings {
  protectedPaths: string[]
  blockedCommands: string[]
  verifyCommand: string
  checkedFinish: boolean
  turnTokenBudget: number
}

export interface GuardrailsView {
  settings: GuardrailSettings
  builtInProtectedPaths: string[]
  /** Commands refused everywhere: a short example and why. */
  builtInBlocked: Array<{ label: string; reason: string }>
  /** What the checked finish runs today: the configured command, or one learned from the project. */
  effectiveVerifyCommand: string
}

/** Where "Always allow" applies. */
export type AlwaysScope = 'project' | 'global'

export interface AgentSessionDetail extends AgentSession {
  messages: AgentMessage[]
}

export interface FileChange {
  /** POSIX-style path relative to the worktree. */
  path: string
  status: 'added' | 'modified' | 'deleted' | 'renamed'
  additions: number | null
  deletions: number | null
  binary: boolean
  /** Staged: the index differs from HEAD. */
  kept: boolean
  /** Kept, and the file changed again in the worktree since. */
  changedSinceKept: boolean
}

export interface BranchCommit {
  sha: string
  subject: string
  /** Author time, unix seconds. */
  time: number
}

export interface ChangeSet {
  uncommitted: FileChange[]
  commits: BranchCommit[]
}

/** Frames of the session event stream (AgentFrame on the server). */
export type AgentEvent =
  | { type: 'status'; status: AgentSessionStatus }
  | { type: 'phase'; phase: string; detail?: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'message_delta'; text: string }
  | { type: 'message'; role: string; content: string; images?: string[]; model?: string; reasoning?: string; ms?: number }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; id: string; name: string; ok: boolean; output: string }
  | { type: 'approval_required'; callId: string; command: string; cwd: string; outside?: boolean; prefix?: string; canAlwaysAllow?: boolean }
  | { type: 'approval_resolved'; callId: string; approved: boolean }
  | { type: 'question'; questionId: string; question: string; options: string[] }
  | { type: 'question_resolved'; questionId: string; answer: string }
  | { type: 'changes'; count: number }
  | { type: 'todos'; todos: TodoItem[] }
  | { type: 'usage'; usage: AgentUsage }
  | { type: 'context'; tokens: number; budget: number }
  | { type: 'compaction'; digest: string; contextStart: number; beforeTokens: number; afterTokens: number; auto: boolean }
  | { type: 'memories'; added: Array<{ key: string; text: string }> }
  | { type: 'job_start'; jobId: string; command: string; cwd: string }
  | { type: 'job_output'; jobId: string; text: string }
  | { type: 'job_exit'; jobId: string; exitCode: number | null }
  | { type: 'verify'; command: string; status: 'running' | 'passed' | 'failed'; output?: string }
  | { type: 'guardrail'; callId: string; name: string; reason: string }
  | { type: 'turn_summary'; summary: TurnSummary }
  | { type: 'error'; message: string }

export interface CreateAgentProjectInput {
  name: string
  repoPath?: string
}

export interface UpdateAgentProjectInput {
  name?: string
  repoPath?: string
}

/** One turn of a conversation handed over to a new session. */
export interface SeedMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface CreateAgentSessionInput {
  repoPath: string
  projectId?: string
  title?: string
  model?: string
  /** An earlier conversation (from the Playground) the session carries on from. */
  seed?: SeedMessage[]
}

export interface UpdateAgentSessionInput {
  title?: string
  model?: string
  projectId?: string
  allowCommands?: boolean
  planMode?: boolean
}

/** A project slash command from .claude/commands, .agent/workflows or .freellmapi/commands. */
export interface CustomCommand {
  name: string
  description: string
  body: string
  source: string
}

export interface RemoveWorktreeResult {
  branchDeleted: boolean
}

export interface FileDiff {
  diff: string
  binary: boolean
}

export interface CommitFile {
  path: string
  /** Null for a binary file. */
  additions: number | null
  deletions: number | null
}

export interface CommitDetails {
  files: CommitFile[]
  diff: string
}

const base = (id: string) => `/api/agent/sessions/${encodeURIComponent(id)}`

function post<T>(path: string, body?: unknown): Promise<T> {
  return apiFetch<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) })
}

export const getAgentStatus = () => apiFetch<AgentStatus>('/api/agent/status')

export const listAgentProjects = () => apiFetch<AgentProject[]>('/api/agent/projects')

export const createAgentProject = (input: CreateAgentProjectInput) =>
  post<AgentProject>('/api/agent/projects', input)

export const updateAgentProject = (id: string, patch: UpdateAgentProjectInput) =>
  apiFetch<AgentProject>(`/api/agent/projects/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) })

export const deleteAgentProject = (id: string) =>
  apiFetch<{ deleted: true }>(`/api/agent/projects/${encodeURIComponent(id)}`, { method: 'DELETE' })

export const listAgentSessions = () => apiFetch<AgentSession[]>('/api/agent/sessions')

export const createAgentSession = (input: CreateAgentSessionInput) =>
  post<AgentSession>('/api/agent/sessions', input)

export const attachAgentRepo = (id: string, repoPath?: string) =>
  post<AgentSession>(`${base(id)}/attach-repo`, repoPath ? { repoPath } : {})

export const getAgentSession = (id: string) => apiFetch<AgentSessionDetail>(base(id))

export const updateAgentSession = (id: string, patch: UpdateAgentSessionInput) =>
  apiFetch<AgentSession>(base(id), { method: 'PATCH', body: JSON.stringify(patch) })

/** Rewinds to just before the user's `ordinal`-th message (from 0) and returns its text to edit. */
export interface RewindResult {
  session: AgentSessionDetail
  prompt: string
  images?: string[]
  /** With `files`: what went back to the checkpoint and what was removed. */
  files?: { restored: string[]; removed: string[] }
}

export const rewindAgentSession = (id: string, ordinal: number, files = false) =>
  post<RewindResult>(`${base(id)}/rewind`, files ? { ordinal, files } : { ordinal })

export const listCustomCommands = (id: string) => apiFetch<{ commands: CustomCommand[] }>(`${base(id)}/commands`)

export const deleteAgentSession = (id: string, deleteBranch = false) =>
  apiFetch<RemoveWorktreeResult>(`${base(id)}${deleteBranch ? '?deleteBranch=1' : ''}`, { method: 'DELETE' })

export const sendAgentPrompt = (id: string, prompt: string, images: string[] = []) =>
  post<{ status: 'running' }>(`${base(id)}/prompt`, images.length ? { prompt, images } : { prompt })

export const answerApproval = (id: string, callId: string, approved: boolean, always?: AlwaysScope) =>
  post<{ ok: true }>(`${base(id)}/approval`, { callId, approved, ...(always ? { always } : {}) })

export const getGuardrails = (id: string) => apiFetch<GuardrailsView>(`${base(id)}/guardrails`)

export const saveGuardrails = (id: string, settings: GuardrailSettings) =>
  apiFetch<GuardrailsView>(`${base(id)}/guardrails`, { method: 'PUT', body: JSON.stringify(settings) })

export const answerQuestion = (id: string, questionId: string, answer: string) =>
  post<{ ok: true }>(`${base(id)}/answer`, { questionId, answer })

export const continueAgentTurn = (id: string) => post<{ status: 'running' }>(`${base(id)}/continue`)

export const getAgentContext = (id: string) =>
  apiFetch<{ tokens: number; budget: number; contextStart: number; digest: string; compactions: number; usage: AgentUsage }>(`${base(id)}/context`)

export const compactAgentSession = (id: string, focus?: string) =>
  post<{ compacted: boolean; contextStart: number; digest: string }>(`${base(id)}/compact`, focus ? { focus } : {})

export const clearAgentContext = (id: string) => post<AgentSession>(`${base(id)}/clear`)

export const listAgentMemories = (id: string) => apiFetch<AgentMemory[]>(`${base(id)}/memories`)

export const addAgentMemory = (id: string, key: string, text: string, global = false) =>
  post<AgentMemory>(`${base(id)}/memories`, { key, text, global })

export const deleteAgentMemory = (id: string, key: string) =>
  apiFetch<{ deleted: true }>(`${base(id)}/memories/${encodeURIComponent(key)}`, { method: 'DELETE' })

/** "Always allow" rules: this project's, and those for every repository. */
export interface CommandRules {
  rules: string[]
  globalRules?: string[]
}

export const listCommandRules = (id: string) => apiFetch<CommandRules>(`${base(id)}/rules`)

export const deleteCommandRule = (id: string, prefix: string, global = false) =>
  apiFetch<CommandRules>(`${base(id)}/rules?prefix=${encodeURIComponent(prefix)}${global ? '&global=1' : ''}`, { method: 'DELETE' })

export const searchSessionFiles = (id: string, q: string) =>
  apiFetch<{ files: string[] }>(`${base(id)}/files?q=${encodeURIComponent(q)}`)

export const listAgentJobs = (id: string) => apiFetch<{ jobs: AgentJob[] }>(`${base(id)}/jobs`)

export const stopAgentJob = (id: string, jobId: string) =>
  post<{ ok: true }>(`${base(id)}/jobs/${encodeURIComponent(jobId)}/stop`)

export const cancelAgentTurn = (id: string) => post<{ ok: true }>(`${base(id)}/cancel`)

export const getChanges = (id: string) => apiFetch<ChangeSet>(`${base(id)}/changes`)

export const getFileDiff = (id: string, path: string) =>
  apiFetch<FileDiff>(`${base(id)}/changes/diff?path=${encodeURIComponent(path)}`)

export const keepChange = (id: string, path: string) => post<ChangeSet>(`${base(id)}/changes/keep`, { path })

export const undoChange = (id: string, path: string) => post<ChangeSet>(`${base(id)}/changes/undo`, { path })

export const undoAllChanges = (id: string) => post<ChangeSet>(`${base(id)}/changes/undo-all`)

/** Refused with code 'secrets_found' when the kept changes look like they hold a credential. */
export const commitKept = (id: string, message: string, allowSecrets = false) =>
  post<{ sha: string; changes: ChangeSet }>(`${base(id)}/commit`, { message, ...(allowSecrets ? { allowSecrets } : {}) })

export const getCommitDetails = (id: string, sha: string) =>
  apiFetch<CommitDetails>(`${base(id)}/commits/${encodeURIComponent(sha)}`)

export const draftCommitMessage = (id: string) =>
  post<{ message: string }>(`${base(id)}/commit-draft`)

export const getAgentEnabled = () => apiFetch<{ enabled: boolean }>('/api/settings/enable-agent')

export const setAgentEnabled = (enabled: boolean) =>
  apiFetch<{ enabled: boolean }>('/api/settings/enable-agent', { method: 'PUT', body: JSON.stringify({ enabled }) })
