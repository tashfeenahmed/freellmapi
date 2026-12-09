import { describe, it, expect } from 'vitest';
import type { ChatMessage } from '@freellmapi/shared/types.js';
import { repairDanglingToolCalls, INTERRUPTED_TOOL_RESULT } from '../../lib/tool-call-repair.js';

const call = (id: string, name = 'Bash') => ({ id, type: 'function' as const, function: { name, arguments: '{}' } });

describe('repairDanglingToolCalls (Bug 3)', () => {
  it('adds a synthetic result for a tool call the user interrupted', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'run the tests' },
      { role: 'assistant', content: null as any, tool_calls: [call('call_a')] },
      { role: 'user', content: 'stop, do something else' },
    ];
    const { messages: out, repaired } = repairDanglingToolCalls(messages);
    expect(repaired).toBe(1);
    expect(out.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(out[2]).toEqual({ role: 'tool', tool_call_id: 'call_a', content: INTERRUPTED_TOOL_RESULT });
    expect(JSON.parse(out[2]!.content as string)).toEqual({ error: 'interrupted by user' });
  });

  it('fills only the missing ids, after the results that did arrive', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: '', tool_calls: [call('a'), call('b'), call('c')] },
      { role: 'tool', tool_call_id: 'b', content: 'ok b' },
    ];
    const { messages: out, repaired } = repairDanglingToolCalls(messages);
    expect(repaired).toBe(2);
    expect(out.slice(2).map(m => [m.role, m.tool_call_id])).toEqual([['tool', 'b'], ['tool', 'a'], ['tool', 'c']]);
  });

  it('repairs a conversation that ends on the dangling turn', () => {
    const { messages: out, repaired } = repairDanglingToolCalls([
      { role: 'user', content: 'x' },
      { role: 'assistant', content: '', tool_calls: [call('last')] },
    ]);
    expect(repaired).toBe(1);
    expect(out.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'last' });
  });

  it('returns the same array untouched when every call has a result', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: '', tool_calls: [call('a')] },
      { role: 'tool', tool_call_id: 'a', content: 'done' },
      { role: 'assistant', content: 'finished' },
    ];
    const result = repairDanglingToolCalls(messages);
    expect(result.repaired).toBe(0);
    expect(result.messages).toBe(messages);
  });

  it('is idempotent and never mutates the input', () => {
    const messages: ChatMessage[] = [
      { role: 'assistant', content: '', tool_calls: [call('a')] },
      { role: 'user', content: 'next' },
    ];
    const snapshot = JSON.stringify(messages);
    const once = repairDanglingToolCalls(messages);
    const twice = repairDanglingToolCalls(once.messages);
    expect(JSON.stringify(messages)).toBe(snapshot);
    expect(twice.repaired).toBe(0);
    expect(twice.messages).toBe(once.messages);
  });
});
