// Conversation window for one agent run: holds the messages sent to the
// gateway, truncates large tool output and prunes the oldest middle turns when
// the window grows past its token or message budget.

import type {
  AgentMessage,
  ContextConfig,
  ContextStats,
  OpenAIToolCall,
} from './types.js';

export const DEFAULT_MAX_TOKENS = 65536;
export const DEFAULT_MAX_OUTPUT_CHARS = 24000;
export const DEFAULT_SLIDING_WINDOW_SIZE = 50;

const PRUNE_NOTICE = '[System note: Earlier conversation steps were pruned to stay within model token limit]';

/** Rough token estimate (~3.8 characters per token). */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.8);
}

export function estimateMessageTokens(message: AgentMessage): number {
  let chars = message.content ? message.content.length : 0;
  if (message.tool_calls) {
    for (const tc of message.tool_calls) {
      chars += tc.function.name.length;
      chars += tc.function.arguments.length;
    }
  }
  return Math.ceil(chars / 3.8) + 4; // per-message formatting overhead
}

export function truncateText(text: string, maxChars: number = DEFAULT_MAX_OUTPUT_CHARS): {
  text: string;
  truncated: boolean;
} {
  if (!text || text.length <= maxChars) {
    return { text: text || '', truncated: false };
  }
  const remaining = text.length - maxChars;
  return {
    text: `${text.slice(0, maxChars)}\n\n[... Remaining ${remaining} characters truncated to conserve context window]`,
    truncated: true,
  };
}

export interface OpenAIChatMessage {
  role: string;
  content: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: OpenAIToolCall[];
}

export class ContextManager {
  private messages: AgentMessage[] = [];
  private config: Required<ContextConfig>;
  private truncatedCount = 0;

  constructor(config: ContextConfig = {}) {
    this.config = {
      maxTokens: config.maxTokens ?? DEFAULT_MAX_TOKENS,
      maxOutputChars: config.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
      slidingWindowSize: config.slidingWindowSize ?? DEFAULT_SLIDING_WINDOW_SIZE,
      preserveSystemPrompt: config.preserveSystemPrompt ?? true,
    };
  }

  setSystemPrompt(content: string): void {
    if (this.messages.length > 0 && this.messages[0].role === 'system') {
      this.messages[0].content = content;
    } else {
      this.messages.unshift({ role: 'system', content, timestamp: Date.now() });
    }
  }

  addUserMessage(content: string): void {
    this.addMessage({ role: 'user', content, timestamp: Date.now() });
  }

  addAssistantMessage(
    content: string,
    tool_calls?: OpenAIToolCall[],
    meta?: { model?: string; reasoning?: string },
  ): void {
    this.addMessage({
      role: 'assistant',
      content: content || '',
      tool_calls: tool_calls && tool_calls.length > 0 ? tool_calls : undefined,
      ...(meta?.model ? { model: meta.model } : {}),
      ...(meta?.reasoning ? { reasoning: meta.reasoning } : {}),
      timestamp: Date.now(),
    });
  }

  /** A native tool result: `role: 'tool'`, paired with the assistant's `tool_calls` by id. */
  addToolResult(toolCallId: string, toolName: string, output: string): void {
    this.addMessage({
      role: 'tool',
      name: toolName,
      tool_call_id: toolCallId,
      content: this.truncateOutput(output),
      timestamp: Date.now(),
    });
  }

  /**
   * Results of calls made in the `<tool_call>` text dialect. They go back as
   * one `user` message, because the assistant turn carries no `tool_calls` to
   * pair `role: 'tool'` messages with, and models without function calling are
   * often served by upstreams that refuse `role: 'tool'` outright.
   */
  addTextToolResults(results: Array<{ id: string; name: string; output: string }>): void {
    if (results.length === 0) return;
    const content = results
      .map((r) => `[tool_result name=${r.name} id=${r.id}]\n${this.truncateOutput(r.output)}`)
      .join('\n\n');
    this.addMessage({ role: 'user', content, timestamp: Date.now() });
  }

  private truncateOutput(output: string): string {
    const { text, truncated } = truncateText(output, this.config.maxOutputChars);
    if (truncated) this.truncatedCount++;
    return text;
  }

  addMessage(message: AgentMessage): void {
    this.messages.push(message);
    this.pruneIfNeeded();
  }

  getMessages(): AgentMessage[] {
    return [...this.messages];
  }

  /** Messages in `/chat/completions` shape, without empty optional fields. */
  getOpenAIMessages(): OpenAIChatMessage[] {
    return this.messages.map((m) => {
      const msg: OpenAIChatMessage = { role: m.role, content: m.content || '' };
      if (m.name) msg.name = m.name;
      if (m.tool_call_id) msg.tool_call_id = m.tool_call_id;
      if (m.tool_calls && m.tool_calls.length > 0) msg.tool_calls = m.tool_calls;
      return msg;
    });
  }

  estimateTotalTokens(): number {
    return this.messages.reduce((total, msg) => total + estimateMessageTokens(msg), 0);
  }

  /**
   * Drops the oldest turns after the protected prefix (system prompt and first
   * user message) until the window fits. An assistant message is dropped
   * together with the `tool` results that answer it, so no tool result is left
   * without its `tool_calls`, and the newest turn is never dropped. The gap is
   * noted once, in the leading system message: some providers refuse a
   * `system` message in the middle of a conversation.
   */
  private pruneIfNeeded(): void {
    const { maxTokens, slidingWindowSize: maxCount } = this.config;
    if (this.estimateTotalTokens() <= maxTokens && this.messages.length <= maxCount) {
      return;
    }

    let preserveStartIndex = 0;
    if (this.config.preserveSystemPrompt && this.messages.length > 0 && this.messages[0].role === 'system') {
      preserveStartIndex = 1;
    }

    let initialPromptIndex = -1;
    for (let i = preserveStartIndex; i < this.messages.length; i++) {
      if (this.messages[i].role === 'user') {
        initialPromptIndex = i;
        break;
      }
    }

    const protectedCount = initialPromptIndex !== -1 ? initialPromptIndex + 1 : preserveStartIndex;

    let pruned = false;
    while (
      (this.estimateTotalTokens() > maxTokens || this.messages.length > maxCount) &&
      this.messages.length > protectedCount + 2
    ) {
      // One unit: the message plus any `tool` results that directly follow it.
      let end = protectedCount + 1;
      while (end < this.messages.length && this.messages[end].role === 'tool') end++;
      if (end >= this.messages.length) break; // that would drop the newest turn
      this.truncatedCount += end - protectedCount;
      this.messages.splice(protectedCount, end - protectedCount);
      pruned = true;
    }

    const head = this.messages[0];
    if (pruned && head?.role === 'system' && !head.content.includes(PRUNE_NOTICE)) {
      head.content = `${head.content}\n\n${PRUNE_NOTICE}`;
    }
  }

  getStats(): ContextStats {
    return {
      messageCount: this.messages.length,
      estimatedTokens: this.estimateTotalTokens(),
      truncatedMessageCount: this.truncatedCount,
    };
  }

  clear(): void {
    this.messages = [];
    this.truncatedCount = 0;
  }
}
