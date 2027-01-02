// In-memory side of agent sessions: the turn running for each session, the
// browsers listening to its event stream, and anything waiting on the user (a
// command approval or a question). The session row in the database is the
// durable side; this map is gone after a restart, which is why startup marks
// any session still flagged as running as interrupted.

import type { Response } from 'express';
import * as os from 'node:os';
import { existsSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import {
  AgentLoop,
  CHAT_GUIDE,
  blockedReason,
  parseGuardrails,
  pickVerifyCommand,
  protectedBy,
  runCommandTool,
  buildSystemPrompt,
  commandPrefix,
  createDefaultTools,
  createSessionTools,
  createSubagentTool,
  describeShells,
  htmlToText,
  isAllowedByRules,
  isCompoundCommand,
  jobEvents,
  listJobs,
  normalizeCommand,
  reflectOnTurn,
  resolveCommandCwd,
  shouldReflect,
  stopSessionJobs,
} from '../agent/index.js';
import type {
  AgentMessage,
  GuardrailSettings,
  ParsedToolCall,
  PromptFacts,
  TodoItem,
  ToolDefinition,
  TurnSummary,
  VerifyHook,
} from '../agent/index.js';
import {
  EMPTY_USAGE,
  addAgentCommandRule,
  deleteAgentMemory,
  getAgentSession,
  getSetting,
  getUnifiedApiKey,
  listAgentCommandRules,
  listAgentMemories,
  recordAgentCommand,
  setSetting,
  topAgentCommands,
  updateAgentSession,
  upsertAgentMemory,
  type AgentSessionRecord,
  type AgentSessionStatus,
  type AgentSessionUsage,
} from '../db/index.js';
import { loadConfig } from '../lib/config.js';
import { assessProviderUrl } from '../lib/url-guard.js';
import { runSearch, searchAvailable } from './search.js';
import { git } from './agent-git.js';
import { createCheckpoint } from './agent-checkpoints.js';
import { listChanges } from './agent-changes.js';

export type AgentFrame =
  | { type: 'status'; status: AgentSessionStatus }
  | { type: 'phase'; phase: string; detail?: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'message_delta'; text: string }
  | { type: 'message'; role: string; content: string; model?: string; reasoning?: string; ms?: number }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; id: string; name: string; ok: boolean; output: string }
  | { type: 'approval_required'; callId: string; command: string; cwd: string; outside: boolean; prefix: string; canAlwaysAllow: boolean }
  | { type: 'approval_resolved'; callId: string; approved: boolean }
  | { type: 'question'; questionId: string; question: string; options: string[] }
  | { type: 'question_resolved'; questionId: string; answer: string }
  | { type: 'changes'; count: number }
  | { type: 'todos'; todos: TodoItem[] }
  | { type: 'usage'; usage: AgentSessionUsage }
  | { type: 'context'; tokens: number; budget: number }
  | { type: 'compaction'; digest: string; contextStart: number; beforeTokens: number; afterTokens: number; auto: boolean }
  | { type: 'memories'; added: Array<{ key: string; text: string }> }
  | { type: 'job_start'; jobId: string; command: string; cwd: string }
  | { type: 'job_output'; jobId: string; text: string }
  | { type: 'job_exit'; jobId: string; exitCode: number | null }
  | { type: 'verify'; command: string; status: 'running' | 'passed' | 'failed'; output?: string }
  | { type: 'guardrail'; callId: string; name: string; reason: string }
  | { type: 'turn_summary'; summary: TurnSummary }
  | { type: 'error'; message: string };

interface PendingApproval {
  frame: Extract<AgentFrame, { type: 'approval_required' }>;
  resolve: (approved: boolean, always?: AlwaysScope) => void;
}

/** Where an "Always allow" answer applies: this project, or every repository. */
export type AlwaysScope = false | 'project' | 'global';

interface PendingQuestion {
  frame: Extract<AgentFrame, { type: 'question' }>;
  resolve: (answer: string) => void;
  reject: () => void;
}

interface RuntimeEntry {
  subscribers: Set<Response>;
  abort?: AbortController;
  /** Settles when the running turn has finished and saved its messages. */
  done?: Promise<void>;
  pending?: PendingApproval;
  question?: PendingQuestion;
}

// Tools whose result can change the worktree.
const CHANGING_TOOLS = new Set(['write_file', 'edit_file', 'run_command']);
const FALLBACK_COMMIT_MESSAGE = 'Agent changes';
const MAX_SUBJECT = 72;
export const CONTINUE_PROMPT = 'Continue where you left off.';
export const MAX_STEPS_SETTING = 'agent_max_steps';
const DEFAULT_MAX_STEPS = 200;
const MAX_OUTPUT_TOKENS = 8192;
const DEFAULT_WINDOW = 128_000;
const LEARNED_BUDGET_PREFIX = 'agent_learned_budget:';
const AGENTS_FILE = 'AGENTS.md';
const MAX_INSTRUCTIONS_CHARS = 20_000;
/** Files mentioned with @ are inlined when they are at most this many lines. */
const MAX_INLINE_LINES = 400;
export const ATTACHED_MARKER = '\n\n[Attached files]\n';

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

// Background command output goes to whoever watches the session.
jobEvents.on('start', (j) => broadcast(j.sessionId, { type: 'job_start', jobId: j.id, command: j.command, cwd: j.cwd }));
jobEvents.on('output', (e) => broadcast(e.sessionId, { type: 'job_output', jobId: e.jobId, text: e.text }));
jobEvents.on('exit', (e) => broadcast(e.sessionId, { type: 'job_exit', jobId: e.jobId, exitCode: e.exitCode }));

/** Adds an SSE response to the session's listeners and replays anything waiting on the user. Returns the unsubscribe. */
export function subscribe(id: string, res: Response): () => void {
  const entry = entryFor(id);
  entry.subscribers.add(res);
  if (entry.pending) res.write(`data: ${JSON.stringify(entry.pending.frame)}\n\n`);
  if (entry.question) res.write(`data: ${JSON.stringify(entry.question.frame)}\n\n`);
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
  return (
    session.status === 'running' ||
    session.status === 'waiting_approval' ||
    session.status === 'waiting_answer' ||
    !!runtimes.get(session.id)?.abort
  );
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

/** Where memories, command rules and command stats of a session are kept. */
export function scopeOf(session: Pick<AgentSessionRecord, 'projectId' | 'repoPath'>): string {
  if (session.projectId) return session.projectId;
  if (session.repoPath) return `repo:${session.repoPath}`;
  return 'global';
}

// ── Context budget ───────────────────────────────────────────────────────────

const windowCache = new Map<string, { window: number | null; at: number }>();
const WINDOW_TTL_MS = 5 * 60_000;

/** The model's context window as the gateway's own /models listing reports it. */
async function modelWindow(model: string): Promise<number | null> {
  const hit = windowCache.get(model);
  if (hit && Date.now() - hit.at < WINDOW_TTL_MS) return hit.window;
  let window: number | null = null;
  try {
    const { gatewayUrl, apiKey } = gatewayConfig();
    const res = await gatewayFetch(`${gatewayUrl}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (res.ok) {
      const json = (await res.json()) as { data?: Array<{ id?: string; context_window?: number | null; context_length?: number | null }> };
      const row = json.data?.find((m) => m.id === model);
      const value = row?.context_window ?? row?.context_length;
      window = typeof value === 'number' && value > 0 ? value : null;
    }
  } catch {
    window = null;
  }
  windowCache.set(model, { window, at: Date.now() });
  return window;
}

function learnedBudget(model: string): number | undefined {
  const raw = getSetting(`${LEARNED_BUDGET_PREFIX}${model}`);
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Tokens the model view may use: the window minus room for the answer and a 10% margin. */
export async function contextBudget(model: string): Promise<number> {
  const window = (await modelWindow(model)) ?? DEFAULT_WINDOW;
  const fromWindow = Math.floor((window - Math.min(MAX_OUTPUT_TOKENS, window / 4)) * 0.9);
  const learned = learnedBudget(model);
  return Math.max(4_000, learned ? Math.min(learned, fromWindow) : fromWindow);
}

function maxSteps(): number {
  const n = Number(getSetting(MAX_STEPS_SETTING));
  return Number.isFinite(n) && n >= 5 ? Math.min(Math.floor(n), 2000) : DEFAULT_MAX_STEPS;
}

// ── System prompt facts ──────────────────────────────────────────────────────

function capLines(text: string, max: number): string {
  const lines = text.split('\n');
  return lines.length <= max ? text : `${lines.slice(0, max).join('\n')}\n... (${lines.length - max} more)`;
}

/** Top two levels of tracked and new files, folders first. */
async function repoTree(worktree: string): Promise<string> {
  try {
    const out = (await git(worktree, ['ls-files', '--cached', '--others', '--exclude-standard'])).stdout;
    const top = new Map<string, Set<string>>();
    for (const file of out.split('\n').filter(Boolean)) {
      const [first, second] = file.split('/');
      if (!top.has(first)) top.set(first, new Set());
      if (second !== undefined && file.includes('/')) top.get(first)!.add(file.split('/').length > 2 ? `${second}/` : second);
    }
    const entries = [...top.entries()].sort(([a, ac], [b, bc]) => (bc.size > 0 ? 1 : 0) - (ac.size > 0 ? 1 : 0) || a.localeCompare(b));
    const lines: string[] = [];
    for (const [name, children] of entries) {
      if (children.size === 0) {
        lines.push(name);
        continue;
      }
      lines.push(`${name}/`);
      const kids = [...children].sort();
      for (const kid of kids.slice(0, 12)) lines.push(`  ${kid}`);
      if (kids.length > 12) lines.push(`  ... ${kids.length - 12} more`);
    }
    return capLines(lines.join('\n'), 80);
  } catch {
    return '';
  }
}

async function nestedAgentsFiles(worktree: string): Promise<string[]> {
  try {
    const out = (await git(worktree, ['ls-files', '--', `*/${AGENTS_FILE}`])).stdout;
    return out.split('\n').filter(Boolean).slice(0, 20);
  } catch {
    return [];
  }
}

/**
 * Instruction files other agents read, in the order they are used. AGENTS.md
 * comes first; CLAUDE.md (Claude Code) and GEMINI.md (Antigravity, Gemini CLI)
 * are read too so a project set up for those tools works here unchanged.
 */
export const INSTRUCTION_FILES = [AGENTS_FILE, 'CLAUDE.md', 'GEMINI.md'];

export function readInstructions(worktree: string): string {
  const parts: string[] = [];
  for (const name of INSTRUCTION_FILES) {
    const file = path.join(worktree, name);
    try {
      if (!existsSync(file) || statSync(file).size > 1_000_000) continue;
      const text = readFileSync(file, 'utf8').trim();
      // AGENTS.md is the project's own; the others are labelled with where they came from.
      if (text) parts.push(name === AGENTS_FILE ? text : `## From ${name}\n${text}`);
    } catch {
      // Unreadable: skip it.
    }
  }
  const all = parts.join('\n\n');
  return all.length > MAX_INSTRUCTIONS_CHARS ? `${all.slice(0, MAX_INSTRUCTIONS_CHARS)}\n[... truncated]` : all;
}

// ── Plan mode ────────────────────────────────────────────────────────────────
// While it is on, the agent may read and investigate but not change files or
// run commands; it answers with a plan, and the user switches it off to let
// the agent carry the plan out.

const PLAN_MODE_PREFIX = 'agent_plan_mode:';
const PLAN_MODE_BLOCKED = new Set(['write_file', 'edit_file', 'run_command', 'stop_command']);

export function isPlanMode(sessionId: string): boolean {
  return getSetting(`${PLAN_MODE_PREFIX}${sessionId}`) === '1';
}

export function setPlanMode(sessionId: string, on: boolean): void {
  setSetting(`${PLAN_MODE_PREFIX}${sessionId}`, on ? '1' : '0');
}

function memoryScopes(session: AgentSessionRecord): string[] {
  const scope = scopeOf(session);
  return scope === 'global' ? ['global'] : [scope, 'global'];
}

export async function promptFacts(session: AgentSessionRecord): Promise<PromptFacts> {
  const hasWorktree = Boolean(session.worktreePath);
  const memories = listAgentMemories(memoryScopes(session)).map((m) => ({ key: m.key, text: m.text, source: m.source }));
  const facts: PromptFacts = {
    os: `${os.type()} ${os.release()} (${process.platform}, ${os.arch()})`,
    shells: hasWorktree ? describeShells() : 'none in this session',
    date: new Date().toISOString().slice(0, 10),
    memories,
    todos: session.todos,
  };
  if (!hasWorktree) return facts;
  const [tree, nested, status] = await Promise.all([
    repoTree(session.worktreePath),
    nestedAgentsFiles(session.worktreePath),
    git(session.worktreePath, ['status', '--short']).then((r) => r.stdout.trim(), () => ''),
  ]);
  return {
    ...facts,
    worktreePath: session.worktreePath,
    folder: !session.branch && session.worktreePath === session.repoPath,
    repoPath: session.repoPath,
    branch: session.branch,
    baseCommit: session.baseCommit,
    tree,
    projectInstructions: readInstructions(session.worktreePath),
    planMode: isPlanMode(session.id),
    nestedInstructions: nested,
    knownCommands: topAgentCommands(scopeOf(session), 8).map((c) => c.command),
    gitStatus: capLines(status || '(clean)', 40),
    jobs: listJobs(session.id).filter((j) => j.running).map((j) => `${j.id}: ${j.command}`),
  };
}

// ── Approvals and questions ──────────────────────────────────────────────────

function approvalFrame(call: ParsedToolCall, worktreePath: string): PendingApproval['frame'] {
  const command = typeof call.arguments.command === 'string' ? call.arguments.command : '';
  const where = resolveCommandCwd(worktreePath, call.arguments.cwd);
  const outside = where.ok && where.outside;
  return {
    type: 'approval_required',
    callId: call.id,
    command,
    cwd: where.ok ? where.path : String(call.arguments.cwd ?? worktreePath),
    outside,
    prefix: commandPrefix(command),
    canAlwaysAllow: !outside && !isCompoundCommand(command) && commandPrefix(command) !== '',
  };
}

/** Whether a command must wait for the user. Outside the worktree it always does. */
export function commandNeedsApproval(session: AgentSessionRecord, call: ParsedToolCall): boolean {
  if (call.name !== 'run_command') return false;
  const where = resolveCommandCwd(session.worktreePath, call.arguments.cwd);
  if (where.ok && where.outside) return true;
  if (session.allowCommands) return false;
  const command = typeof call.arguments.command === 'string' ? call.arguments.command : '';
  return !isAllowedByRules(command, [...listAgentCommandRules(scopeOf(session)), ...listAgentCommandRules(GLOBAL_SCOPE)]);
}

// ── Guardrails ───────────────────────────────────────────────────────────────

/** Scope of rules and guardrails that apply to every repository. */
export const GLOBAL_SCOPE = 'global';
const GUARDRAILS_PREFIX = 'agent_guardrails:';

export function getGuardrails(scope: string): GuardrailSettings {
  return parseGuardrails(getSetting(`${GUARDRAILS_PREFIX}${scope}`));
}

export function saveGuardrails(scope: string, settings: GuardrailSettings): GuardrailSettings {
  setSetting(`${GUARDRAILS_PREFIX}${scope}`, JSON.stringify(settings));
  return getGuardrails(scope);
}

/** `target` relative to the worktree, with forward slashes, or null when it is outside. */
function worktreeRelative(worktreePath: string, target: unknown): string | null {
  if (typeof target !== 'string' || !target.trim()) return null;
  const abs = path.resolve(worktreePath, target);
  const rel = path.relative(worktreePath, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.replace(/\\/g, '/');
}

/** Why a guardrail refuses `call`, or null. File tools stay confined to the worktree elsewhere. */
export function guardrailReason(session: AgentSessionRecord, guards: GuardrailSettings, call: ParsedToolCall): string | null {
  if (PLAN_MODE_BLOCKED.has(call.name) && isPlanMode(session.id)) {
    return 'plan mode is on, so files cannot be changed and commands cannot run. Investigate with the read-only tools, then reply with your plan and stop; the user turns plan mode off when the plan is approved';
  }
  if (call.name === 'write_file' || call.name === 'edit_file') {
    const rel = worktreeRelative(session.worktreePath, call.arguments.path);
    if (!rel) return null;
    const pattern = protectedBy(rel, guards.protectedPaths);
    return pattern ? `"${rel}" is a protected path (${pattern}) and cannot be changed` : null;
  }
  if (call.name === 'run_command' && typeof call.arguments.command === 'string') {
    const reason = blockedReason(call.arguments.command, guards.blockedCommands);
    return reason ? `this command is not allowed because ${reason}` : null;
  }
  return null;
}

/** Paths in `git status` that a guardrail protects: changed by a command, since the file tools refuse them. */
async function protectedChanges(worktreePath: string, guards: GuardrailSettings): Promise<string[]> {
  try {
    const out = (await git(worktreePath, ['status', '--porcelain', '--untracked-files=all'])).stdout;
    return out
      .split('\n')
      .map((line) => line.slice(3).trim().replace(/^"|"$/g, '').split(' -> ').pop() ?? '')
      .filter((p) => p && protectedBy(p, guards.protectedPaths) !== null)
      .slice(0, 20);
  } catch {
    return [];
  }
}

const VERIFY_TIMEOUT_MS = 5 * 60_000;
let verifySeq = 0;

/** The checked-finish hook: runs the project's check command, asking first when the rules require it. */
function verifyHook(session: AgentSessionRecord, entry: RuntimeEntry, guards: GuardrailSettings): VerifyHook | undefined {
  if (!session.worktreePath || !guards.checkedFinish) return undefined;
  const known = topAgentCommands(scopeOf(session), 20).map((c) => c.command);
  const command = pickVerifyCommand(guards.verifyCommand, known);
  if (!command || blockedReason(command, guards.blockedCommands)) return undefined;
  return {
    command,
    run: async (signal) => {
      const call: ParsedToolCall = { id: `verify-${++verifySeq}`, name: 'run_command', arguments: { command }, raw: '' };
      if (commandNeedsApproval(session, call) && !(await askApproval(session, entry, call))) {
        return { ok: false, output: '', skipped: true };
      }
      const result = await runCommandTool.execute(
        { command, timeoutMs: VERIFY_TIMEOUT_MS },
        { workspaceDir: session.worktreePath, signal, sessionId: session.id },
      );
      return { ok: result.success, output: result.output ?? result.error ?? '' };
    },
  };
}

function askApproval(session: AgentSessionRecord, entry: RuntimeEntry, call: ParsedToolCall): Promise<boolean> {
  const id = session.id;
  if (entry.abort?.signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const frame = approvalFrame(call, session.worktreePath);
    entry.pending = {
      frame,
      resolve: (approved, always) => {
        entry.pending = undefined;
        if (approved && always && frame.canAlwaysAllow) {
          addAgentCommandRule(always === 'global' ? GLOBAL_SCOPE : scopeOf(session), frame.prefix);
        }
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
export function resolveApproval(id: string, callId: string, approved: boolean, always: AlwaysScope = false): boolean {
  const pending = runtimes.get(id)?.pending;
  if (!pending || pending.frame.callId !== callId) return false;
  pending.resolve(approved, always);
  return true;
}

let questionSeq = 0;

function askQuestion(id: string, entry: RuntimeEntry, question: string, options: string[]): Promise<string> {
  if (entry.abort?.signal.aborted) return Promise.reject(new Error('cancelled'));
  return new Promise((resolve, reject) => {
    const frame: PendingQuestion['frame'] = { type: 'question', questionId: `q${++questionSeq}`, question, options };
    entry.question = {
      frame,
      resolve: (answer) => {
        entry.question = undefined;
        broadcast(id, { type: 'question_resolved', questionId: frame.questionId, answer });
        if (!entry.abort?.signal.aborted) setStatus(id, 'running');
        resolve(answer);
      },
      reject: () => {
        entry.question = undefined;
        reject(new Error('cancelled'));
      },
    };
    setStatus(id, 'waiting_answer');
    broadcast(id, frame);
  });
}

export function resolveQuestion(id: string, questionId: string, answer: string): boolean {
  const q = runtimes.get(id)?.question;
  if (!q || q.frame.questionId !== questionId) return false;
  q.resolve(answer);
  return true;
}

// ── Web ──────────────────────────────────────────────────────────────────────

const MAX_FETCH_CHARS = 20_000;

async function webFetch(url: string): Promise<string> {
  const verdict = await assessProviderUrl(url, { blockPrivate: true });
  if (!verdict.allowed) throw new Error(`Refused to fetch ${url}: ${verdict.reason ?? 'not allowed'}`);
  const res = await fetch(url, {
    redirect: 'manual',
    headers: { 'User-Agent': 'freellmapi-agent', Accept: 'text/html,text/plain,application/json,*/*;q=0.5' },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get('location');
    if (!location) throw new Error(`HTTP ${res.status} without a location`);
    return `[${url} redirects to ${new URL(location, url).toString()} — fetch that URL if you need it]`;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  const type = res.headers.get('content-type') ?? '';
  if (!/text|json|xml|javascript/.test(type)) throw new Error(`Not a text response (${type || 'unknown type'}).`);
  const raw = await res.text();
  const text = /html/.test(type) ? htmlToText(raw) : raw;
  return text.length > MAX_FETCH_CHARS ? `${text.slice(0, MAX_FETCH_CHARS)}\n[... ${text.length - MAX_FETCH_CHARS} more characters]` : text;
}

async function webSearch(query: string, maxResults: number): Promise<string> {
  const result = await runSearch(query, { maxResults, topic: 'general' });
  const lines = result.results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${(r.content ?? '').replace(/\s+/g, ' ').slice(0, 400)}`);
  return [result.answer ? `Answer: ${result.answer}\n` : '', lines.join('\n') || 'No results.'].join('');
}

function hasSearch(): boolean {
  try {
    return searchAvailable();
  } catch {
    return false;
  }
}

// ── @ mentions ───────────────────────────────────────────────────────────────

/**
 * Inlines the files a prompt mentions as `@path` (small ones in full, larger
 * ones as a pointer), after a marker the dashboard hides.
 */
export function expandMentions(prompt: string, worktree: string): string {
  if (!worktree) return prompt;
  const seen = new Set<string>();
  const blocks: string[] = [];
  for (const match of prompt.matchAll(/(?:^|\s)@([\w./\\-]+[\w])/g)) {
    const rel = match[1];
    if (seen.has(rel) || seen.size >= 10) continue;
    seen.add(rel);
    const where = resolveCommandCwd(worktree, '.');
    if (!where.ok) break;
    let full: string;
    try {
      full = path.resolve(worktree, rel);
      if (!full.startsWith(path.resolve(worktree)) || !statSync(full).isFile()) continue;
    } catch {
      continue;
    }
    try {
      const text = readFileSync(full, 'utf8');
      const lines = text.split('\n');
      blocks.push(
        lines.length <= MAX_INLINE_LINES
          ? `<file path="${rel}">\n${text}\n</file>`
          : `<file path="${rel}" lines="${lines.length}">(large file: read the parts you need with read_file)</file>`,
      );
    } catch {
      // unreadable: leave the mention as plain text
    }
  }
  return blocks.length ? `${prompt}${ATTACHED_MARKER}${blocks.join('\n\n')}` : prompt;
}

// ── Turns ────────────────────────────────────────────────────────────────────

function addUsage(usage: AgentSessionUsage, u: { prompt: number; completion: number; cached?: number; estimated?: boolean }): AgentSessionUsage {
  return {
    ...usage,
    promptTokens: usage.promptTokens + u.prompt,
    completionTokens: usage.completionTokens + u.completion,
    cachedTokens: usage.cachedTokens + (u.cached ?? 0),
    calls: usage.calls + 1,
    estimated: usage.estimated || !!u.estimated,
  };
}

interface LoopSetup {
  loop: AgentLoop;
  budget: number;
  guards: GuardrailSettings;
}

async function createLoop(
  session: AgentSessionRecord,
  entry: RuntimeEntry,
  hooks: { setTodos: (todos: TodoItem[]) => void },
): Promise<LoopSetup> {
  const { id, worktreePath } = session;
  const hasWorktree = Boolean(worktreePath);
  const { gatewayUrl, apiKey } = gatewayConfig();
  const budget = await contextBudget(session.model);
  const scope = scopeOf(session);
  const guards = getGuardrails(scope);
  let todos = session.todos;

  const sessionTools = createSessionTools({
    setTodos: (next) => {
      todos = next;
      hooks.setTodos(next);
    },
    remember: (key, text) => {
      upsertAgentMemory(scope, key, text, 'agent');
      broadcast(id, { type: 'memories', added: [{ key, text }] });
    },
    forget: (key) => deleteAgentMemory(scope, key) || deleteAgentMemory('global', key),
    ask: (question, options) => askQuestion(id, entry, question, options),
    webFetch,
    ...(hasSearch() ? { webSearch } : {}),
  });

  const tools: ToolDefinition[] = hasWorktree
    ? [
        ...createDefaultTools(),
        createSubagentTool({ gatewayUrl, apiKey, defaultModel: session.model, fetchImpl: gatewayFetch }),
        ...sessionTools,
      ]
    : sessionTools;

  const facts = await promptFacts(session);
  const memory = facts.memories?.length ? `\n\n# Memory\n${facts.memories.map((m) => `- ${m.key}: ${m.text}`).join('\n')}` : '';
  const systemPrompt = hasWorktree ? buildSystemPrompt(facts) : `${CHAT_GUIDE}${memory}\n\nToday's date: ${facts.date}`;

  const loop = new AgentLoop({
    gatewayUrl,
    apiKey,
    model: session.model,
    workspaceDir: hasWorktree ? worktreePath : '',
    systemPrompt,
    tools,
    maxIterations: maxSteps(),
    maxTokens: MAX_OUTPUT_TOKENS,
    timeoutMs: 180_000,
    requireApproval: new Set(['run_command']),
    needsApproval: (call) => hasWorktree && commandNeedsApproval(session, call),
    checkCall: (call) => (hasWorktree ? guardrailReason(session, guards, call) : null),
    maxTurnTokens: guards.turnTokenBudget,
    verify: verifyHook(session, entry, guards),
    approve: (call) => askApproval(session, entry, call),
    fetchImpl: gatewayFetch,
    contextBudget: budget,
    contextStart: session.contextStart,
    digest: session.digest,
    getTodos: () => todos,
    sessionId: id,
  });
  return { loop, budget, guards };
}

/**
 * Starts a turn in the background. Returns false when the session is already
 * busy. The caller has already checked that the session exists.
 */
export function startTurn(session: AgentSessionRecord, prompt: string, images: string[] = []): boolean {
  if (isBusy(session)) return false;
  const entry = entryFor(session.id);
  const abort = new AbortController();
  entry.abort = abort;
  setStatus(session.id, 'running');
  entry.done = runTurn(session, prompt, entry, abort, images)
    .catch((err) => {
      console.error('[agent] turn failed to finish:', err instanceof Error ? err.message : err);
      if (getAgentSession(session.id)) {
        broadcast(session.id, { type: 'error', message: err instanceof Error ? err.message : String(err) });
        setStatus(session.id, 'error');
      }
    })
    .finally(() => {
      if (entry.abort === abort) entry.abort = undefined;
    });
  return true;
}

async function runTurn(
  session: AgentSessionRecord,
  prompt: string,
  entry: RuntimeEntry,
  abort: AbortController,
  images: string[] = [],
): Promise<void> {
  const { id, worktreePath } = session;
  const hasWorktree = Boolean(worktreePath);
  const scope = scopeOf(session);
  let usage = { ...EMPTY_USAGE, ...session.usage };
  let compactions = session.compactions;

  const startedAt = Date.now();
  const usageBefore = { prompt: usage.promptTokens, completion: usage.completionTokens };
  const { loop, guards } = await createLoop(session, entry, {
    setTodos: (todos) => {
      if (getAgentSession(id)) updateAgentSession(id, { todos });
      broadcast(id, { type: 'todos', todos });
    },
  });

  // Change counts run one after another and finish before the turn's last status frame.
  let changes = Promise.resolve();
  // run_command calls by id, so their results can be counted per command.
  const calls = new Map<string, string>();
  loop.on('phase', (p) => broadcast(id, { type: 'phase', phase: p.phase, ...(p.detail ? { detail: p.detail } : {}) }));
  loop.on('reasoning_delta', (d) => broadcast(id, { type: 'reasoning_delta', text: d.text }));
  loop.on('message_delta', (d) => broadcast(id, { type: 'message_delta', text: d.text }));
  loop.on('verify', (v) => broadcast(id, { type: 'verify', ...v }));
  loop.on('guardrail', (g) => broadcast(id, { type: 'guardrail', callId: g.id, name: g.name, reason: g.reason }));
  loop.on('message', (m) =>
    broadcast(id, {
      type: 'message',
      role: m.role,
      content: m.content,
      ...(typeof m.ms === 'number' ? { ms: m.ms } : {}),
      ...(m.model ? { model: m.model } : {}),
      ...(m.reasoning ? { reasoning: m.reasoning } : {}),
    }),
  );
  loop.on('usage', (u) => {
    usage = addUsage(usage, u);
    broadcast(id, { type: 'usage', usage });
  });
  loop.on('context', (c) => {
    usage = { ...usage, contextTokens: c.tokens, contextBudget: c.budget };
    broadcast(id, { type: 'context', tokens: c.tokens, budget: c.budget });
  });
  loop.on('compaction', (c) => {
    compactions++;
    broadcast(id, { type: 'compaction', ...c });
  });
  loop.on('tool_call', (c) => broadcast(id, { type: 'tool_call', id: c.id, name: c.name, args: c.args }));
  loop.on('tool_result', (r) => {
    const output = r.result.output ?? r.result.error ?? '';
    broadcast(id, { type: 'tool_result', id: r.id, name: r.name, ok: r.result.success, output });
    if (r.name === 'run_command') {
      const data = r.result.data as { background?: boolean } | undefined;
      const command = calls.get(r.id);
      if (command && !data?.background && r.result.error !== 'The user denied this command.') {
        try {
          recordAgentCommand(scope, normalizeCommand(command), r.result.success);
        } catch {
          // statistics are best effort
        }
      }
    }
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
  loop.on('tool_call', (c) => {
    if (c.name === 'run_command' && typeof c.args.command === 'string') calls.set(c.id, c.args.command);
  });
  loop.on('error', () => {}); // the run result carries the error

  broadcast(id, { type: 'message', role: 'user', content: prompt, ...(images.length ? { images } : {}) });
  const fullPrompt = expandMentions(prompt, worktreePath);
  // The files as they are before this prompt, so a rewind can put them back.
  const checkpoint = hasWorktree ? await createCheckpoint(worktreePath, id) : null;
  const before = session.messages.length;
  let messages = session.messages;
  let contextStart = session.contextStart;
  let digest = session.digest;
  let failure: string | undefined;
  let paused = false;
  let iterations = 0;
  let changedFiles: string[] = [];
  let verified: TurnSummary['verify'];
  let blocked = 0;
  try {
    const result = await loop.run(fullPrompt, session.messages, abort.signal, {
      ...(images.length ? { images } : {}),
      ...(checkpoint ? { checkpoint } : {}),
    });
    messages = result.messages;
    contextStart = result.contextStart;
    digest = result.digest;
    iterations = result.iterations;
    changedFiles = result.changedFiles ?? [];
    verified = result.verify;
    blocked = result.blocked ?? 0;
    if (result.learnedBudget) setSetting(`${LEARNED_BUDGET_PREFIX}${session.model}`, String(result.learnedBudget));
    if (result.paused) paused = true;
    else if (!result.ok && !abort.signal.aborted) failure = result.error ?? 'The agent stopped unexpectedly.';
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  }
  await changes;

  entry.abort = undefined;
  if (!getAgentSession(id)) return; // deleted while running
  const touched = hasWorktree ? await protectedChanges(worktreePath, guards) : [];
  const summary: TurnSummary = {
    durationMs: Date.now() - startedAt,
    steps: iterations,
    promptTokens: usage.promptTokens - usageBefore.prompt,
    completionTokens: usage.completionTokens - usageBefore.completion,
    files: changedFiles,
    blocked,
    outcome: abort.signal.aborted ? 'cancelled' : failure ? 'error' : paused ? 'paused' : 'done',
    ...(verified ? { verify: verified } : {}),
    ...(touched.length ? { protectedTouched: touched } : {}),
  };
  if (messages.length > before) {
    const last = messages.length - 1;
    messages = [...messages.slice(0, last), { ...messages[last], summary }];
  }
  updateAgentSession(id, { messages, contextStart, digest, usage, compactions });
  broadcast(id, { type: 'turn_summary', summary });
  if (failure) broadcast(id, { type: 'error', message: failure });
  setStatus(id, failure ? 'error' : paused ? 'paused' : 'idle');

  if (hasWorktree && !abort.signal.aborted) void learnFromTurn(session, messages.slice(before), iterations);
}

/** Reflection after a turn: saves what the turn taught as "learned" memories. */
async function learnFromTurn(session: AgentSessionRecord, turn: AgentMessage[], iterations: number): Promise<void> {
  if (getSetting('agent_learning') === '0' || !shouldReflect(turn, iterations)) return;
  try {
    const { gatewayUrl, apiKey } = gatewayConfig();
    const scope = scopeOf(session);
    const existing = listAgentMemories(memoryScopes(session)).map((m) => `- ${m.key}: ${m.text}`);
    const lessons = await reflectOnTurn({ gatewayUrl, apiKey, model: session.model, turn, existingMemory: existing, fetchImpl: gatewayFetch });
    if (lessons.length === 0) return;
    for (const l of lessons) upsertAgentMemory(scope, l.key, l.text, 'learned');
    broadcast(session.id, { type: 'memories', added: lessons });
  } catch {
    // learning is best effort
  }
}

/** Folds older turns into the summary now, at the user's request. */
export async function compactSession(session: AgentSessionRecord, focus?: string): Promise<{ compacted: boolean; contextStart: number; digest: string }> {
  const entry = entryFor(session.id);
  const { loop } = await createLoop(session, entry, { setTodos: () => {} });
  const before = loop.estimateView(session.messages, session.contextStart, session.digest).tokens;
  const result = await loop.compactHistory(session.messages, session.contextStart, session.digest, focus);
  if (!result) return { compacted: false, contextStart: session.contextStart, digest: session.digest };
  const after = loop.estimateView(session.messages, result.contextStart, result.digest);
  updateAgentSession(session.id, {
    contextStart: result.contextStart,
    digest: result.digest,
    compactions: session.compactions + 1,
    usage: { ...session.usage, contextTokens: after.tokens, contextBudget: after.budget },
  });
  broadcast(session.id, { type: 'compaction', ...result, beforeTokens: before, afterTokens: after.tokens, auto: false });
  broadcast(session.id, { type: 'context', tokens: after.tokens, budget: after.budget });
  return { compacted: true, ...result };
}

/** Starts the model's view fresh after everything said so far. The history stays visible. */
export function clearSessionContext(session: AgentSessionRecord): AgentSessionRecord {
  const updated = updateAgentSession(session.id, { contextStart: session.messages.length, digest: '', todos: [] });
  broadcast(session.id, { type: 'todos', todos: [] });
  return updated;
}

/** Estimated tokens the next turn would send, and the budget. */
export async function sessionContext(session: AgentSessionRecord): Promise<{ tokens: number; budget: number }> {
  const entry = entryFor(session.id);
  const { loop } = await createLoop(session, entry, { setTodos: () => {} });
  return loop.estimateView(session.messages, session.contextStart, session.digest);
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
 * answers an open approval as denied and an open question as unanswered, and
 * waits up to `runtimeLimits.cancelWaitMs` for the turn to save its messages.
 * Returns whether the turn has ended. If it has not, the session stays busy (a
 * new prompt gets 409) until it does.
 */
export async function cancelTurn(id: string): Promise<boolean> {
  const entry = runtimes.get(id);
  if (entry?.abort) {
    entry.abort.abort();
    entry.pending?.resolve(false);
    entry.question?.reject();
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
 * Cancels any turn, stops its background commands, closes the session's event
 * streams and forgets it. Returns false, and changes nothing else, when the
 * turn did not stop in time.
 */
export async function disposeSession(id: string): Promise<boolean> {
  if (!(await cancelTurn(id))) return false;
  stopSessionJobs(id);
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
