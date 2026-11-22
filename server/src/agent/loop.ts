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

export const DENIED_RESULT = 'The user denied this command.';
export const CANCELLED_RESULT = 'Cancelled by the user.';

interface Completion {
  content: string;
  tool_calls?: OpenAIToolCall[];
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
        this.emit('message', { role: 'assistant', content: parsed.thought });
      }
      // Native calls go back as `tool_calls` + `role: 'tool'` results paired by id.
      // The ids come from the parsed calls, which fill in any id the gateway left
      // out. Text-dialect calls stay in the assistant text and their results go
      // back as one `user` message (see ContextManager.addTextToolResults).
      const native = Array.isArray(completion.tool_calls) && completion.tool_calls.length > 0;
      context.addAssistantMessage(
        completion.content,
        native ? parsed.toolCalls.map(toOpenAIToolCall) : undefined,
      );

      if (parsed.toolCalls.length === 0) {
        const output = parsed.thought || completion.content || '(Completed)';
        this.emit('finish', { result: output, iterations: iteration });
        return { ok: true, output, iterations: iteration, messages: messages() };
      }

      const textResults: Array<{ id: string; name: string; output: string }> = [];
      for (const call of parsed.toolCalls) {
        if (signal?.aborted) {
          // Answer every call the cancel left unrun: a saved conversation whose
          // assistant tool_calls lack their results is refused by providers.
          if (native) context.addToolResult(call.id, call.name, CANCELLED_RESULT);
          else textResults.push({ id: call.id, name: call.name, output: CANCELLED_RESULT });
          continue;
        }

        this.emit('tool_call', { id: call.id, name: call.name, args: call.arguments });

        let result: ToolResult;
        if (await this.isApproved(call)) {
          result = await this.toolRegistry.execute(call.name, call.arguments, toolContext);
        } else {
          result = { success: false, error: DENIED_RESULT };
        }

        const output = result.output || result.error || (result.success ? 'Success' : 'Failed');
        if (native) context.addToolResult(call.id, call.name, output);
        else textResults.push({ id: call.id, name: call.name, output });
        this.emit('tool_result', { id: call.id, name: call.name, result });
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
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`Gateway returned HTTP ${response.status}: ${await response.text()}`);
      }

      const json = (await response.json()) as {
        choices?: Array<{ message?: { content?: string | null; tool_calls?: OpenAIToolCall[] } }>;
      };
      const message = json.choices?.[0]?.message;
      if (!message) {
        throw new Error('Gateway response missing valid choices or message.');
      }
      return { content: message.content || '', tool_calls: message.tool_calls };
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}
