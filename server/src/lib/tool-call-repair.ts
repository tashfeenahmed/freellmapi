// Close tool calls a client left without a result (Bug 3).
//
// When a user interrupts an agent while a tool is running, or the client dies
// mid-tool, the next request can carry an assistant turn whose `tool_calls`
// have no matching `tool` messages. Strict providers answer that with HTTP 400,
// and the fallback loop used to treat each of those 400s as a provider failure:
// a cooldown per model+key, and after three of them a bench on every key, for
// every agent sharing the gateway. Repairing the conversation before routing
// makes the request valid everywhere instead.

import type { ChatMessage } from '@freellmapi/shared/types.js';

/** Content of the synthetic result added for a tool call that never got one. */
export const INTERRUPTED_TOOL_RESULT = '{"error":"interrupted by user"}';

/**
 * Insert a synthetic tool result for every tool call that has none, right
 * after the turn's existing results. Pure: returns the input array itself
 * (repaired: 0) when nothing is missing, otherwise a new array; message
 * objects are never mutated.
 */
export function repairDanglingToolCalls(messages: ChatMessage[]): { messages: ChatMessage[]; repaired: number } {
  const out: ChatMessage[] = [];
  let repaired = 0;
  let i = 0;
  while (i < messages.length) {
    const message = messages[i]!;
    out.push(message);
    i++;
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls) || message.tool_calls.length === 0) continue;
    // The results that answer this turn are the tool messages directly after it.
    const answered = new Set<string>();
    while (i < messages.length && messages[i]!.role === 'tool') {
      const id = messages[i]!.tool_call_id;
      if (typeof id === 'string') answered.add(id);
      out.push(messages[i]!);
      i++;
    }
    for (const call of message.tool_calls) {
      const id = call?.id;
      if (typeof id !== 'string' || id === '' || answered.has(id)) continue;
      out.push({ role: 'tool', tool_call_id: id, content: INTERRUPTED_TOOL_RESULT });
      answered.add(id);
      repaired++;
    }
  }
  return repaired > 0 ? { messages: out, repaired } : { messages, repaired: 0 };
}
