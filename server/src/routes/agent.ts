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
  createAgentSession,
  deleteAgentSession,
  getAgentSession,
  getSetting,
  listAgentSessions,
  updateAgentSession,
  type AgentSessionRecord,
} from '../db/index.js';
import { isLoopbackRequest } from '../lib/loopback.js';
import { WorkspaceEscapeError } from '../agent/index.js';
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
  cancelTurn,
  disposeSession,
  draftCommitMessage,
  resolveApproval,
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

function toDTO(s: AgentSessionRecord) {
  return {
    id: s.id,
    title: s.title,
    status: s.status,
    model: s.model,
    repoPath: s.repoPath,
    worktreePath: s.worktreePath,
    branch: s.branch,
    baseCommit: s.baseCommit,
    allowCommands: s.allowCommands,
    hasNodeModules: existsSync(join(s.worktreePath, 'node_modules')),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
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

// ── Sessions ──────────────────────────────────────────────────────────────────

const createSchema = z.object({
  repoPath: z.string().trim().min(1).max(4096),
  title: z.string().trim().min(1).max(200).optional(),
  model: z.string().trim().min(1).max(256).optional(),
});

const patchSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  model: z.string().trim().min(1).max(256).optional(),
  allowCommands: z.boolean().optional(),
});

agentRouter.get('/sessions', (_req: Request, res: Response) => {
  res.json(listAgentSessions().map(toDTO));
});

agentRouter.post('/sessions', async (req: Request, res: Response) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  if (!(await gitAvailable())) {
    return fail(res, 503, 'git_missing', 'git was not found on this computer. Install git and try again.');
  }
  const repoTop = await repoTopLevel(parsed.data.repoPath);
  if (!repoTop) return fail(res, 400, 'not_a_git_repo', 'That folder is not inside a git repository.');

  const title = parsed.data.title ?? DEFAULT_TITLE;
  const wt = await createWorktree({ repoPath: repoTop, title });
  const session = createAgentSession({
    id: randomUUID(),
    title,
    model: parsed.data.model ?? DEFAULT_MODEL,
    repoPath: repoTop,
    worktreePath: wt.worktreePath,
    branch: wt.branch,
    baseCommit: wt.baseCommit,
    allowCommands: false,
  });
  res.json(toDTO(session));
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
  res.json(toDTO(updateAgentSession(session.id, parsed.data)));
});

agentRouter.delete('/sessions/:id', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  // Never remove a worktree a command may still be running in.
  if (!(await disposeSession(session.id))) {
    return fail(res, 409, 'session_busy', 'The agent turn is still stopping. Try again in a moment.');
  }
  const result = await removeWorktree({
    repoPath: session.repoPath,
    worktreePath: session.worktreePath,
    branch: session.branch,
    baseCommit: session.baseCommit,
    deleteBranch: req.query.deleteBranch === '1',
  });
  deleteAgentSession(session.id);
  res.json(result);
});

// ── Turns ─────────────────────────────────────────────────────────────────────

const promptSchema = z.object({ prompt: z.string().trim().min(1).max(100_000) });
const approvalSchema = z.object({ callId: z.string().min(1).max(512), approved: z.boolean() });

agentRouter.post('/sessions/:id/prompt', (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  const parsed = promptSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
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
  if (!resolveApproval(session.id, parsed.data.callId, parsed.data.approved)) {
    return fail(res, 404, 'not_found_error', 'No command with that id is waiting for approval.');
  }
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
  if (session) await reviewing(res, () => listChanges(session.worktreePath, session.baseCommit));
});

agentRouter.get('/sessions/:id/changes/diff', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  const parsed = pathSchema.safeParse({ path: req.query.path });
  if (!parsed.success) return invalid(res, parsed.error);
  await reviewing(res, () => fileDiff(session.worktreePath, parsed.data.path));
});

for (const [action, apply] of [['keep', keepFile], ['undo', undoFile]] as const) {
  agentRouter.post(`/sessions/:id/changes/${action}`, async (req: Request, res: Response) => {
    const session = sessionOr404(req, res);
    if (!session) return;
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
  if (!session) return;
  await reviewing(res, async () => {
    await undoAll(session.worktreePath);
    return listChanges(session.worktreePath, session.baseCommit);
  });
});

agentRouter.post('/sessions/:id/commit', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  const parsed = commitSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  await reviewing(res, async () => {
    const { sha } = await commitKept(session.worktreePath, parsed.data.message);
    return { sha, changes: await listChanges(session.worktreePath, session.baseCommit) };
  });
});

agentRouter.get('/sessions/:id/commits/:sha', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (!session) return;
  const parsed = shaSchema.safeParse({ sha: req.params.sha });
  if (!parsed.success) return invalid(res, parsed.error);
  await reviewing(res, () => commitDetails(session.worktreePath, session.baseCommit, parsed.data.sha));
});

agentRouter.post('/sessions/:id/commit-draft', async (req: Request, res: Response) => {
  const session = sessionOr404(req, res);
  if (session) res.json({ message: await draftCommitMessage(session) });
});
