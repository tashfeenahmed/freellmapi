// In-memory side of agent sessions: the turn running for each session, the
// browsers listening to its event stream, and the command waiting for the
// user's Allow or Deny. The session row in the database is the durable side;
// this map is gone after a restart, which is why startup marks any session
// still flagged as running as interrupted.

import type { Response } from 'express';
import { AgentLoop, createDefaultTools, createSubagentTool, resolveInWorkspace } from '../agent/index.js';
import type { ParsedToolCall } from '../agent/index.js';
import {
  getAgentSession,
  getUnifiedApiKey,
  updateAgentSession,
  type AgentSessionRecord,
  type AgentSessionStatus,
} from '../db/index.js';
import { loadConfig } from '../lib/config.js';
import { git } from './agent-git.js';
import { listChanges } from './agent-changes.js';

export type AgentFrame =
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
  | { type: 'error'; message: string };

interface PendingApproval {
  frame: Extract<AgentFrame, { type: 'approval_required' }>;
  resolve: (approved: boolean) => void;
}

interface RuntimeEntry {
  subscribers: Set<Response>;
  abort?: AbortController;
  /** Settles when the running turn has finished and saved its messages. */
  done?: Promise<void>;
  pending?: PendingApproval;
}

const SYSTEM_PROMPT = [
  'You are a coding assistant working inside a private copy of the user\'s git repository.',
  'The current directory is that copy. Every file you create, edit or delete is shown to the user afterwards,',
  'who decides which changes to keep. Shell commands may need the user\'s approval before they run;',
  'if a command is denied, continue without it or explain what you need.',
  'Read the relevant code before changing it, keep changes focused on the request,',
  'use spawn_subagent when parallel exploration or review in a fresh read-only context will speed up larger tasks,',
  'and finish with a short plain summary of what you changed.',
].join(' ');

const CHAT_SYSTEM_PROMPT = [
  'You are a helpful coding and software engineering assistant.',
  'This session is not attached to a local git repository yet, so no filesystem or shell tools are available.',
  'Help the user brainstorm, plan, debug, or draft code; they can attach a repository later when ready to edit files.',
].join(' ');

// Tools whose result can change the worktree.
const CHANGING_TOOLS = new Set(['write_file', 'edit_file', 'run_command']);
const FALLBACK_COMMIT_MESSAGE = 'Agent changes';
const MAX_SUBJECT = 72;

const runtimes = new Map<string, RuntimeEntry>();

function entryFor(id: string): RuntimeEntry {
  let entry = runtimes.get(id);
  if (!entry) {
    entry = { subscribers: new Set() };
    runtimes.set(id, entry);
  }
  return entry;
}

export function broadcast(id: string, frame: AgentFrame): void {
  const entry = runtimes.get(id);
  if (!entry) return;
  const payload = `data: ${JSON.stringify(frame)}\n\n`;
  for (const res of entry.subscribers) {
    try {
      res.write(payload);
    } catch {
      entry.subscribers.delete(res);
    }
  }
}

/** Adds an SSE response to the session's listeners and replays any open approval. Returns the unsubscribe. */
export function subscribe(id: string, res: Response): () => void {
  const entry = entryFor(id);
  entry.subscribers.add(res);
  if (entry.pending) res.write(`data: ${JSON.stringify(entry.pending.frame)}\n\n`);
  return () => {
    entry.subscribers.delete(res);
  };
}

function setStatus(id: string, status: AgentSessionStatus): void {
  if (!getAgentSession(id)) return;
  updateAgentSession(id, { status });
  broadcast(id, { type: 'status', status });
}

export function isBusy(session: AgentSessionRecord): boolean {
  return session.status === 'running' || session.status === 'waiting_approval' || !!runtimes.get(session.id)?.abort;
}

/** The OpenAI-compatible base URL of this server's own gateway, and the key it accepts. */
export function gatewayConfig(): { gatewayUrl: string; apiKey: string } {
  const config = loadConfig();
  const configured = config.host.trim().replace(/^\[|\]$/g, '');
  const wildcard = configured === '' || configured === '0.0.0.0' || configured === '::';
  const host = wildcard ? '127.0.0.1' : configured;
  const hostPart = host.includes(':') ? `[${host}]` : host;
  return { gatewayUrl: `http://${hostPart}:${config.port}/v1`, apiKey: getUnifiedApiKey() };
}

// Looked up at call time so a replaced global fetch (tests) is honoured.
const gatewayFetch: typeof fetch = (input, init) => fetch(input, init);

function approvalCwd(worktreePath: string, cwd: unknown): string {
  if (typeof cwd !== 'string' || cwd.trim() === '') return worktreePath;
  try {
    return resolveInWorkspace(worktreePath, cwd);
  } catch {
    return cwd; // the tool refuses it anyway; show the user what was asked
  }
}

function askApproval(id: string, entry: RuntimeEntry, call: ParsedToolCall, worktreePath: string): Promise<boolean> {
  if (entry.abort?.signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const frame: PendingApproval['frame'] = {
      type: 'approval_required',
      callId: call.id,
      command: typeof call.arguments.command === 'string' ? call.arguments.command : '',
      cwd: approvalCwd(worktreePath, call.arguments.cwd),
    };
    entry.pending = {
      frame,
      resolve: (approved) => {
        entry.pending = undefined;
        broadcast(id, { type: 'approval_resolved', callId: call.id, approved });
        if (!entry.abort?.signal.aborted) setStatus(id, 'running');
        resolve(approved);
      },
    };
    setStatus(id, 'waiting_approval');
    broadcast(id, frame);
  });
}

/** Answers the open approval. False when no approval with that call id is waiting. */
export function resolveApproval(id: string, callId: string, approved: boolean): boolean {
  const pending = runtimes.get(id)?.pending;
  if (!pending || pending.frame.callId !== callId) return false;
  pending.resolve(approved);
  return true;
}

/**
 * Starts a turn in the background. Returns false when the session is already
 * busy. The caller has already checked that the session exists.
 */
export function startTurn(session: AgentSessionRecord, prompt: string): boolean {
  if (isBusy(session)) return false;
  const entry = entryFor(session.id);
  const abort = new AbortController();
  entry.abort = abort;
  setStatus(session.id, 'running');
  entry.done = runTurn(session, prompt, entry, abort)
    .catch((err) => console.error('[agent] turn failed to finish:', err instanceof Error ? err.message : err))
    .finally(() => {
      if (entry.abort === abort) entry.abort = undefined;
    });
  return true;
}

async function runTurn(session: AgentSessionRecord, prompt: string, entry: RuntimeEntry, abort: AbortController): Promise<void> {
  const { id, worktreePath } = session;
  const hasWorktree = Boolean(worktreePath);
  const { gatewayUrl, apiKey } = gatewayConfig();
  const loop = new AgentLoop({
    gatewayUrl,
    apiKey,
    model: session.model,
    workspaceDir: hasWorktree ? worktreePath : '',
    systemPrompt: hasWorktree ? SYSTEM_PROMPT : CHAT_SYSTEM_PROMPT,
    tools: hasWorktree
      ? [
          ...createDefaultTools(),
          createSubagentTool({
            gatewayUrl,
            apiKey,
            defaultModel: session.model,
            fetchImpl: gatewayFetch,
          }),
        ]
      : [],
    requireApproval: hasWorktree && !session.allowCommands ? new Set(['run_command']) : new Set(),
    approve: (call) => askApproval(id, entry, call, worktreePath),
    fetchImpl: gatewayFetch,
  });

  // Change counts run one after another and finish before the turn's last status frame.
  let changes = Promise.resolve();
  loop.on('phase', (p) => broadcast(id, { type: 'phase', phase: p.phase, ...(p.detail ? { detail: p.detail } : {}) }));
  loop.on('reasoning_delta', (d) => broadcast(id, { type: 'reasoning_delta', text: d.text }));
  loop.on('message_delta', (d) => broadcast(id, { type: 'message_delta', text: d.text }));
  loop.on('message', (m) =>
    broadcast(id, {
      type: 'message',
      role: m.role,
      content: m.content,
      ...(m.model ? { model: m.model } : {}),
      ...(m.reasoning ? { reasoning: m.reasoning } : {}),
    }),
  );
  loop.on('tool_call', (c) => broadcast(id, { type: 'tool_call', id: c.id, name: c.name, args: c.args }));
  loop.on('tool_result', (r) => {
    const output = r.result.output ?? r.result.error ?? '';
    broadcast(id, { type: 'tool_result', id: r.id, name: r.name, ok: r.result.success, output });
    if (hasWorktree && CHANGING_TOOLS.has(r.name)) {
      changes = changes.then(async () => {
        try {
          const set = await listChanges(worktreePath, session.baseCommit);
          broadcast(id, { type: 'changes', count: set.uncommitted.length });
        } catch {
          // The Changes panel reloads on its own; a failed count is not worth failing the turn.
        }
      });
    }
  });
  loop.on('error', () => {}); // the run result carries the error

  broadcast(id, { type: 'message', role: 'user', content: prompt });
  let messages = session.messages;
  let failure: string | undefined;
  try {
    const result = await loop.run(prompt, session.messages, abort.signal);
    messages = result.messages;
    if (!result.ok && !abort.signal.aborted) failure = result.error ?? 'The agent stopped unexpectedly.';
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  }
  await changes;

  entry.abort = undefined;
  if (!getAgentSession(id)) return; // deleted while running
  updateAgentSession(id, { messages });
  if (failure) broadcast(id, { type: 'error', message: failure });
  setStatus(id, failure ? 'error' : 'idle');
}

/** Tunables, exported so tests can shorten them. */
export const runtimeLimits = {
  /**
   * How long cancel and delete wait for a turn to stop. Aborting kills the
   * model call and any running command's process tree, so a turn normally
   * stops at once; this only bounds a turn that does not.
   */
  cancelWaitMs: 35_000,
};

/**
 * Stops the session's turn: aborts the model call and any running command,
 * answers an open approval as denied (the loop's approve callback does not
 * see the abort signal), and waits up to `runtimeLimits.cancelWaitMs` for the
 * turn to save its messages. Returns whether the turn has ended. If it has not,
 * the session stays busy (a new prompt gets 409) until it does.
 */
export async function cancelTurn(id: string): Promise<boolean> {
  const entry = runtimes.get(id);
  if (entry?.abort) {
    entry.abort.abort();
    entry.pending?.resolve(false);
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, runtimeLimits.cancelWaitMs);
    });
    await Promise.race([entry.done, bound]);
    clearTimeout(timer);
    if (entry.abort) return false;
  }
  const session = getAgentSession(id);
  if (session && session.status !== 'idle') setStatus(id, 'idle');
  return true;
}

/**
 * Cancels any turn, closes the session's event streams and forgets it.
 * Returns false, and changes nothing else, when the turn did not stop in time.
 */
export async function disposeSession(id: string): Promise<boolean> {
  if (!(await cancelTurn(id))) return false;
  const entry = runtimes.get(id);
  if (!entry) return true;
  for (const res of entry.subscribers) res.end();
  runtimes.delete(id);
  return true;
}

function firstLine(text: string): string {
  const line = text.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
  const unquoted = line.replace(/^["'`]+|["'`]+$/g, '').trim();
  return unquoted.slice(0, MAX_SUBJECT).trimEnd();
}

/**
 * A one-line commit subject for the kept changes, written by the session's
 * model from `git diff --cached --stat` and the agent's last answer. Falls back
 * to a fixed message on any failure.
 */
export async function draftCommitMessage(session: AgentSessionRecord): Promise<string> {
  try {
    const stat = (await git(session.worktreePath, ['diff', '--cached', '--stat'])).stdout.trim();
    const lastAnswer = [...session.messages].reverse().find((m) => m.role === 'assistant' && m.content.trim())?.content ?? '';
    const { gatewayUrl, apiKey } = gatewayConfig();
    const res = await fetch(`${gatewayUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: session.model,
        messages: [
          {
            role: 'system',
            content: 'Write a git commit subject line for these changes: imperative mood, at most 72 characters, no trailing period. Reply with the subject line only.',
          },
          { role: 'user', content: `Changed files:\n${stat || '(none)'}\n\nWhat the agent said it did:\n${lastAnswer.slice(0, 4000) || '(nothing)'}` },
        ],
        temperature: 0.2,
        max_tokens: 200,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return FALLBACK_COMMIT_MESSAGE;
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: string | null } }> };
    return firstLine(json.choices?.[0]?.message?.content ?? '') || FALLBACK_COMMIT_MESSAGE;
  } catch {
    return FALLBACK_COMMIT_MESSAGE;
  }
}
