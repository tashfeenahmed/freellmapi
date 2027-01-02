// Conversation window for one agent run.
//
// The manager keeps the WHOLE transcript (every message the session ever had)
// and builds a smaller "model view" from it for each gateway call:
//
//   system prompt
//   [conversation summary]  (the digest of everything before `contextStart`)
//   transcript[contextStart..]
//
// Two stages keep the view inside the model's budget, cheapest first:
//   1. clearing: once the view passes `clearAt` of the budget, the output of
//      tool calls older than the last `keepRecentTurns` assistant turns is
//      replaced by a one-line stub (the call itself stays visible);
//   2. compaction: once the view still passes `compactAt`, the loop asks the
//      model for a digest of the older turns and moves `contextStart` forward
//      (see compaction.ts). This file only decides where to cut.

import type {
  AgentMessage,
  ContextConfig,
  ContextStats,
  OpenAIToolCall,
} from './types.js';

export const DEFAULT_BUDGET_TOKENS = 128_000;
export const DEFAULT_MAX_OUTPUT_CHARS = 24_000;
export const DEFAULT_CLEAR_AT = 0.7;
export const DEFAULT_COMPACT_AT = 0.8;
export const DEFAULT_KEEP_RECENT_TURNS = 6;
export const DEFAULT_KEEP_TURNS_ON_COMPACT = 4;

/** Results shorter than this are not worth replacing with a stub. */
const MIN_CLEARABLE_CHARS = 400;
export const SUMMARY_MARKER = '[Conversation summary]';
const SUMMARY_ACK = 'Understood. I have the summary of the earlier work and will continue from it.';

/** Rough token estimate (~3.8 characters per token). */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.8);
}

const IMAGE_TOKENS = 1_000;

export function estimateMessageTokens(message: AgentMessage): number {
  let chars = message.content ? message.content.length : 0;
  if (message.tool_calls) {
    for (const tc of message.tool_calls) {
      chars += tc.function.name.length;
      chars += tc.function.arguments.length;
    }
  }
  // An image costs roughly what a mid-sized picture does at most vision models.
  const images = message.images ? message.images.length * IMAGE_TOKENS : 0;
  return Math.ceil(chars / 3.8) + 4 + images; // per-message formatting overhead
}

/**
 * Keeps the head and the tail of an oversized text. Errors and summaries are
 * usually at the end of a tool's output, so the tail gets the larger share.
 */
export function truncateText(text: string, maxChars: number = DEFAULT_MAX_OUTPUT_CHARS): {
  text: string;
  truncated: boolean;
} {
  if (!text || text.length <= maxChars) {
    return { text: text || '', truncated: false };
  }
  const head = Math.floor(maxChars * 0.3);
  const tail = maxChars - head;
  const removed = text.length - head - tail;
  return {
    text: `${text.slice(0, head)}\n\n[... ${removed} characters cut from the middle to save context ...]\n\n${text.slice(text.length - tail)}`,
    truncated: true,
  };
}

export type OpenAIContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface OpenAIChatMessage {
  role: string;
  content: string | OpenAIContentPart[];
  name?: string;
  tool_call_id?: string;
  tool_calls?: OpenAIToolCall[];
}

/** A tool result message: native `role: 'tool'` or a text-dialect results block. */
export function isToolResultMessage(m: AgentMessage): boolean {
  return m.role === 'tool' || (m.role === 'user' && m.content.startsWith('[tool_result '));
}

function clearedStub(m: AgentMessage): string {
  const lines = m.content.split('\n').length;
  const what = m.role === 'tool' ? `${m.name ?? 'tool'} output` : 'tool output';
  return `[${what} (${lines} lines) cleared to save context. Run the tool again if you need it.]`;
}

export class ContextManager {
  /** The whole conversation; index 0 is the system prompt once set. */
  private messages: AgentMessage[] = [];
  private config: Required<ContextConfig>;
  private truncatedCount = 0;
  /** Index into `transcript()` of the first message the model still sees. */
  contextStart = 0;
  /** Summary of `transcript()[0..contextStart)`. */
  digest = '';

  constructor(config: ContextConfig = {}) {
    this.config = {
      budgetTokens: config.budgetTokens ?? DEFAULT_BUDGET_TOKENS,
      maxOutputChars: config.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
      clearAt: config.clearAt ?? DEFAULT_CLEAR_AT,
      compactAt: config.compactAt ?? DEFAULT_COMPACT_AT,
      keepRecentTurns: config.keepRecentTurns ?? DEFAULT_KEEP_RECENT_TURNS,
      keepTurnsOnCompact: config.keepTurnsOnCompact ?? DEFAULT_KEEP_TURNS_ON_COMPACT,
    };
  }

  get budgetTokens(): number {
    return this.config.budgetTokens;
  }

  /** Lowers (or raises) the budget, e.g. after a provider refused the request as too long. */
  setBudget(tokens: number): void {
    this.config.budgetTokens = Math.max(4_000, Math.floor(tokens));
  }

  setSystemPrompt(content: string): void {
    if (this.messages.length > 0 && this.messages[0].role === 'system') {
      this.messages[0].content = content;
    } else {
      this.messages.unshift({ role: 'system', content, timestamp: Date.now() });
    }
  }

  /** Restores where the model view starts, clamped to the transcript. */
  restore(contextStart: number, digest: string): void {
    this.contextStart = Math.max(0, Math.min(contextStart, this.transcript().length));
    this.digest = digest;
  }

  addUserMessage(content: string, extra: { images?: string[]; checkpoint?: string } = {}): void {
    this.addMessage({
      role: 'user',
      content,
      timestamp: Date.now(),
      ...(extra.images?.length ? { images: extra.images } : {}),
      ...(extra.checkpoint ? { checkpoint: extra.checkpoint } : {}),
    });
  }

  addAssistantMessage(
    content: string,
    tool_calls?: OpenAIToolCall[],
    meta?: { model?: string; reasoning?: string; ms?: number },
  ): void {
    this.addMessage({
      role: 'assistant',
      content: content || '',
      tool_calls: tool_calls && tool_calls.length > 0 ? tool_calls : undefined,
      ...(meta?.model ? { model: meta.model } : {}),
      ...(meta?.reasoning ? { reasoning: meta.reasoning } : {}),
      ...(typeof meta?.ms === 'number' ? { ms: meta.ms } : {}),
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
  }

  /** Everything, system prompt included. */
  getMessages(): AgentMessage[] {
    return [...this.messages];
  }

  /** Everything except the system prompt: what the session saves. */
  transcript(): AgentMessage[] {
    return this.messages[0]?.role === 'system' ? this.messages.slice(1) : [...this.messages];
  }

  private systemMessage(): AgentMessage | undefined {
    return this.messages[0]?.role === 'system' ? this.messages[0] : undefined;
  }

  /** The digest as a user/assistant pair, so no provider sees a mid-conversation system message. */
  private digestMessages(firstVisible: AgentMessage | undefined): AgentMessage[] {
    if (!this.digest) return [];
    const pair: AgentMessage[] = [{ role: 'user', content: `${SUMMARY_MARKER}\n${this.digest}` }];
    // Two user messages in a row are refused by some providers; an assistant
    // message right after the summary is fine either way.
    if (!firstVisible || firstVisible.role === 'user' || firstVisible.role === 'tool') {
      pair.push({ role: 'assistant', content: SUMMARY_ACK });
    }
    return pair;
  }

  /** Absolute transcript index of the first message of each of the last `n` assistant turns. */
  private recentTurnBoundary(visible: AgentMessage[], n: number): number {
    let seen = 0;
    for (let i = visible.length - 1; i >= 0; i--) {
      if (visible[i].role === 'assistant') {
        seen++;
        if (seen >= n) return i;
      }
    }
    return 0;
  }

  private rawViewTokens(visible: AgentMessage[]): number {
    const sys = this.systemMessage();
    return (
      (sys ? estimateMessageTokens(sys) : 0) +
      this.digestMessages(visible[0]).reduce((t, m) => t + estimateMessageTokens(m), 0) +
      visible.reduce((t, m) => t + estimateMessageTokens(m), 0)
    );
  }

  /**
   * The messages sent to the model: system prompt, digest, and the visible
   * transcript, with old tool output cleared when the view is over `clearAt`.
   */
  viewMessages(): AgentMessage[] {
    const visible = this.transcript().slice(this.contextStart);
    const sys = this.systemMessage();
    let shown = visible;
    if (this.rawViewTokens(visible) > this.config.budgetTokens * this.config.clearAt) {
      const boundary = this.recentTurnBoundary(visible, this.config.keepRecentTurns);
      shown = visible.map((m, i) =>
        i < boundary && isToolResultMessage(m) && m.content.length > MIN_CLEARABLE_CHARS
          ? { ...m, content: clearedStub(m) }
          : m,
      );
    }
    return [...(sys ? [sys] : []), ...this.digestMessages(visible[0]), ...shown];
  }

  /** Whether the tool result at absolute transcript `index` is still shown in full. */
  isResultVisible(index: number): boolean {
    if (index < this.contextStart) return false;
    const visible = this.transcript().slice(this.contextStart);
    const local = index - this.contextStart;
    if (local < 0 || local >= visible.length) return false;
    if (this.rawViewTokens(visible) <= this.config.budgetTokens * this.config.clearAt) return true;
    return local >= this.recentTurnBoundary(visible, this.config.keepRecentTurns);
  }

  estimateViewTokens(): number {
    return this.viewMessages().reduce((t, m) => t + estimateMessageTokens(m), 0);
  }

  needsCompaction(): boolean {
    return this.estimateViewTokens() > this.config.budgetTokens * this.config.compactAt;
  }

  /**
   * Where a compaction would cut: the absolute transcript index of the first
   * message to keep, the start of the `keepTurns`-th last assistant turn, or -1
   * when there is nothing older than that to summarize. Cutting at an
   * assistant message never separates tool results from their call.
   */
  compactionCut(keepTurns = this.config.keepTurnsOnCompact): number {
    const all = this.transcript();
    let seen = 0;
    for (let i = all.length - 1; i > this.contextStart; i--) {
      if (all[i].role === 'assistant') {
        seen++;
        if (seen >= keepTurns) return i;
      }
    }
    return -1;
  }

  /** The messages a compaction at `cut` would fold into the digest. */
  messagesToCompact(cut: number): AgentMessage[] {
    return this.transcript().slice(this.contextStart, cut);
  }

  applyCompaction(digest: string, cut: number): void {
    this.digest = digest.trim();
    this.contextStart = cut;
  }

  /** Starts the model view after everything said so far, with no summary. */
  clearView(): void {
    this.contextStart = this.transcript().length;
    this.digest = '';
  }

  /** Messages in `/chat/completions` shape, without empty optional fields. */
  getOpenAIMessages(): OpenAIChatMessage[] {
    return this.viewMessages().map((m) => {
      const msg: OpenAIChatMessage = {
        role: m.role,
        content: m.images?.length
          ? [{ type: 'text', text: m.content || '' }, ...m.images.map((url) => ({ type: 'image_url' as const, image_url: { url } }))]
          : m.content || '',
      };
      if (m.name) msg.name = m.name;
      if (m.tool_call_id) msg.tool_call_id = m.tool_call_id;
      if (m.tool_calls && m.tool_calls.length > 0) msg.tool_calls = m.tool_calls;
      return msg;
    });
  }

  estimateTotalTokens(): number {
    return this.messages.reduce((total, msg) => total + estimateMessageTokens(msg), 0);
  }

  getStats(): ContextStats {
    return {
      messageCount: this.messages.length,
      estimatedTokens: this.estimateViewTokens(),
      truncatedMessageCount: this.truncatedCount,
      budgetTokens: this.config.budgetTokens,
      contextStart: this.contextStart,
    };
  }

  clear(): void {
    this.messages = [];
    this.truncatedCount = 0;
    this.contextStart = 0;
    this.digest = '';
  }
}
