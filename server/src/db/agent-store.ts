import { getDb } from './index.js';
import type { AgentMessage } from '../agent/types.js';

export type AgentSessionStatus = 'idle' | 'running' | 'waiting_approval' | 'interrupted' | 'error';

export interface AgentSessionRecord {
  id: string;
  title: string;
  status: AgentSessionStatus;
  model: string;
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
  allowCommands: boolean;
  messages: AgentMessage[];
  createdAt: number;
  updatedAt: number;
}

interface AgentSessionRow {
  id: string;
  title: string;
  status: string;
  model: string;
  repo_path: string;
  worktree_path: string;
  branch: string;
  base_commit: string;
  allow_commands: number;
  messages_json: string;
  created_at: number;
  updated_at: number;
}

function rowToRecord(row: AgentSessionRow): AgentSessionRecord {
  return {
    id: row.id,
    title: row.title,
    status: row.status as AgentSessionStatus,
    model: row.model,
    repoPath: row.repo_path,
    worktreePath: row.worktree_path,
    branch: row.branch,
    baseCommit: row.base_commit,
    allowCommands: row.allow_commands === 1,
    messages: JSON.parse(row.messages_json) as AgentMessage[],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createAgentSession(
  r: Omit<AgentSessionRecord, 'createdAt' | 'updatedAt' | 'messages' | 'status'>,
): AgentSessionRecord {
  const now = Date.now();
  getDb().prepare(`
    INSERT INTO agent_sessions
      (id, title, status, model, repo_path, worktree_path, branch, base_commit, allow_commands, messages_json, created_at, updated_at)
    VALUES (?, ?, 'idle', ?, ?, ?, ?, ?, ?, '[]', ?, ?)
  `).run(r.id, r.title, r.model, r.repoPath, r.worktreePath, r.branch, r.baseCommit, r.allowCommands ? 1 : 0, now, now);
  return getAgentSession(r.id)!;
}

export function getAgentSession(id: string): AgentSessionRecord | undefined {
  const row = getDb().prepare('SELECT * FROM agent_sessions WHERE id = ?').get(id) as AgentSessionRow | undefined;
  return row ? rowToRecord(row) : undefined;
}

export function listAgentSessions(): AgentSessionRecord[] {
  const rows = getDb().prepare('SELECT * FROM agent_sessions ORDER BY updated_at DESC').all() as AgentSessionRow[];
  return rows.map(rowToRecord);
}

export function updateAgentSession(
  id: string,
  patch: Partial<Pick<AgentSessionRecord, 'title' | 'status' | 'model' | 'allowCommands' | 'messages'>>,
): AgentSessionRecord {
  const prev = getAgentSession(id);
  if (!prev) throw new Error(`Agent session not found: ${id}`);
  const next = { ...prev, ...patch };
  getDb().prepare(`
    UPDATE agent_sessions
    SET title = ?, status = ?, model = ?, allow_commands = ?, messages_json = ?, updated_at = ?
    WHERE id = ?
  `).run(
    next.title,
    next.status,
    next.model,
    next.allowCommands ? 1 : 0,
    JSON.stringify(next.messages),
    Math.max(Date.now(), prev.updatedAt + 1),
    id,
  );
  return getAgentSession(id)!;
}

export function deleteAgentSession(id: string): boolean {
  return getDb().prepare('DELETE FROM agent_sessions WHERE id = ?').run(id).changes > 0;
}

/** A restart kills any in-flight run; flag those sessions so the UI can offer a resume. */
export function markInterruptedSessions(): number {
  return getDb().prepare(`
    UPDATE agent_sessions SET status = 'interrupted', updated_at = ?
    WHERE status IN ('running', 'waiting_approval')
  `).run(Date.now()).changes;
}
