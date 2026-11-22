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

  addAssistantMessage(content: string, tool_calls?: OpenAIToolCall[]): void {
    this.addMessage({
      role: 'assistant',
      content: content || '',
      tool_calls: tool_calls && tool_calls.length > 0 ? tool_calls : undefined,
      timestamp: Date.now(),
    });
  }

  addToolResult(toolCallId: string, toolName: string, output: string): void {
    const { text, truncated } = truncateText(output, this.config.maxOutputChars);
    if (truncated) this.truncatedCount++;
    this.addMessage({
      role: 'tool',
      name: toolName,
      tool_call_id: toolCallId,
      content: text,
      timestamp: Date.now(),
    });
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
   * Drops the oldest messages after the protected prefix (system prompt and
   * first user message) until the window fits, then marks the gap once.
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

    while (
      (this.estimateTotalTokens() > maxTokens || this.messages.length > maxCount) &&
      this.messages.length > protectedCount + 2
    ) {
      const removed = this.messages.splice(protectedCount, 1)[0];
      if (removed) this.truncatedCount++;
    }

    const hasNotice = this.messages.some((m) => m.content && m.content.includes(PRUNE_NOTICE));
    if (!hasNotice && this.messages.length > protectedCount) {
      this.messages.splice(protectedCount, 0, {
        role: 'system',
        content: PRUNE_NOTICE,
        timestamp: Date.now(),
      });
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
