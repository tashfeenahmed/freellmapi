import { getDb } from './index.js';
import type { AgentMessage } from '../agent/types.js';

export type AgentSessionStatus = 'idle' | 'running' | 'waiting_approval' | 'interrupted' | 'error';

export interface AgentProjectRecord {
  id: string;
  name: string;
  repoPath: string;
  createdAt: number;
  updatedAt: number;
}

export interface AgentSessionRecord {
  id: string;
  title: string;
  status: AgentSessionStatus;
  model: string;
  projectId: string;
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
  allowCommands: boolean;
  messages: AgentMessage[];
  createdAt: number;
  updatedAt: number;
}

interface AgentProjectRow {
  id: string;
  name: string;
  repo_path: string;
  created_at: number;
  updated_at: number;
}

interface AgentSessionRow {
  id: string;
  title: string;
  status: string;
  model: string;
  project_id: string;
  repo_path: string;
  worktree_path: string;
  branch: string;
  base_commit: string;
  allow_commands: number;
  messages_json: string;
  created_at: number;
  updated_at: number;
}

function projectRowToRecord(row: AgentProjectRow): AgentProjectRecord {
  return {
    id: row.id,
    name: row.name,
    repoPath: row.repo_path,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToRecord(row: AgentSessionRow): AgentSessionRecord {
  return {
    id: row.id,
    title: row.title,
    status: row.status as AgentSessionStatus,
    model: row.model,
    projectId: row.project_id ?? '',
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

export function createAgentProject(r: { id: string; name: string; repoPath?: string }): AgentProjectRecord {
  const now = Date.now();
  getDb().prepare(`
    INSERT INTO agent_projects (id, name, repo_path, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(r.id, r.name, r.repoPath ?? '', now, now);
  return getAgentProject(r.id)!;
}

export function getAgentProject(id: string): AgentProjectRecord | undefined {
  const row = getDb().prepare('SELECT * FROM agent_projects WHERE id = ?').get(id) as AgentProjectRow | undefined;
  return row ? projectRowToRecord(row) : undefined;
}

export function listAgentProjects(): AgentProjectRecord[] {
  const rows = getDb().prepare('SELECT * FROM agent_projects ORDER BY updated_at DESC').all() as AgentProjectRow[];
  return rows.map(projectRowToRecord);
}

export function updateAgentProject(
  id: string,
  patch: Partial<Pick<AgentProjectRecord, 'name' | 'repoPath'>>,
): AgentProjectRecord {
  const prev = getAgentProject(id);
  if (!prev) throw new Error(`Agent project not found: ${id}`);
  const next = { ...prev, ...patch };
  getDb().prepare(`
    UPDATE agent_projects
    SET name = ?, repo_path = ?, updated_at = ?
    WHERE id = ?
  `).run(next.name, next.repoPath, Math.max(Date.now(), prev.updatedAt + 1), id);
  return getAgentProject(id)!;
}

export function deleteAgentProject(id: string): boolean {
  const db = getDb();
  const remove = db.transaction((projectId: string) => {
    db.prepare(`UPDATE agent_sessions SET project_id = '' WHERE project_id = ?`).run(projectId);
    return db.prepare('DELETE FROM agent_projects WHERE id = ?').run(projectId).changes > 0;
  });
  return remove(id);
}

export function createAgentSession(
  r: {
    id: string;
    title: string;
    model: string;
    projectId?: string;
    repoPath?: string;
    worktreePath?: string;
    branch?: string;
    baseCommit?: string;
    allowCommands?: boolean;
  },
): AgentSessionRecord {
  const now = Date.now();
  getDb().prepare(`
    INSERT INTO agent_sessions
      (id, title, status, model, project_id, repo_path, worktree_path, branch, base_commit, allow_commands, messages_json, created_at, updated_at)
    VALUES (?, ?, 'idle', ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)
  `).run(
    r.id,
    r.title,
    r.model,
    r.projectId ?? '',
    r.repoPath ?? '',
    r.worktreePath ?? '',
    r.branch ?? '',
    r.baseCommit ?? '',
    r.allowCommands ? 1 : 0,
    now,
    now,
  );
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
  patch: Partial<Pick<AgentSessionRecord, 'title' | 'status' | 'model' | 'projectId' | 'allowCommands' | 'messages'>>,
): AgentSessionRecord {
  const prev = getAgentSession(id);
  if (!prev) throw new Error(`Agent session not found: ${id}`);
  const next = { ...prev, ...patch };
  getDb().prepare(`
    UPDATE agent_sessions
    SET title = ?, status = ?, model = ?, project_id = ?, allow_commands = ?, messages_json = ?, updated_at = ?
    WHERE id = ?
  `).run(
    next.title,
    next.status,
    next.model,
    next.projectId,
    next.allowCommands ? 1 : 0,
    JSON.stringify(next.messages),
    Math.max(Date.now(), prev.updatedAt + 1),
    id,
  );
  return getAgentSession(id)!;
}

export function attachAgentSessionRepo(
  id: string,
  repo: Pick<AgentSessionRecord, 'repoPath' | 'worktreePath' | 'branch' | 'baseCommit'>,
): AgentSessionRecord {
  const prev = getAgentSession(id);
  if (!prev) throw new Error(`Agent session not found: ${id}`);
  getDb().prepare(`
    UPDATE agent_sessions
    SET repo_path = ?, worktree_path = ?, branch = ?, base_commit = ?, updated_at = ?
    WHERE id = ?
  `).run(
    repo.repoPath,
    repo.worktreePath,
    repo.branch,
    repo.baseCommit,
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
