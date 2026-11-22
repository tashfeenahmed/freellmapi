import { describe, it, expect } from 'vitest';

import {
  ContextManager,
  DEFAULT_MAX_TOKENS,
  DEFAULT_MAX_OUTPUT_CHARS,
  DEFAULT_SLIDING_WINDOW_SIZE,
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

describe('ContextManager', () => {
  it('has the documented default limits', () => {
    expect(DEFAULT_MAX_TOKENS).toBe(65536);
    expect(DEFAULT_MAX_OUTPUT_CHARS).toBe(24000);
    expect(DEFAULT_SLIDING_WINDOW_SIZE).toBe(50);
  });

  it('keeps a sliding window while preserving the system prompt and the first user message', () => {
    const cm = new ContextManager({ maxTokens: 500, slidingWindowSize: 6, preserveSystemPrompt: true });

    cm.setSystemPrompt('You are a helpful coding assistant.');
    cm.addUserMessage('Initial user task: build agent core');

    for (let i = 1; i <= 10; i++) {
      cm.addAssistantMessage(`Assistant response step ${i}`, [call(`call_${i}`)]);
      cm.addToolResult(`call_${i}`, 'run_command', `Output of step ${i}`);
    }

    const messages = cm.getMessages();
    expect(messages[0].role).toBe('system');
    expect(messages[0].content.startsWith('You are a helpful coding assistant.')).toBe(true);

    const userMsg = messages.find((m) => m.role === 'user');
    expect(userMsg?.content).toBe('Initial user task: build agent core');

    // The newest turn survives, the oldest is pruned.
    expect(messages[messages.length - 1].content).toBe('Output of step 10');
    expect(messages.some((m) => m.content === 'Assistant response step 1')).toBe(false);
    expect(messages.length).toBeLessThanOrEqual(6);

    // The gap is noted inside the leading system message, never as a mid-conversation system message.
    expect(messages[0].content).toContain('Earlier conversation steps were pruned');
    expect(messages.slice(1).some((m) => m.role === 'system')).toBe(false);

    expect(cm.getStats().estimatedTokens).toBeLessThan(600);
  });

  it('never leaves a tool result without the assistant tool_calls it answers', () => {
    const cm = new ContextManager({ slidingWindowSize: 7 });
    cm.setSystemPrompt('sys');
    cm.addUserMessage('task');

    // Each turn: one assistant message calling three tools, then three results.
    for (let turn = 1; turn <= 6; turn++) {
      const ids = [`t${turn}a`, `t${turn}b`, `t${turn}c`];
      cm.addAssistantMessage(`turn ${turn}`, ids.map(call));
      for (const id of ids) {
        cm.addToolResult(id, 'read_file', `result ${id}`);
        assertToolResultsPaired(cm.getOpenAIMessages());
      }
    }

    const messages = cm.getOpenAIMessages();
    expect(messages.map((m) => m.content)).toEqual([
      expect.stringContaining('sys'),
      'task',
      'turn 6',
      'result t6a',
      'result t6b',
      'result t6c',
    ]);
  });

  it('truncates an oversized tool result before storing it', () => {
    const cm = new ContextManager({ maxOutputChars: 100 });
    cm.addToolResult('call_1', 'read_file', 'Y'.repeat(500));
    const [msg] = cm.getMessages();
    expect(msg.role).toBe('tool');
    expect(msg.tool_call_id).toBe('call_1');
    expect(msg.content).toContain('Remaining 400 characters truncated');
    expect(cm.getStats().truncatedMessageCount).toBe(1);
  });

  it('emits OpenAI-shaped messages with tool metadata only where present', () => {
    const cm = new ContextManager();
    cm.setSystemPrompt('sys');
    cm.addUserMessage('hi');
    const toolCalls = [{ id: 'c1', type: 'function' as const, function: { name: 'read_file', arguments: '{}' } }];
    cm.addAssistantMessage('', toolCalls);
    cm.addToolResult('c1', 'read_file', 'ok');

    expect(cm.getOpenAIMessages()).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: '', tool_calls: toolCalls },
      { role: 'tool', content: 'ok', name: 'read_file', tool_call_id: 'c1' },
    ]);
  });
});

describe('truncateText and estimateTokens', () => {
  it('truncates oversized text with a notice', () => {
    const { text, truncated } = truncateText('X'.repeat(5000), 1000);
    expect(truncated).toBe(true);
    expect(text.length).toBeLessThan(1200);
    expect(text).toContain('Remaining 4000 characters truncated');
  });

  it('leaves short text alone', () => {
    expect(truncateText('short', 1000)).toEqual({ text: 'short', truncated: false });
  });

  it('estimates roughly 3.8 characters per token', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('a'.repeat(38))).toBe(10);
  });
});
