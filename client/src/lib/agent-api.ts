// Typed wrappers over the Agent Workbench API (server/src/routes/agent.ts).
// The DTO shapes are copied from the server; the client never imports server code.

import { apiFetch } from '@/lib/api'

export type AgentSessionStatus = 'idle' | 'running' | 'waiting_approval' | 'interrupted' | 'error'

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
  branch: string
  baseCommit: string
  allowCommands: boolean
  hasNodeModules: boolean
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
  name?: string
  tool_call_id?: string
  tool_calls?: AgentToolCall[]
  model?: string
  reasoning?: string
  timestamp?: number
}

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
  | { type: 'message'; role: string; content: string; model?: string; reasoning?: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; id: string; name: string; ok: boolean; output: string }
  | { type: 'approval_required'; callId: string; command: string; cwd: string }
  | { type: 'approval_resolved'; callId: string; approved: boolean }
  | { type: 'changes'; count: number }
  | { type: 'error'; message: string }

export interface CreateAgentProjectInput {
  name: string
  repoPath?: string
}

export interface UpdateAgentProjectInput {
  name?: string
  repoPath?: string
}

export interface CreateAgentSessionInput {
  repoPath?: string
  projectId?: string
  title?: string
  model?: string
}

export interface UpdateAgentSessionInput {
  title?: string
  model?: string
  projectId?: string
  allowCommands?: boolean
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

export const deleteAgentSession = (id: string, deleteBranch = false) =>
  apiFetch<RemoveWorktreeResult>(`${base(id)}${deleteBranch ? '?deleteBranch=1' : ''}`, { method: 'DELETE' })

export const sendAgentPrompt = (id: string, prompt: string) =>
  post<{ status: 'running' }>(`${base(id)}/prompt`, { prompt })

export const answerApproval = (id: string, callId: string, approved: boolean) =>
  post<{ ok: true }>(`${base(id)}/approval`, { callId, approved })

export const cancelAgentTurn = (id: string) => post<{ ok: true }>(`${base(id)}/cancel`)

export const getChanges = (id: string) => apiFetch<ChangeSet>(`${base(id)}/changes`)

export const getFileDiff = (id: string, path: string) =>
  apiFetch<FileDiff>(`${base(id)}/changes/diff?path=${encodeURIComponent(path)}`)

export const keepChange = (id: string, path: string) => post<ChangeSet>(`${base(id)}/changes/keep`, { path })

export const undoChange = (id: string, path: string) => post<ChangeSet>(`${base(id)}/changes/undo`, { path })

export const undoAllChanges = (id: string) => post<ChangeSet>(`${base(id)}/changes/undo-all`)

export const commitKept = (id: string, message: string) =>
  post<{ sha: string; changes: ChangeSet }>(`${base(id)}/commit`, { message })

export const getCommitDetails = (id: string, sha: string) =>
  apiFetch<CommitDetails>(`${base(id)}/commits/${encodeURIComponent(sha)}`)

export const draftCommitMessage = (id: string) =>
  post<{ message: string }>(`${base(id)}/commit-draft`)

export const getAgentEnabled = () => apiFetch<{ enabled: boolean }>('/api/settings/enable-agent')

export const setAgentEnabled = (enabled: boolean) =>
  apiFetch<{ enabled: boolean }>('/api/settings/enable-agent', { method: 'PUT', body: JSON.stringify({ enabled }) })
