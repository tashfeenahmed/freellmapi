import { getDb } from './index.js';
import type { AgentMessage, TodoItem } from '../agent/types.js';

export type AgentSessionStatus = 'idle' | 'running' | 'waiting_approval' | 'waiting_answer' | 'paused' | 'interrupted' | 'error';

export interface AgentSessionUsage {
  /** Prompt + completion tokens over the session's life. */
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  /** Model calls made. */
  calls: number;
  /** Estimated tokens in the model view at the last call, and the budget it had. */
  contextTokens: number;
  contextBudget: number;
  /** True once any count was estimated rather than reported. */
  estimated: boolean;
}

export const EMPTY_USAGE: AgentSessionUsage = {
  promptTokens: 0,
  completionTokens: 0,
  cachedTokens: 0,
  calls: 0,
  contextTokens: 0,
  contextBudget: 0,
  estimated: false,
};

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
  /** Index in `messages` of the first message the model still sees. */
  contextStart: number;
  /** Summary of `messages[0..contextStart)`. */
  digest: string;
  todos: TodoItem[];
  usage: AgentSessionUsage;
  compactions: number;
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
  context_start: number;
  digest: string;
  todos_json: string;
  usage_json: string;
  compactions: number;
  created_at: number;
  updated_at: number;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  try {
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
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
    contextStart: row.context_start ?? 0,
    digest: row.digest ?? '',
    todos: parseJson<TodoItem[]>(row.todos_json, []),
    usage: { ...EMPTY_USAGE, ...parseJson<Partial<AgentSessionUsage>>(row.usage_json, {}) },
    compactions: row.compactions ?? 0,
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
  patch: Partial<Pick<
    AgentSessionRecord,
    'title' | 'status' | 'model' | 'projectId' | 'allowCommands' | 'messages' | 'contextStart' | 'digest' | 'todos' | 'usage' | 'compactions'
  >>,
): AgentSessionRecord {
  const prev = getAgentSession(id);
  if (!prev) throw new Error(`Agent session not found: ${id}`);
  const next = { ...prev, ...patch };
  getDb().prepare(`
    UPDATE agent_sessions
    SET title = ?, status = ?, model = ?, project_id = ?, allow_commands = ?, messages_json = ?,
        context_start = ?, digest = ?, todos_json = ?, usage_json = ?, compactions = ?, updated_at = ?
    WHERE id = ?
  `).run(
    next.title,
    next.status,
    next.model,
    next.projectId,
    next.allowCommands ? 1 : 0,
    JSON.stringify(next.messages),
    next.contextStart,
    next.digest,
    JSON.stringify(next.todos),
    JSON.stringify(next.usage),
    next.compactions,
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
    WHERE status IN ('running', 'waiting_approval', 'waiting_answer')
  `).run(Date.now()).changes;
}

// ── Memories, command rules and command stats ────────────────────────────────

export type AgentMemorySource = 'agent' | 'learned' | 'user';

export interface AgentMemoryRecord {
  scope: string;
  key: string;
  text: string;
  source: AgentMemorySource;
  uses: number;
  createdAt: number;
  updatedAt: number;
}

interface AgentMemoryRow {
  scope: string;
  key: string;
  text: string;
  source: string;
  uses: number;
  created_at: number;
  updated_at: number;
}

/** Most memories kept per scope; the least recently updated go first. */
export const MAX_MEMORIES_PER_SCOPE = 50;

function memoryRow(r: AgentMemoryRow): AgentMemoryRecord {
  return {
    scope: r.scope,
    key: r.key,
    text: r.text,
    source: r.source as AgentMemorySource,
    uses: r.uses,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function listAgentMemories(scopes: string[]): AgentMemoryRecord[] {
  if (scopes.length === 0) return [];
  const rows = getDb()
    .prepare(`SELECT * FROM agent_memories WHERE scope IN (${scopes.map(() => '?').join(',')}) ORDER BY updated_at DESC`)
    .all(...scopes) as AgentMemoryRow[];
  return rows.map(memoryRow);
}

export function upsertAgentMemory(scope: string, key: string, text: string, source: AgentMemorySource): AgentMemoryRecord {
  const db = getDb();
  const now = Date.now();
  db.transaction(() => {
    db.prepare(`
      INSERT INTO agent_memories (scope, key, text, source, uses, created_at, updated_at)
      VALUES (?, ?, ?, ?, 0, ?, ?)
      ON CONFLICT(scope, key) DO UPDATE SET text = excluded.text, source = excluded.source, updated_at = excluded.updated_at
    `).run(scope, key, text, source, now, now);
    db.prepare(`
      DELETE FROM agent_memories WHERE scope = ? AND key NOT IN (
        SELECT key FROM agent_memories WHERE scope = ? ORDER BY updated_at DESC LIMIT ?
      )
    `).run(scope, scope, MAX_MEMORIES_PER_SCOPE);
  })();
  return memoryRow(db.prepare('SELECT * FROM agent_memories WHERE scope = ? AND key = ?').get(scope, key) as AgentMemoryRow);
}

export function deleteAgentMemory(scope: string, key: string): boolean {
  return getDb().prepare('DELETE FROM agent_memories WHERE scope = ? AND key = ?').run(scope, key).changes > 0;
}

export function touchAgentMemories(scopes: string[]): void {
  if (scopes.length === 0) return;
  getDb()
    .prepare(`UPDATE agent_memories SET uses = uses + 1 WHERE scope IN (${scopes.map(() => '?').join(',')})`)
    .run(...scopes);
}

export function listAgentCommandRules(scope: string): string[] {
  const rows = getDb()
    .prepare('SELECT prefix FROM agent_command_rules WHERE scope = ? ORDER BY prefix')
    .all(scope) as Array<{ prefix: string }>;
  return rows.map((r) => r.prefix);
}

export function addAgentCommandRule(scope: string, prefix: string): void {
  getDb()
    .prepare('INSERT OR IGNORE INTO agent_command_rules (scope, prefix, created_at) VALUES (?, ?, ?)')
    .run(scope, prefix, Date.now());
}

export function deleteAgentCommandRule(scope: string, prefix: string): boolean {
  return getDb().prepare('DELETE FROM agent_command_rules WHERE scope = ? AND prefix = ?').run(scope, prefix).changes > 0;
}

export interface AgentCommandStat {
  command: string;
  ok: number;
  fail: number;
  lastUsed: number;
}

export function recordAgentCommand(scope: string, command: string, ok: boolean): void {
  getDb().prepare(`
    INSERT INTO agent_command_stats (scope, command, ok, fail, last_used) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(scope, command) DO UPDATE SET ok = ok + excluded.ok, fail = fail + excluded.fail, last_used = excluded.last_used
  `).run(scope, command, ok ? 1 : 0, ok ? 0 : 1, Date.now());
}

/** Commands that succeeded in this scope, most used first. */
export function topAgentCommands(scope: string, limit = 10): AgentCommandStat[] {
  const rows = getDb().prepare(`
    SELECT command, ok, fail, last_used FROM agent_command_stats
    WHERE scope = ? AND ok > 0 AND ok >= fail
    ORDER BY ok DESC, last_used DESC LIMIT ?
  `).all(scope, limit) as Array<{ command: string; ok: number; fail: number; last_used: number }>;
  return rows.map((r) => ({ command: r.command, ok: r.ok, fail: r.fail, lastUsed: r.last_used }));
}
