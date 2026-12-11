import { describe, it, expect } from 'vitest';

import {
  ContextManager,
  DEFAULT_BUDGET_TOKENS,
  DEFAULT_MAX_OUTPUT_CHARS,
  SUMMARY_MARKER,
  estimateTokens,
  truncateText,
} from '../../agent/index.js';
import type { OpenAIChatMessage, OpenAIToolCall } from '../../agent/index.js';

function call(id: string): OpenAIToolCall {
  return { id, type: 'function', function: { name: 'read_file', arguments: '{}' } };
}

/** Every `tool` message must answer a `tool_calls` entry of the nearest preceding assistant message. */
function assertToolResultsPaired(messages: OpenAIChatMessage[]): void {
  let open = new Set<string>();
  for (const m of messages) {
    if (m.role === 'assistant') open = new Set((m.tool_calls ?? []).map((tc) => tc.id));
    else if (m.role === 'tool') expect(open.has(m.tool_call_id ?? '')).toBe(true);
    else open = new Set();
  }
}

/** A conversation of `turns` tool-using steps, each with a `size`-char result. */
function longRun(ctx: ContextManager, turns: number, size: number): void {
  ctx.setSystemPrompt('sys');
  ctx.addUserMessage('task');
  for (let i = 1; i <= turns; i++) {
    ctx.addAssistantMessage(`turn ${i}`, [call(`c${i}`)]);
    ctx.addToolResult(`c${i}`, 'read_file', `result ${i} `.padEnd(size, 'x'));
  }
}

describe('ContextManager', () => {
  it('has the documented defaults', () => {
    expect(DEFAULT_BUDGET_TOKENS).toBe(128_000);
    expect(DEFAULT_MAX_OUTPUT_CHARS).toBe(24_000);
  });

  it('never drops messages from the transcript, however long it gets', () => {
    const ctx = new ContextManager({ budgetTokens: 5_000 });
    longRun(ctx, 40, 2_000);
    expect(ctx.transcript()).toHaveLength(1 + 40 * 2);
    expect(ctx.transcript()[0].content).toBe('task');
  });

  it('leaves the view alone while it fits under the clearing threshold', () => {
    const ctx = new ContextManager({ budgetTokens: 100_000 });
    longRun(ctx, 10, 1_000);
    const view = ctx.getOpenAIMessages();
    expect(view).toHaveLength(1 + 1 + 20);
    expect(view.filter((m) => m.content.includes('cleared to save context'))).toHaveLength(0);
  });

  it('clears old tool output past the clearing threshold, but keeps the recent turns and every call', () => {
    const ctx = new ContextManager({ budgetTokens: 10_000, keepRecentTurns: 3 });
    longRun(ctx, 12, 3_000); // ~9.5k tokens of results: well past 70% of 10k
    const view = ctx.getOpenAIMessages();
    const tools = view.filter((m) => m.role === 'tool');
    expect(tools).toHaveLength(12);
    // The last 3 assistant turns keep their results in full; older ones are stubs.
    expect(tools.slice(-3).every((m) => m.content.startsWith('result'))).toBe(true);
    expect(tools.slice(0, 9).every((m) => m.content.includes('cleared to save context'))).toBe(true);
    // Calls stay paired with their (now stubbed) results.
    assertToolResultsPaired(view);
    expect(ctx.estimateViewTokens()).toBeLessThan(10_000 * 0.7);
  });

  it('cuts compactions at an assistant turn and shows the digest instead of the folded turns', () => {
    const ctx = new ContextManager({ budgetTokens: 4_000, keepTurnsOnCompact: 2 });
    longRun(ctx, 8, 2_000);
    expect(ctx.needsCompaction()).toBe(true);

    const cut = ctx.compactionCut();
    const all = ctx.transcript();
    expect(all[cut].role).toBe('assistant');
    expect(all[cut].content).toBe('turn 7');
    expect(ctx.messagesToCompact(cut)[0].content).toBe('task');

    ctx.applyCompaction('## Goal\nRead every file.', cut);
    const view = ctx.getOpenAIMessages();
    expect(view[0]).toMatchObject({ role: 'system', content: 'sys' });
    expect(view[1].role).toBe('user');
    expect(view[1].content.startsWith(SUMMARY_MARKER)).toBe(true);
    expect(view[1].content).toContain('Read every file.');
    // The first kept message is an assistant turn, so no acknowledgement is inserted.
    expect(view[2]).toMatchObject({ role: 'assistant', content: 'turn 7' });
    expect(view).toHaveLength(2 + 4);
    assertToolResultsPaired(view);
    // The transcript itself is untouched.
    expect(ctx.transcript()).toHaveLength(all.length);
    expect(ctx.needsCompaction()).toBe(false);
  });

  it('inserts an acknowledgement when the first kept message is from the user', () => {
    const ctx = new ContextManager();
    ctx.setSystemPrompt('sys');
    ctx.addUserMessage('a');
    ctx.addAssistantMessage('b');
    ctx.addUserMessage('c');
    ctx.restore(2, 'summary of a and b');
    const roles = ctx.getOpenAIMessages().map((m) => m.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'user']);
  });

  it('reports no cut when there is nothing older than the kept turns', () => {
    const ctx = new ContextManager({ keepTurnsOnCompact: 4 });
    longRun(ctx, 2, 100);
    expect(ctx.compactionCut()).toBe(-1);
  });

  it('clearView starts the model view after everything so far', () => {
    const ctx = new ContextManager();
    longRun(ctx, 3, 100);
    ctx.clearView();
    ctx.addUserMessage('fresh start');
    expect(ctx.getOpenAIMessages().map((m) => m.content)).toEqual(['sys', 'fresh start']);
  });

  it('isResultVisible tracks whether a result is still shown in full', () => {
    const ctx = new ContextManager({ budgetTokens: 10_000, keepRecentTurns: 3 });
    longRun(ctx, 12, 3_000);
    const all = ctx.transcript();
    const firstResult = all.findIndex((m) => m.role === 'tool');
    const lastResult = all.length - 1;
    expect(ctx.isResultVisible(firstResult)).toBe(false);
    expect(ctx.isResultVisible(lastResult)).toBe(true);
  });

  it('truncates an oversized tool result before storing it, keeping head and tail', () => {
    const ctx = new ContextManager({ maxOutputChars: 1_000 });
    ctx.addToolResult('c1', 'run_command', `HEAD${'x'.repeat(5_000)}TAIL`);
    const stored = ctx.transcript()[0].content;
    expect(stored.startsWith('HEAD')).toBe(true);
    expect(stored.endsWith('TAIL')).toBe(true);
    expect(stored).toContain('characters cut from the middle');
    expect(stored.length).toBeLessThan(1_200);
  });
});

describe('truncateText and estimateTokens', () => {
  it('leaves short text alone', () => {
    expect(truncateText('short', 100)).toEqual({ text: 'short', truncated: false });
  });

  it('estimates roughly 3.8 characters per token', () => {
    expect(estimateTokens('x'.repeat(38))).toBe(10);
    expect(estimateTokens('')).toBe(0);
  });
});
