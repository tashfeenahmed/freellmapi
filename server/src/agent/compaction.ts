// Turns a stretch of agent conversation into a structured summary, so a long
// task keeps its goal, decisions and progress after old turns leave the window.

import type { AgentMessage, TodoItem } from './types.js';

const SUMMARY_SYSTEM_PROMPT = `You write the working memory of a coding agent whose older conversation is about to be removed from its context window. The agent will continue the task using ONLY your summary plus its most recent turns, so anything you leave out is lost.

Write plain Markdown with exactly these sections, in this order. Be specific: file paths, function names, commands, error messages, numbers. No filler.

## Goal
What the user asked for, in their terms, including constraints and preferences they stated or corrected.

## Decisions
Choices made and the reason for each. Include approaches tried and rejected.

## Files
One line per file read or changed: path — what it contains or what was changed.

## Commands
Commands that mattered and their outcome (which build/test commands work in this repo, what failed and why).

## Progress
What is done, what is in progress, what remains.

## Open problems
Errors not yet solved, questions not yet answered.`;

/** Caps each message so one huge tool output cannot crowd the summarizer's own window. */
const PER_MESSAGE_CHARS = 6_000;
const TOTAL_CHARS = 400_000;

function renderMessage(m: AgentMessage): string {
  const body = m.content.length > PER_MESSAGE_CHARS
    ? `${m.content.slice(0, PER_MESSAGE_CHARS / 3)}\n[...]\n${m.content.slice(-PER_MESSAGE_CHARS * 2 / 3)}`
    : m.content;
  const calls = (m.tool_calls ?? [])
    .map((c) => `-> ${c.function.name}(${c.function.arguments.slice(0, 600)})`)
    .join('\n');
  const who = m.role === 'tool' ? `tool ${m.name ?? ''}`.trim() : m.role;
  return `### ${who}\n${[body, calls].filter(Boolean).join('\n')}`;
}

export function renderTodos(todos: TodoItem[]): string {
  if (todos.length === 0) return '';
  const mark = { done: '[x]', in_progress: '[>]', pending: '[ ]' } as const;
  return todos.map((t) => `${mark[t.status]} ${t.text}`).join('\n');
}

/** The user message asking for a summary of `messages`, merged with an earlier digest. */
export function buildSummaryRequest(
  messages: AgentMessage[],
  previousDigest: string,
  focus?: string,
): string {
  let transcript = messages.map(renderMessage).join('\n\n');
  if (transcript.length > TOTAL_CHARS) {
    transcript = `[...older part omitted...]\n${transcript.slice(-TOTAL_CHARS)}`;
  }
  return [
    previousDigest ? `An earlier summary of the work before this stretch:\n\n${previousDigest}\n\n---\n` : '',
    `The conversation stretch to summarize:\n\n${transcript}`,
    focus ? `\n\nThe user asked this summary to focus on: ${focus}` : '',
    '\n\nWrite the summary now, merging the earlier summary (if any) into it.',
  ].join('');
}

export interface SummarizeOptions {
  gatewayUrl: string;
  apiKey: string;
  model: string;
  messages: AgentMessage[];
  previousDigest: string;
  todos: TodoItem[];
  focus?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Asks the model for the digest. Throws on any failure; the caller falls back. */
export async function summarizeConversation(opts: SummarizeOptions): Promise<string> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const signals = [AbortSignal.timeout(opts.timeoutMs ?? 120_000)];
  if (opts.signal) signals.push(opts.signal);
  const res = await fetchImpl(`${opts.gatewayUrl.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.apiKey}` },
    body: JSON.stringify({
      model: opts.model,
      messages: [
        { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
        { role: 'user', content: buildSummaryRequest(opts.messages, opts.previousDigest, opts.focus) },
      ],
      temperature: 0.1,
      max_tokens: 4000,
      stream: false,
    }),
    signal: AbortSignal.any(signals),
  });
  if (!res.ok) throw new Error(`summary request failed: HTTP ${res.status}`);
  const json = (await res.json()) as { choices?: Array<{ message?: { content?: string | null } }> };
  let digest = (json.choices?.[0]?.message?.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  if (digest.length < 40) throw new Error('summary came back empty');
  const todos = renderTodos(opts.todos);
  if (todos) digest += `\n\n## Current plan\n${todos}`;
  return digest;
}

/**
 * A summary made without the model, used when the summary call fails: the
 * user's requests and the agent's final answers, newest kept first.
 */
export function fallbackDigest(messages: AgentMessage[], previousDigest: string, todos: TodoItem[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role === 'user' && !m.content.startsWith('[tool_result ')) lines.push(`- User: ${m.content.slice(0, 500)}`);
    else if (m.role === 'assistant' && m.content.trim() && !m.tool_calls?.length) lines.push(`- Agent: ${m.content.slice(0, 500)}`);
  }
  const parts = [
    previousDigest,
    '## Earlier steps (summary unavailable, key messages kept)',
    lines.slice(-30).join('\n') || '(no messages)',
  ];
  const plan = renderTodos(todos);
  if (plan) parts.push(`## Current plan\n${plan}`);
  return parts.filter(Boolean).join('\n\n');
}
