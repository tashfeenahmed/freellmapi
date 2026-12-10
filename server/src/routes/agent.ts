// Agent Workbench API: sessions that each edit a git worktree of a local repo,
// their turns and event streams, and the review of what they changed.
//
// Mounted behind requireAuth. Apart from GET /status, every route also needs
// the request to come from this machine and the Settings switch to be on.

import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  attachAgentSessionRepo,
  createAgentProject,
  deleteAgentCommandRule,
  deleteAgentMemory,
  listAgentCommandRules,
  listAgentMemories,
  upsertAgentMemory,
  createAgentSession,
  deleteAgentProject,
  deleteAgentSession,
  getAgentProject,
  getAgentSession,
  getSetting,
  listAgentProjects,
  listAgentSessions,
  updateAgentProject,
  updateAgentSession,
  type AgentProjectRecord,
  type AgentSessionRecord,
} from '../db/index.js';
import { isLoopbackRequest } from '../lib/loopback.js';
import { WorkspaceEscapeError, listJobs, stopJob, type AgentMessage } from '../agent/index.js';
import { git } from '../services/agent-git.js';
import { createWorktree, gitAvailable, removeWorktree, repoTopLevel } from '../services/agent-worktree.js';
import {
  CommitNotFoundError,
  NothingKeptError,
  commitDetails,
  commitKept,
  fileDiff,
  keepFile,
  listChanges,
  undoAll,
  undoFile,
} from '../services/agent-changes.js';
import {
  CONTINUE_PROMPT,
  cancelTurn,
  clearSessionContext,
  compactSession,
  disposeSession,
  draftCommitMessage,
  isBusy,
  resolveApproval,
  resolveQuestion,
  scopeOf,
  sessionContext,
  startTurn,
  subscribe,
} from '../services/agent-runtime.js';

export const AGENT_ENABLED_SETTING = 'agent_enabled';

export function isAgentEnabled(): boolean {
  return getSetting(AGENT_ENABLED_SETTING) === '1';
}

const KEEPALIVE_MS = 15_000;
const DEFAULT_MODEL = 'auto';
const DEFAULT_TITLE = 'New session';

/**
 * A handed-over conversation as session messages: empty turns dropped, and a
 * user turn that would read as the text dialect's tool results escaped.
 */
export function seedMessages(seed: Array<{ role: 'user' | 'assistant'; content: string }>): AgentMessage[] {
  return seed
    .filter((m) => m.content.trim())
    .map((m) => ({
      role: m.role,
      content: m.role === 'user' && m.content.startsWith('[tool_result') ? ` ${m.content}` : m.content,
    }));
}

export const agentRouter = Router();

function fail(res: Response, status: number, type: string, message: string): void {
  res.status(status).json({ error: { message, type } });
}

function invalid(res: Response, error: z.ZodError): void {
  const detail = error.issues
    .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
    .slice(0, 5)
    .join(', ');
  fail(res, 400, 'invalid_request_error', `Invalid request: ${detail}`);
}

function projectToDTO(p: AgentProjectRecord) {
  return {
    id: p.id,
    name: p.name,
    repoPath: p.repoPath,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

function toDTO(s: AgentSessionRecord) {
  const hasWorktree = Boolean(s.worktreePath);
  return {
    id: s.id,
    projectId: s.projectId,
    title: s.title,
    status: s.status,
    model: s.model,
    repoPath: s.repoPath,
    worktreePath: s.worktreePath,
    branch: s.branch,
    baseCommit: s.baseCommit,
    allowCommands: s.allowCommands,
    hasNodeModules: hasWorktree && existsSync(join(s.worktreePath, 'node_modules')),
    worktreeMissing: worktreeMissing(s),
    todos: s.todos,
    usage: s.usage,
    contextStart: s.contextStart,
    digest: s.digest,
    compactions: s.compactions,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

/** Ensures a session has a worktree attached before serving git/diff actions. */
/** True when the session had a worktree whose folder has since been deleted from disk. */
export function worktreeMissing(session: AgentSessionRecord): boolean {
  return Boolean(session.worktreePath) && !existsSync(session.worktreePath);
}

const WORKTREE_MISSING_MESSAGE =
  "This session's worktree folder no longer exists. Delete the session and start a new one.";

function requireWorktree(session: AgentSessionRecord, res: Response): boolean {
  if (!session.worktreePath) {
    fail(res, 409, 'no_worktree', 'This session is not attached to a repository.');
    return false;
  }
  if (worktreeMissing(session)) {
    fail(res, 409, 'worktree_missing', WORKTREE_MISSING_MESSAGE);
    return false;
  }
  return true;
}

/** Refuses to start a turn in a worktree that is gone, or sends the HTTP error. */
function turnAllowed(session: AgentSessionRecord, res: Response): boolean {
  if (!worktreeMissing(session)) return true;
  fail(res, 409, 'worktree_missing', WORKTREE_MISSING_MESSAGE);
  return false;
}

/** Validates a local git repository and cuts a session worktree, or sends the HTTP error. */
async function prepareWorktree(
  repoPath: string,
  title: string,
  res: Response,
): Promise<{ repoPath: string; worktreePath: string; branch: string; baseCommit: string } | null> {
  if (!(await gitAvailable())) {
    fail(res, 503, 'git_missing', 'git was not found on this computer. Install git and try again.');
    return null;
  }
  const repoTop = await repoTopLevel(repoPath);
  if (!repoTop) {
    fail(res, 400, 'not_a_git_repo', 'That folder is not inside a git repository.');
    return null;
  }
  const wt = await createWorktree({ repoPath: repoTop, title });
  return { repoPath: repoTop, worktreePath: wt.worktreePath, branch: wt.branch, baseCommit: wt.baseCommit };
}

/** The session named by `:id`, or a 404 already sent. */
function sessionOr404(req: Request, res: Response): AgentSessionRecord | undefined {
  const session = getAgentSession(String(req.params.id));
  if (!session) fail(res, 404, 'not_found_error', 'Agent session not found.');
  return session;
}

/** Maps the change-review errors a caller can cause to 4xx answers. */
async function reviewing(res: Response, work: () => Promise<unknown>): Promise<void> {
  try {
    res.json(await work());
  } catch (err) {
    if (err instanceof WorkspaceEscapeError) return fail(res, 400, 'invalid_request_error', err.message);
    if (err instanceof NothingKeptError) return fail(res, 409, 'nothing_kept', err.message);
    if (err instanceof CommitNotFoundError) return fail(res, 404, 'not_found_error', err.message);
    throw err;
  }
}

// ── Status: answers before the locality and enable guards ────────────────────

agentRouter.get('/status', async (req: Request, res: Response) => {
  res.json({ enabled: isAgentEnabled(), local: isLoopbackRequest(req), gitAvailable: await gitAvailable() });
});

agentRouter.use((req: Request, res: Response, next: NextFunction) => {
  if (!isLoopbackRequest(req)) {
    return fail(res, 403, 'agent_local_only', 'The agent only answers requests made on this computer.');
  }
  if (!isAgentEnabled()) {
    return fail(res, 403, 'agent_disabled', 'The agent is turned off. Enable it in Settings.');
  }
  next();
});

/** Validates a non-empty repoPath resolves to a git repository root, or answers with 400/503. */
async function resolveRepoOrFail(repoPath: string, res: Response): Promise<string | null> {
  if (!repoPath) return '';
  if (!(await gitAvailable())) {
    fail(res, 503, 'git_missing', 'git was not found on this computer. Install git and try again.');
    return null;
  }
  const repoTop = await repoTopLevel(repoPath);
  if (!repoTop) {
    fail(res, 400, 'not_a_git_repo', 'That folder is not inside a git repository.');
    return null;
  }
  return repoTop;
}

/** Validates an optional projectId (empty string unassigns). Answers 404 when missing. */
function projectIdOrFail(projectId: string | undefined, res: Response): string | undefined {
  if (projectId === undefined || projectId === '') return projectId;
  if (!getAgentProject(projectId)) {
    fail(res, 404, 'not_found_error', 'Agent project not found.');
    return undefined;
  }
  return projectId;
}

/** The project named by `:id`, or a 404 already sent. */
function projectOr404(req: Request, res: Response): AgentProjectRecord | undefined {
  const project = getAgentProject(String(req.params.id));
  if (!project) fail(res, 404, 'not_found_error', 'Agent project not found.');
  return project;
}

// ── Projects ──────────────────────────────────────────────────────────────────

const projectCreateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  repoPath: z.string().trim().max(4096).optional(),
});

const projectPatchSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  repoPath: z.string().trim().max(4096).optional(),
});

agentRouter.get('/projects', (_req: Request, res: Response) => {
  res.json(listAgentProjects().map(projectToDTO));
});

agentRouter.post('/projects', async (req: Request, res: Response) => {
  const parsed = projectCreateSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);

  const repoPath = await resolveRepoOrFail(parsed.data.repoPath ?? '', res);
  if (repoPath === null) return;

  const project = createAgentProject({
    id: randomUUID(),
    name: parsed.data.name,
    repoPath,
  });
  res.json(projectToDTO(project));
});

agentRouter.patch('/projects/:id', async (req: Request, res: Response) => {
  const project = projectOr404(req, res);
  if (!project) return;
  const parsed = projectPatchSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);

  const patch: { name?: string; repoPath?: string } = {};
  if (parsed.data.name !== undefined) patch.name = parsed.data.name;
  if (parsed.data.repoPath !== undefined) {
    const repoPath = await resolveRepoOrFail(parsed.data.repoPath, res);
    if (repoPath === null) return;
    patch.repoPath = repoPath;
  }
  res.json(projectToDTO(updateAgentProject(project.id, patch)));
});

agentRouter.delete('/projects/:id', (req: Request, res: Response) => {
  const project = projectOr404(req, res);
  if (!project) return;
  deleteAgentProject(project.id);
  res.json({ deleted: true });
});

// ── Sessions ──────────────────────────────────────────────────────────────────

/** Most messages a conversation handed over from the Playground may carry. */
export const MAX_SEED_MESSAGES = 400;
const SEED_MESSAGE_CHARS = 100_000;

const createSchema = z.object({
  // Every new session works in a repository; chat without one is the Playground's job.
  repoPath: z.string().trim().min(1, 'Choose a git repository for this session.').max(4096),
  /** An earlier conversation (from the Playground) the session carries on from. */
  seed: z.array(z.object({
    role: z.enum(['user', 'assistant']),
    content: z.string().max(SEED_MESSAGE_CHARS),
  })).max(MAX_SEED_MESSAGES).optional(),
  projectId: z.string().trim().max(128).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  model: z.string().trim().min(1).max(256).optional(),
});

const attachRepoSchema = z.object({
  repoPath: z.string().trim().max(4096).optional(),
});

const patchSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  model: z.string().trim().min(1).max(256).optional(),
  projectId: z.string().trim().max(128).optional(),
  allowCommands: z.boolean().optional(),
});

agentRouter.get('/sessions', (_req: Request, res: Response) => {
  res.json(listAgentSessions().map(toDTO));
});

agentRouter.post('/sessions', async (req: Request, res: Response) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);

  const projectId = projectIdOrFail(parsed.data.projectId ?? '', res);
  if (projectId === undefined) return;

  const title = parsed.data.title ?? DEFAULT_TITLE;
  const repo = await prepareWorktree(parsed.data.repoPath, title, res);
  if (!repo) return;

  let session = createAgentSession({
    id: randomUUID(),
    projectId,
    title,
    model: parsed.data.model ?? DEFAULT_MODEL,
    ...repo,
    allowCommands: false,
  });
  const seed = seedMessages(parsed.data.seed ?? []);
  if (seed.length) session = updateAgentSession(session.id, { messages: seed });
  res.json(toDTO(session));
});

agentRouter.post('/sessions/:id/attach-repo', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  const parsed = attachRepoSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  if (session.worktreePath) {
    return fail(res, 409, 'already_attached', 'This session is already attached to a repository.');
  }
  if (isBusy(session)) {
    return fail(res, 409, 'session_busy', 'Wait for the current turn to finish before attaching a repository.');
  }
  const targetRepo = parsed.data.repoPath || (session.projectId ? getAgentProject(session.projectId)?.repoPath ?? '' : '');
  if (!targetRepo) {
    return fail(res, 400, 'invalid_request_error', 'repoPath: Required');
  }
  const wt = await prepareWorktree(targetRepo, session.title || DEFAULT_TITLE, res);
  if (!wt) return;
  const updated = attachAgentSessionRepo(session.id, wt);
  res.json(toDTO(updated));
});

agentRouter.get('/sessions/:id', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (session) res.json({ ...toDTO(session), messages: session.messages });
});

agentRouter.patch('/sessions/:id', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  const parsed = patchSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  if (parsed.data.projectId !== undefined && projectIdOrFail(parsed.data.projectId, res) === undefined) return;
  res.json(toDTO(updateAgentSession(session.id, parsed.data)));
});

agentRouter.delete('/sessions/:id', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  // Never remove a worktree a command may still be running in.
  if (!(await disposeSession(session.id))) {
    return fail(res, 409, 'session_busy', 'The agent turn is still stopping. Try again in a moment.');
  }
  const result = session.worktreePath
    ? await removeWorktree({
      repoPath: session.repoPath,
      worktreePath: session.worktreePath,
      branch: session.branch,
      baseCommit: session.baseCommit,
      deleteBranch: req.query.deleteBranch === '1',
    })
    : { branchDeleted: false };
  deleteAgentSession(session.id);
  res.json(result);
});

// ── Turns ─────────────────────────────────────────────────────────────────────

const promptSchema = z.object({ prompt: z.string().trim().min(1).max(100_000) });
const approvalSchema = z.object({ callId: z.string().min(1).max(512), approved: z.boolean(), always: z.boolean().optional() });
const answerSchema = z.object({ questionId: z.string().min(1).max(128), answer: z.string().trim().min(1).max(10_000) });
const compactSchema = z.object({ focus: z.string().trim().max(2_000).optional() });
const memorySchema = z.object({
  key: z.string().trim().min(1).max(60).regex(/^[a-z0-9._-]+$/, 'lowercase letters, digits, . _ -'),
  text: z.string().trim().min(1).max(500),
  global: z.boolean().optional(),
});

agentRouter.post('/sessions/:id/prompt', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  const parsed = promptSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  if (!turnAllowed(session, res)) return;
  if (!startTurn(session, parsed.data.prompt)) {
    return fail(res, 409, 'session_busy', 'The agent is still working on this session.');
  }
  res.status(202).json({ status: 'running' });
});

agentRouter.post('/sessions/:id/approval', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  const parsed = approvalSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  if (!resolveApproval(session.id, parsed.data.callId, parsed.data.approved, parsed.data.always ?? false)) {
    return fail(res, 404, 'not_found_error', 'No command with that id is waiting for approval.');
  }
  res.json({ ok: true });
});

agentRouter.post('/sessions/:id/answer', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  const parsed = answerSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  if (!resolveQuestion(session.id, parsed.data.questionId, parsed.data.answer)) {
    return fail(res, 404, 'not_found_error', 'No question with that id is waiting for an answer.');
  }
  res.json({ ok: true });
});

agentRouter.post('/sessions/:id/continue', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session || !turnAllowed(session, res)) return;
  if (!startTurn(session, CONTINUE_PROMPT)) {
    return fail(res, 409, 'session_busy', 'The agent is still working on this session.');
  }
  res.status(202).json({ status: 'running' });
});

// ── Context ───────────────────────────────────────────────────────────────────

agentRouter.get('/sessions/:id/context', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  const ctx = await sessionContext(session);
  res.json({ ...ctx, contextStart: session.contextStart, digest: session.digest, compactions: session.compactions, usage: session.usage });
});

agentRouter.post('/sessions/:id/compact', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  const parsed = compactSchema.safeParse(req.body ?? {});
  if (!parsed.success) return invalid(res, parsed.error);
  if (isBusy(session)) return fail(res, 409, 'session_busy', 'Wait for the current turn to finish before compacting.');
  res.json(await compactSession(session, parsed.data.focus));
});

agentRouter.post('/sessions/:id/clear', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  if (isBusy(session)) return fail(res, 409, 'session_busy', 'Wait for the current turn to finish before clearing.');
  res.json(toDTO(clearSessionContext(session)));
});

// ── Memory and command rules (per project, see scopeOf) ──────────────────────

function memoryScopes(session: AgentSessionRecord): string[] {
  const scope = scopeOf(session);
  return scope === 'global' ? ['global'] : [scope, 'global'];
}

agentRouter.get('/sessions/:id/memories', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  res.json(listAgentMemories(memoryScopes(session)).map((m) => ({ ...m, global: m.scope === 'global' })));
});

agentRouter.post('/sessions/:id/memories', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  const parsed = memorySchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  const scope = parsed.data.global ? 'global' : scopeOf(session);
  res.json(upsertAgentMemory(scope, parsed.data.key, parsed.data.text, 'user'));
});

agentRouter.delete('/sessions/:id/memories/:key', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  const key = String(req.params.key);
  const deleted = memoryScopes(session).some((scope) => deleteAgentMemory(scope, key));
  if (!deleted) return fail(res, 404, 'not_found_error', 'No memory with that key.');
  res.json({ deleted: true });
});

agentRouter.get('/sessions/:id/rules', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  res.json({ rules: listAgentCommandRules(scopeOf(session)) });
});

agentRouter.delete('/sessions/:id/rules', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  const prefix = typeof req.query.prefix === 'string' ? req.query.prefix : '';
  if (!deleteAgentCommandRule(scopeOf(session), prefix)) return fail(res, 404, 'not_found_error', 'No such rule.');
  res.json({ rules: listAgentCommandRules(scopeOf(session)) });
});

// ── Files (for @ mentions) and background commands ───────────────────────────

const fileListCache = new Map<string, { files: string[]; at: number }>();

agentRouter.get('/sessions/:id/files', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  if (!session.worktreePath || worktreeMissing(session)) return res.json({ files: [] });
  const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
  let cached = fileListCache.get(session.id);
  if (!cached || Date.now() - cached.at > 10_000) {
    const out = (await git(session.worktreePath, ['ls-files', '--cached', '--others', '--exclude-standard'])).stdout;
    cached = { files: out.split('\n').filter(Boolean), at: Date.now() };
    fileListCache.set(session.id, cached);
  }
  res.json({ files: rankFiles(cached.files, q).slice(0, 20) });
});

/** Fuzzy file ranking: basename prefix, then basename substring, then path subsequence. */
export function rankFiles(files: string[], q: string): string[] {
  if (!q) return files.slice(0, 20);
  const scored: Array<[number, string]> = [];
  for (const file of files) {
    const lower = file.toLowerCase();
    const base = lower.slice(lower.lastIndexOf('/') + 1);
    const stem = base.includes('.') ? base.slice(0, base.lastIndexOf('.')) : base;
    let score = -1;
    if (base === q || stem === q) score = 0;
    else if (base.startsWith(q)) score = 1;
    else if (base.includes(q)) score = 2;
    else if (lower.includes(q)) score = 3;
    else {
      let i = 0;
      for (const ch of lower) if (ch === q[i]) i++;
      if (i === q.length) score = 4;
    }
    if (score >= 0) scored.push([score * 10_000 + file.length, file]);
  }
  return scored.sort((a, b) => a[0] - b[0]).map(([, f]) => f);
}

agentRouter.get('/sessions/:id/jobs', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  res.json({ jobs: listJobs(session.id) });
});

agentRouter.post('/sessions/:id/jobs/:jobId/stop', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  if (!stopJob(session.id, String(req.params.jobId))) return fail(res, 404, 'not_found_error', 'No such background command.');
  res.json({ ok: true });
});

agentRouter.post('/sessions/:id/cancel', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  await cancelTurn(session.id);
  res.json({ ok: true });
});

agentRouter.get('/sessions/:id/events', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  res.write(`data: ${JSON.stringify({ type: 'status', status: session.status })}\n\n`);
  const unsubscribe = subscribe(session.id, res);
  const keepalive = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS);
  res.on('close', () => {
    clearInterval(keepalive);
    unsubscribe();
  });
});

// ── Changes ───────────────────────────────────────────────────────────────────

const pathSchema = z.object({ path: z.string().min(1).max(4096) });
const commitSchema = z.object({ message: z.string().trim().min(1).max(10_000) });
const shaSchema = z.object({ sha: z.string().regex(/^[0-9a-f]{7,40}$/, 'expected a commit id') });

agentRouter.get('/sessions/:id/changes', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  if (!session.worktreePath || worktreeMissing(session)) return res.json({ uncommitted: [], commits: [] });
  await reviewing(res, () => listChanges(session.worktreePath, session.baseCommit));
});

agentRouter.get('/sessions/:id/changes/diff', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session || !requireWorktree(session, res)) return;
  const parsed = pathSchema.safeParse({ path: req.query.path });
  if (!parsed.success) return invalid(res, parsed.error);
  await reviewing(res, () => fileDiff(session.worktreePath, parsed.data.path));
});

for (const [action, apply] of [['keep', keepFile], ['undo', undoFile]] as const) {
  agentRouter.post(`/sessions/:id/changes/${action}`, async (req: Request, res: Response) => {
    const session = sessionOr404(req, res);
    if (!session || !requireWorktree(session, res)) return;
    const parsed = pathSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    await reviewing(res, async () => {
      await apply(session.worktreePath, parsed.data.path);
      return listChanges(session.worktreePath, session.baseCommit);
    });
  });
}

agentRouter.post('/sessions/:id/changes/undo-all', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session || !requireWorktree(session, res)) return;
  await reviewing(res, async () => {
    await undoAll(session.worktreePath);
    return listChanges(session.worktreePath, session.baseCommit);
  });
});

agentRouter.post('/sessions/:id/commit', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session || !requireWorktree(session, res)) return;
  const parsed = commitSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  await reviewing(res, async () => {
    const { sha } = await commitKept(session.worktreePath, parsed.data.message);
    return { sha, changes: await listChanges(session.worktreePath, session.baseCommit) };
  });
});

agentRouter.get('/sessions/:id/commits/:sha', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session || !requireWorktree(session, res)) return;
  const parsed = shaSchema.safeParse({ sha: req.params.sha });
  if (!parsed.success) return invalid(res, parsed.error);
  await reviewing(res, () => commitDetails(session.worktreePath, session.baseCommit, parsed.data.sha));
});

agentRouter.post('/sessions/:id/commit-draft', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session || !requireWorktree(session, res)) return;
  res.json({ message: await draftCommitMessage(session) });
});
