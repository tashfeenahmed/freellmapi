// Agent Workbench API: sessions that each edit a git worktree of a local repo,
// their turns and event streams, and the review of what they changed.
//
// Mounted behind requireAuth. Apart from GET /status, every route also needs
// the request to come from this machine and the Settings switch to be on.

import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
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
  topAgentCommands,
  updateAgentProject,
  updateAgentSession,
  type AgentProjectRecord,
  type AgentSessionRecord,
} from '../db/index.js';
import { isLoopbackRequest } from '../lib/loopback.js';
import {
  BUILT_IN_BLOCKS,
  BUILT_IN_PROTECTED_PATHS,
  CHECK_PREFIX,
  WorkspaceEscapeError,
  listCustomCommands,
  listJobs,
  parseGuardrails,
  pickVerifyCommand,
  scanDiffForSecrets,
  stopJob,
  type AgentMessage,
} from '../agent/index.js';
import { git } from '../services/agent-git.js';
import { deleteCheckpoints, restoreCheckpoint, type RestoreResult } from '../services/agent-checkpoints.js';
import { createWorktree, gitAvailable, removeWorktree, repoTopLevel } from '../services/agent-worktree.js';
import { FolderRefusedError, folderRefusal, prepareFolder, removeFolderSnapshot } from '../services/agent-folder.js';
import {
  CommitNotFoundError,
  NothingKeptError,
  commitDetails,
  commitKept,
  fileDiff,
  acceptFile,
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
  GLOBAL_SCOPE,
  getGuardrails,
  isBusy,
  isPlanMode,
  ATTACHED_MARKER,
  setPlanMode,
  saveGuardrails,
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

/** A Node project whose package.json declares dependencies that are not installed. */
export function dependenciesMissing(worktreePath: string): boolean {
  if (existsSync(join(worktreePath, 'node_modules'))) return false;
  try {
    const pkg = JSON.parse(readFileSync(join(worktreePath, 'package.json'), 'utf8')) as Record<string, unknown>;
    return ['dependencies', 'devDependencies', 'optionalDependencies'].some((k) => {
      const deps = pkg[k];
      return Boolean(deps) && typeof deps === 'object' && Object.keys(deps as object).length > 0;
    });
  } catch {
    return false; // no package.json, or one that is not JSON
  }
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
    /** Where the agent works: its own git worktree, directly in a plain folder, or nowhere (an older chat). */
    kind: isFolderSession(s) ? 'folder' : s.worktreePath ? 'worktree' : 'chat',
    /** Plan mode: the agent investigates and proposes, and may not change anything. */
    planMode: isPlanMode(s.id),
    branch: s.branch,
    baseCommit: s.baseCommit,
    allowCommands: s.allowCommands,
    hasNodeModules: hasWorktree && existsSync(join(s.worktreePath, 'node_modules')),
    depsMissing: hasWorktree && dependenciesMissing(s.worktreePath),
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

/** A session working directly in a plain folder (tracked by a snapshot, no branch). */
export function isFolderSession(s: Pick<AgentSessionRecord, 'worktreePath' | 'repoPath' | 'branch'>): boolean {
  return Boolean(s.worktreePath) && !s.branch && s.worktreePath === s.repoPath;
}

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

/** True when `target` is an existing directory. */
function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Prepares where a session works, or sends the HTTP error: a new worktree for
 * a git repository, or the folder itself (tracked by a snapshot) for a plain folder.
 */
async function prepareWorkspace(
  target: string,
  title: string,
  res: Response,
): Promise<{ repoPath: string; worktreePath: string; branch: string; baseCommit: string } | null> {
  if (!(await gitAvailable())) {
    fail(res, 503, 'git_missing', 'git was not found on this computer. Install git and try again.');
    return null;
  }
  const repoTop = await repoTopLevel(target);
  if (repoTop) {
    const wt = await createWorktree({ repoPath: repoTop, title });
    return { repoPath: repoTop, worktreePath: wt.worktreePath, branch: wt.branch, baseCommit: wt.baseCommit };
  }
  if (!isDirectory(target)) {
    fail(res, 400, 'folder_not_found', 'That folder does not exist.');
    return null;
  }
  try {
    const { folder, baseCommit } = await prepareFolder(target);
    return { repoPath: folder, worktreePath: folder, branch: '', baseCommit };
  } catch (err) {
    if (err instanceof FolderRefusedError) {
      fail(res, 400, 'folder_refused', err.message);
      return null;
    }
    throw err;
  }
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

/**
 * Validates a project's non-empty repoPath: a git repository resolves to its
 * root, a plain folder to itself. Answers with 400/503 otherwise.
 */
async function resolveRepoOrFail(repoPath: string, res: Response): Promise<string | null> {
  if (!repoPath) return '';
  if (!(await gitAvailable())) {
    fail(res, 503, 'git_missing', 'git was not found on this computer. Install git and try again.');
    return null;
  }
  const repoTop = await repoTopLevel(repoPath);
  if (repoTop) return repoTop;
  if (!isDirectory(repoPath)) {
    fail(res, 400, 'folder_not_found', 'That folder does not exist.');
    return null;
  }
  const refusal = folderRefusal(repoPath);
  if (refusal) {
    fail(res, 400, 'folder_refused', refusal);
    return null;
  }
  return resolve(repoPath);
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
  repoPath: z.string().trim().min(1, 'Choose a folder or git repository for this session.').max(4096),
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
  planMode: z.boolean().optional(),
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
  const repo = await prepareWorkspace(parsed.data.repoPath, title, res);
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
  const wt = await prepareWorkspace(targetRepo, session.title || DEFAULT_TITLE, res);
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
  const { planMode, ...fields } = parsed.data;
  // Read by the guardrail on every call, so it applies from the next tool call on.
  if (planMode !== undefined) setPlanMode(session.id, planMode);
  res.json(toDTO(updateAgentSession(session.id, fields)));
});

agentRouter.delete('/sessions/:id', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  // Never remove a worktree a command may still be running in.
  if (!(await disposeSession(session.id))) {
    return fail(res, 409, 'session_busy', 'The agent turn is still stopping. Try again in a moment.');
  }
  // Worktrees share refs with their repository, so the checkpoints go from there.
  if (session.worktreePath && !worktreeMissing(session)) await deleteCheckpoints(session.worktreePath, session.id);
  if (isFolderSession(session)) {
    deleteAgentSession(session.id);
    // The folder stays as it is. Its snapshot goes once no session works there.
    const stillUsed = listAgentSessions().some((s) => s.worktreePath === session.worktreePath);
    if (!stillUsed) await removeFolderSnapshot(session.worktreePath);
    return res.json({ branchDeleted: false });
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

/** A pasted image: a PNG, JPEG, GIF or WebP data URL, at most ~6 MB encoded. */
const imageSchema = z.string().max(6_000_000).regex(/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/, 'a PNG, JPEG, GIF or WebP data URL');
const promptSchema = z.object({
  prompt: z.string().trim().min(1).max(100_000),
  images: z.array(imageSchema).max(4).optional(),
});
const approvalSchema = z.object({
  callId: z.string().min(1).max(512),
  approved: z.boolean(),
  // true is the older form of 'project'.
  always: z.union([z.boolean(), z.enum(['project', 'global'])]).optional(),
});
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
  if (!startTurn(session, parsed.data.prompt, parsed.data.images)) {
    return fail(res, 409, 'session_busy', 'The agent is still working on this session.');
  }
  res.status(202).json({ status: 'running' });
});

/** `ordinal`: which of the user's own messages, from 0, not counting the harness's checks. */
/** `files`: also put the files back the way they were before that message. */
const rewindSchema = z.object({ ordinal: z.number().int().min(0), files: z.boolean().optional() });

function isUserPrompt(m: AgentMessage): boolean {
  return m.role === 'user' && typeof m.content === 'string' && !m.content.startsWith(CHECK_PREFIX);
}

/** What the user typed: the prompt without the files the runtime attached to it. */
function promptText(content: string): string {
  const at = content.indexOf(ATTACHED_MARKER);
  return at === -1 ? content : content.slice(0, at);
}

/**
 * Rewind the conversation to just before one of the user's messages, so it can
 * be edited and sent again. With `files`, the files go back to the checkpoint
 * taken before that message too. Answers with the session, the rewound prompt
 * and its images, and what was restored.
 */
agentRouter.post('/sessions/:id/rewind', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  const parsed = rewindSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  if (isBusy(session)) {
    return fail(res, 409, 'session_busy', 'Stop the agent before rewinding the conversation.');
  }
  let seen = -1;
  const index = session.messages.findIndex((m) => isUserPrompt(m) && ++seen === parsed.data.ordinal);
  if (index === -1) return fail(res, 400, 'invalid_request_error', 'ordinal: there is no such message');
  const target = session.messages[index];
  if (typeof target.content !== 'string') return fail(res, 400, 'invalid_request_error', 'ordinal: there is no such message');
  let files: RestoreResult | undefined;
  if (parsed.data.files) {
    if (!target.checkpoint || !session.worktreePath || worktreeMissing(session)) {
      return fail(res, 409, 'no_checkpoint', 'There is no file checkpoint for that message.');
    }
    try {
      files = await restoreCheckpoint(session.worktreePath, target.checkpoint);
    } catch (err) {
      return fail(res, 500, 'restore_failed', `Could not restore the files: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // A summary that covers messages being removed no longer describes the conversation.
  const contextPatch = session.contextStart > index ? { contextStart: 0, digest: '' } : {};
  const updated = updateAgentSession(session.id, { messages: session.messages.slice(0, index), ...contextPatch });
  res.json({
    session: { ...toDTO(updated), messages: updated.messages },
    prompt: promptText(target.content),
    ...(target.images?.length ? { images: target.images } : {}),
    ...(files ? { files } : {}),
  });
});

// ── Custom commands ──────────────────────────────────────────────────────────

agentRouter.get('/sessions/:id/commands', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  res.json({ commands: session.worktreePath && !worktreeMissing(session) ? listCustomCommands(session.worktreePath) : [] });
});

agentRouter.post('/sessions/:id/approval', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  const parsed = approvalSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  const always = parsed.data.always === true ? 'project' : parsed.data.always || false;
  if (!resolveApproval(session.id, parsed.data.callId, parsed.data.approved, always)) {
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
  res.json(rulesDTO(session));
});

/** This project's "Always allow" rules, and the ones that apply in every repository. */
function rulesDTO(session: AgentSessionRecord) {
  return { rules: listAgentCommandRules(scopeOf(session)), globalRules: listAgentCommandRules(GLOBAL_SCOPE) };
}

agentRouter.delete('/sessions/:id/rules', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  const prefix = typeof req.query.prefix === 'string' ? req.query.prefix : '';
  const scope = req.query.global === '1' ? GLOBAL_SCOPE : scopeOf(session);
  if (!deleteAgentCommandRule(scope, prefix)) return fail(res, 404, 'not_found_error', 'No such rule.');
  res.json(rulesDTO(session));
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

// ── Guardrails ────────────────────────────────────────────────────────────────

const guardrailsSchema = z.object({
  protectedPaths: z.array(z.string().max(200)).max(50),
  blockedCommands: z.array(z.string().max(200)).max(50),
  verifyCommand: z.string().max(500),
  checkedFinish: z.boolean(),
  turnTokenBudget: z.number().int().min(0).max(100_000_000),
});

function guardrailsDTO(session: AgentSessionRecord) {
  const scope = scopeOf(session);
  const settings = getGuardrails(scope);
  const known = topAgentCommands(scope, 20).map((c) => c.command);
  return {
    settings,
    builtInProtectedPaths: BUILT_IN_PROTECTED_PATHS,
    builtInBlocked: BUILT_IN_BLOCKS.map((b) => ({ label: b.label, reason: b.reason })),
    // What the checked finish would run today.
    effectiveVerifyCommand: pickVerifyCommand(settings.verifyCommand, known),
  };
}

agentRouter.get('/sessions/:id/guardrails', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (session) res.json(guardrailsDTO(session));
});

agentRouter.put('/sessions/:id/guardrails', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  const parsed = guardrailsSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  // parseGuardrails trims, de-duplicates and drops blanks.
  saveGuardrails(scopeOf(session), parseGuardrails(JSON.stringify(parsed.data)));
  res.json(guardrailsDTO(session));
});

// ── Changes ───────────────────────────────────────────────────────────────────

const pathSchema = z.object({ path: z.string().min(1).max(4096) });

/** The session's changes. A folder session's kept changes are already accepted, so it lists no commits. */
async function changesOf(session: AgentSessionRecord) {
  const changes = await listChanges(session.worktreePath, session.baseCommit);
  return isFolderSession(session) ? { ...changes, commits: [] } : changes;
}
const commitSchema = z.object({ message: z.string().trim().min(1).max(10_000), allowSecrets: z.boolean().optional() });
const shaSchema = z.object({ sha: z.string().regex(/^[0-9a-f]{7,40}$/, 'expected a commit id') });

agentRouter.get('/sessions/:id/changes', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  if (!session.worktreePath || worktreeMissing(session)) return res.json({ uncommitted: [], commits: [] });
  await reviewing(res, () => changesOf(session));
});

agentRouter.get('/sessions/:id/changes/diff', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session || !requireWorktree(session, res)) return;
  const parsed = pathSchema.safeParse({ path: req.query.path });
  if (!parsed.success) return invalid(res, parsed.error);
  await reviewing(res, () => fileDiff(session.worktreePath, parsed.data.path));
});

for (const action of ['keep', 'undo'] as const) {
  agentRouter.post(`/sessions/:id/changes/${action}`, async (req: Request, res: Response) => {
    const session = sessionOr404(req, res);
    if (!session || !requireWorktree(session, res)) return;
    const parsed = pathSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    // A folder has no branch to commit to, so keeping a change accepts it outright.
    const apply = action === 'undo' ? undoFile : isFolderSession(session) ? acceptFile : keepFile;
    await reviewing(res, async () => {
      await apply(session.worktreePath, parsed.data.path);
      return changesOf(session);
    });
  });
}

agentRouter.post('/sessions/:id/changes/undo-all', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session || !requireWorktree(session, res)) return;
  await reviewing(res, async () => {
    await undoAll(session.worktreePath);
    return changesOf(session);
  });
});

agentRouter.post('/sessions/:id/commit', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session || !requireWorktree(session, res)) return;
  if (isFolderSession(session)) {
    return fail(res, 409, 'folder_session', 'This session works in a plain folder, which has no branch to commit to. Keep changes instead.');
  }
  const parsed = commitSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  if (!parsed.data.allowSecrets) {
    const staged = await git(session.worktreePath, ['diff', '--cached', '--no-color', '--no-ext-diff', '-U0']).catch(() => null);
    const findings = staged ? scanDiffForSecrets(staged.stdout) : [];
    if (findings.length) {
      return res.status(409).json({
        error: {
          type: 'secrets_found',
          message: `The kept changes look like they contain ${findings.length === 1 ? 'a secret' : 'secrets'}: ${findings
            .slice(0, 3)
            .map((f) => `${f.kind} in ${f.file}:${f.line}`)
            .join(', ')}${findings.length > 3 ? ', …' : ''}.`,
          findings,
        },
      });
    }
  }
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
