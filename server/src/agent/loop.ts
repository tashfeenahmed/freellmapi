// The agent loop: send the conversation to the gateway's `/chat/completions`,
// run whatever tools the reply asks for, feed the results back, and repeat
// until the model answers without calling a tool.

import { EventEmitter } from 'node:events';
import type {
  AgentLoopEvents,
  AgentLoopOptions,
  AgentMessage,
  AgentRunResult,
  OpenAIToolCall,
  ParsedToolCall,
  ToolContext,
  ToolResult,
} from './types.js';
import { createDefaultTools, ToolRegistry } from './tools.js';
import { formatOpenAITools, formatSystemPromptWithTools, parseToolCalls } from './parser.js';
import { ContextManager } from './context.js';
import { splitThinkTag, ThinkTagStreamFilter } from '../lib/think-tags.js';

export const DENIED_RESULT = 'The user denied this command.';
export const CANCELLED_RESULT = 'Cancelled by the user.';

/** Read-only tools with zero side effects on disk or workspace state that may run concurrently. */
const PARALLEL_READ_TOOLS = new Set([
  'read_file',
  'glob_search',
  'grep_search',
  'list_directory',
  'spawn_subagent',
]);

interface Completion {
  content: string;
  tool_calls?: OpenAIToolCall[];
  model?: string;
  reasoning?: string;
}

function toOpenAIToolCall(call: ParsedToolCall): OpenAIToolCall {
  return {
    id: call.id,
    type: 'function',
    function: { name: call.name, arguments: call.raw || JSON.stringify(call.arguments) },
  };
}

export class AgentLoop extends EventEmitter<AgentLoopEvents> {
  readonly toolRegistry: ToolRegistry;

  private readonly gatewayUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly workspaceDir: string;
  private readonly systemPrompt?: string;
  private readonly maxIterations: number;
  private readonly maxTokens: number;
  private readonly timeoutMs: number;
  private readonly approve?: (call: ParsedToolCall) => Promise<boolean>;
  private readonly requireApproval: Set<string>;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: AgentLoopOptions) {
    super();
    this.gatewayUrl = opts.gatewayUrl.replace(/\/+$/, '');
    this.apiKey = opts.apiKey;
    this.model = opts.model;
    this.workspaceDir = opts.workspaceDir;
    this.systemPrompt = opts.systemPrompt;
    this.maxIterations = opts.maxIterations ?? 25;
    this.maxTokens = opts.maxTokens ?? 8192;
    this.timeoutMs = opts.timeoutMs ?? 60000;
    this.approve = opts.approve;
    this.requireApproval = opts.requireApproval;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.toolRegistry = new ToolRegistry(opts.tools ?? createDefaultTools());
  }

  /**
   * Runs `prompt` on top of `history` (the prior conversation, without a
   * system prompt) until the model gives a final answer, `maxIterations` is
   * reached, the gateway fails, or `signal` aborts.
   */
  async run(prompt: string, history: AgentMessage[], signal?: AbortSignal): Promise<AgentRunResult> {
    const context = new ContextManager();
    context.setSystemPrompt(formatSystemPromptWithTools(this.toolRegistry.getAll(), this.systemPrompt));
    for (const message of history) context.addMessage({ ...message });
    context.addUserMessage(prompt);

    const toolContext: ToolContext = { workspaceDir: this.workspaceDir, signal };
    // Everything but the system prompt, so the caller can pass it back as `history`.
    const messages = () => context.getMessages().filter((m, i) => !(i === 0 && m.role === 'system'));
    const aborted = (iterations: number): AgentRunResult => ({
      ok: false,
      error: 'Agent run was aborted.',
      iterations,
      messages: messages(),
    });

    let iteration = 0;
    while (iteration < this.maxIterations) {
      if (signal?.aborted) return aborted(iteration);
      iteration++;

      let completion: Completion;
      try {
        this.emit('phase', { phase: 'thinking' });
        completion = await this.sendChatCompletion(context, signal);
      } catch (err: unknown) {
        if (signal?.aborted) return aborted(iteration);
        const error = err instanceof Error ? err : new Error(String(err));
        // An 'error' emit with no listener throws; the result already carries it.
        if (this.listenerCount('error') > 0) this.emit('error', error);
        return {
          ok: false,
          error: `Failed to communicate with LLM gateway: ${error.message}`,
          iterations: iteration,
          messages: messages(),
        };
      }

      const parsed = parseToolCalls(completion.content, completion.tool_calls);
      if (parsed.thought) {
        this.emit('message', {
          role: 'assistant',
          content: parsed.thought,
          ...(completion.model ? { model: completion.model } : {}),
          ...(completion.reasoning ? { reasoning: completion.reasoning } : {}),
        });
      }
      // Native calls go back as `tool_calls` + `role: 'tool'` results paired by id.
      // The ids come from the parsed calls, which fill in any id the gateway left
      // out. Text-dialect calls stay in the assistant text and their results go
      // back as one `user` message (see ContextManager.addTextToolResults).
      const native = Array.isArray(completion.tool_calls) && completion.tool_calls.length > 0;
      context.addAssistantMessage(
        completion.content,
        native ? parsed.toolCalls.map(toOpenAIToolCall) : undefined,
        { model: completion.model, reasoning: completion.reasoning },
      );

      if (parsed.toolCalls.length === 0) {
        this.emit('phase', { phase: 'responding' });
        const output = parsed.thought || completion.content || '(Completed)';
        this.emit('finish', { result: output, iterations: iteration });
        return { ok: true, output, iterations: iteration, messages: messages() };
      }

      const textResults: Array<{ id: string; name: string; output: string }> = [];
      for (const batch of this.partitionToolBatches(parsed.toolCalls)) {
        if (signal?.aborted) {
          for (const call of batch) {
            // Answer every call the cancel left unrun: a saved conversation whose
            // assistant tool_calls lack their results is refused by providers.
            if (native) context.addToolResult(call.id, call.name, CANCELLED_RESULT);
            else textResults.push({ id: call.id, name: call.name, output: CANCELLED_RESULT });
          }
          continue;
        }

        const phaseName = batch.some((c) => c.name === 'spawn_subagent') ? 'subagent' : 'tool';
        this.emit('phase', { phase: phaseName, detail: batch.map((c) => c.name).join(', ') });

        const results =
          batch.length > 1
            ? await this.runParallelBatch(batch, toolContext)
            : [await this.runSingleCall(batch[0], toolContext)];

        for (let i = 0; i < batch.length; i++) {
          const call = batch[i];
          const result = results[i];
          const output = result.output || result.error || (result.success ? 'Success' : 'Failed');
          if (native) context.addToolResult(call.id, call.name, output);
          else textResults.push({ id: call.id, name: call.name, output });
          this.emit('tool_result', { id: call.id, name: call.name, result });
        }
      }
      context.addTextToolResults(textResults);
    }

    if (signal?.aborted) return aborted(iteration);
    return {
      ok: false,
      error: `Reached maximum iterations limit (${this.maxIterations}) without finalizing.`,
      iterations: iteration,
      messages: messages(),
    };
  }

  private partitionToolBatches(calls: ParsedToolCall[]): ParsedToolCall[][] {
    const batches: ParsedToolCall[][] = [];
    let readBatch: ParsedToolCall[] = [];
    const flushRead = () => {
      if (readBatch.length > 0) {
        batches.push(readBatch);
        readBatch = [];
      }
    };
    for (const call of calls) {
      if (PARALLEL_READ_TOOLS.has(call.name) && !this.requireApproval.has(call.name)) {
        readBatch.push(call);
      } else {
        flushRead();
        batches.push([call]);
      }
    }
    flushRead();
    return batches;
  }

  private async runSingleCall(call: ParsedToolCall, toolContext: ToolContext): Promise<ToolResult> {
    this.emit('tool_call', { id: call.id, name: call.name, args: call.arguments });
    if (await this.isApproved(call)) {
      return this.toolRegistry.execute(call.name, call.arguments, toolContext);
    }
    return { success: false, error: DENIED_RESULT };
  }

  private async runParallelBatch(calls: ParsedToolCall[], toolContext: ToolContext): Promise<ToolResult[]> {
    for (const call of calls) {
      this.emit('tool_call', { id: call.id, name: call.name, args: call.arguments });
    }
    return Promise.all(calls.map((call) => this.toolRegistry.execute(call.name, call.arguments, toolContext)));
  }

  /** Tools outside `requireApproval` run without asking. A missing or throwing `approve` denies. */
  private async isApproved(call: ParsedToolCall): Promise<boolean> {
    if (!this.requireApproval.has(call.name)) return true;
    this.emit('approval_required', { id: call.id, name: call.name, args: call.arguments });
    if (!this.approve) return false;
    try {
      return (await this.approve(call)) === true;
    } catch {
      return false;
    }
  }

  private async sendChatCompletion(context: ContextManager, signal?: AbortSignal): Promise<Completion> {
    const tools = formatOpenAITools(this.toolRegistry.getAll());

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort);

    try {
      const response = await this.fetchImpl(`${this.gatewayUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          messages: context.getOpenAIMessages(),
          tools: tools.length > 0 ? tools : undefined,
          tool_choice: tools.length > 0 ? 'auto' : undefined,
          temperature: 0.2,
          max_tokens: this.maxTokens,
          stream: true,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`Gateway returned HTTP ${response.status}: ${await response.text()}`);
      }

      const routedVia = response.headers.get('x-routed-via')?.trim() || '';
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
      if (contentType.includes('text/event-stream') && response.body) {
        return await this.readStreamingCompletion(response.body, routedVia);
      }

      const json = (await response.json()) as {
        model?: string;
        choices?: Array<{
          message?: {
            content?: string | null;
            reasoning_content?: string | null;
            reasoning?: string | null;
            tool_calls?: OpenAIToolCall[];
          };
        }>;
      };
      const message = json.choices?.[0]?.message;
      if (!message) {
        throw new Error('Gateway response missing valid choices or message.');
      }
      const raw = message.content || '';
      const split = raw.includes('<think>') ? splitThinkTag(raw) : { content: raw, reasoning: '' };
      const explicitReasoning =
        typeof message.reasoning_content === 'string'
          ? message.reasoning_content
          : typeof message.reasoning === 'string'
            ? message.reasoning
            : '';
      const reasoning = [explicitReasoning, split.reasoning].filter(Boolean).join('\n').trim();
      const responseModel = typeof json.model === 'string' ? json.model.trim() : '';
      return {
        content: split.content,
        tool_calls: message.tool_calls,
        model: routedVia || responseModel || this.model,
        ...(reasoning ? { reasoning } : {}),
      };
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private async readStreamingCompletion(
    body: ReadableStream<Uint8Array>,
    routedVia: string,
  ): Promise<Completion> {
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8');
    const thinkFilter = new ThinkTagStreamFilter();
    const toolCallsByIndex = new Map<number, OpenAIToolCall>();

    let buffer = '';
    let responseModel = '';
    let cleanContent = '';
    let explicitReasoning = '';
    let thinkReasoning = '';
    let receivedFrame = false;

    const processBlock = (block: string) => {
      const dataLines = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart());
      if (dataLines.length === 0) return;
      const payload = dataLines.join('\n').trim();
      if (!payload || payload === '[DONE]') return;

      let chunk: {
        model?: string;
        choices?: Array<{
          delta?: {
            content?: string | null;
            reasoning_content?: string | null;
            reasoning?: string | null;
            tool_calls?: Array<{
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
        }>;
      };
      try {
        chunk = JSON.parse(payload);
      } catch {
        return;
      }

      receivedFrame = true;
      if (typeof chunk.model === 'string' && chunk.model.trim()) {
        responseModel = chunk.model.trim();
      }
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) return;

      const rDelta =
        typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string'
            ? delta.reasoning
            : '';
      if (rDelta) {
        explicitReasoning += rDelta;
        this.emit('reasoning_delta', { text: rDelta });
      }

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        const filtered = thinkFilter.push(delta.content);
        if (filtered.reasoning) {
          thinkReasoning += filtered.reasoning;
          this.emit('reasoning_delta', { text: filtered.reasoning });
        }
        if (filtered.content) {
          cleanContent += filtered.content;
          this.emit('message_delta', { text: filtered.content });
        }
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : 0;
          const cur = toolCallsByIndex.get(idx) ?? {
            id: '',
            type: 'function' as const,
            function: { name: '', arguments: '' },
          };
          if (typeof tc.id === 'string' && tc.id) cur.id = tc.id;
          if (typeof tc.function?.name === 'string') cur.function.name += tc.function.name;
          if (typeof tc.function?.arguments === 'string') cur.function.arguments += tc.function.arguments;
          toolCallsByIndex.set(idx, cur);
        }
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let sep = buffer.indexOf('\n\n');
        while (sep !== -1) {
          processBlock(buffer.slice(0, sep));
          buffer = buffer.slice(sep + 2);
          sep = buffer.indexOf('\n\n');
        }
      }
      buffer += decoder.decode().replace(/\r\n/g, '\n');
      if (buffer.trim()) {
        for (const block of buffer.split('\n\n')) {
          if (block.trim()) processBlock(block);
        }
      }
    } finally {
      reader.releaseLock();
    }

    if (!receivedFrame) {
      throw new Error('Gateway response missing valid choices or message.');
    }

    const tail = thinkFilter.flush();
    if (tail.reasoning) {
      thinkReasoning += tail.reasoning;
      this.emit('reasoning_delta', { text: tail.reasoning });
    }
    if (tail.content) {
      cleanContent += tail.content;
      this.emit('message_delta', { text: tail.content });
    }

    const toolCalls = Array.from(toolCallsByIndex.entries())
      .sort(([a], [b]) => a - b)
      .map(([, call]) => call);
    const reasoning = [explicitReasoning, thinkReasoning].filter(Boolean).join('\n').trim();
    return {
      content: cleanContent,
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      model: routedVia || responseModel || this.model,
      ...(reasoning ? { reasoning } : {}),
    };
  }
}
