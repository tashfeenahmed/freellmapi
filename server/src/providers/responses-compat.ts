import type { ChatCompletionChunk, ChatCompletionResponse, ChatMessage, ChatToolCall, Platform } from '@freellmapi/shared/types.js';
import { BaseProvider, providerHttpError, type CompletionOptions, type KeyValidationResult } from './base.js';
import { contentToString } from '../lib/content.js';
import { bearerAuthHeader } from '../lib/credential.js';
import { resolveMaxTokens } from '../lib/sampling-params.js';
import { recordQuotaObservationsFromResponse, type QuotaObservationContext } from '../services/provider-quota.js';

interface ResponseItem {
  id?: string;
  type?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: { type?: string; text?: string; refusal?: string }[];
  summary?: { text?: string }[];
}

interface ResponsesResult {
  id?: string;
  created_at?: number;
  status?: string;
  output?: ResponseItem[];
  error?: { message?: string } | null;
  incomplete_details?: { reason?: string } | null;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    input_tokens_details?: { cached_tokens?: number };
    output_tokens_details?: { reasoning_tokens?: number };
  };
}

interface ResponsesEvent {
  type?: string;
  response?: ResponsesResult;
  item?: ResponseItem;
  output_index?: number;
  delta?: string;
  message?: string;
}

interface ToolDelta {
  index: number;
  id?: string;
  type?: 'function';
  function: { name?: string; arguments: string };
}

/** JarvisAI's gateway serves Responses only; a root/base URL is not sufficient
 * evidence to switch any other custom provider's wire protocol. */
export function isJarvisAIEndpoint(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === 'jarvisai.to';
  } catch {
    return false;
  }
}

export class ResponsesCompatProvider extends BaseProvider {
  readonly platform: Platform;
  readonly name: string;

  constructor(private readonly config: {
    platform: Platform;
    name: string;
    baseUrl: string;
    timeoutMs: number;
    extraHeaders?: Record<string, string>;
  }) {
    super();
    this.platform = config.platform;
    this.name = config.name;
  }

  override get apiBaseUrl(): string { return this.config.baseUrl; }

  private error(message: string, status = 502): Error {
    return Object.assign(new Error(`${this.name} ${message}`), { status });
  }

  private headers(apiKey: string): Record<string, string> {
    return { ...bearerAuthHeader(apiKey), 'Content-Type': 'application/json', Accept: 'text/event-stream', ...this.config.extraHeaders };
  }

  private body(messages: ChatMessage[], modelId: string, options?: CompletionOptions): Record<string, unknown> {
    if (options?.stop?.length) throw this.error('Responses API does not support stop sequences', 422);
    const instructions: string[] = [];
    const input: Record<string, unknown>[] = [];
    for (const message of messages) {
      if (message.role === 'system') {
        if (Array.isArray(message.content) && message.content.some(part => typeof part !== 'string' && typeof part.text !== 'string')) {
          throw this.error('Responses instructions must contain text only', 422);
        }
        instructions.push(contentToString(message.content));
        continue;
      }
      if (message.role === 'tool') {
        if (!message.tool_call_id) throw this.error('tool messages require tool_call_id', 422);
        if (Array.isArray(message.content) && message.content.some(part => typeof part !== 'string' && typeof part.text !== 'string')) {
          throw this.error('Responses tool outputs must contain text only', 422);
        }
        input.push({ type: 'function_call_output', call_id: message.tool_call_id, output: contentToString(message.content) });
        continue;
      }
      const parts = Array.isArray(message.content) ? message.content : message.content == null ? [] : [message.content];
      const content = parts.map(part => {
        if (typeof part === 'string' || typeof part.text === 'string') {
          return { type: message.role === 'assistant' ? 'output_text' : 'input_text', text: typeof part === 'string' ? part : part.text };
        }
        if (part.type === 'image_url' && message.role === 'user') {
          const image = part.image_url as { url?: string; detail?: string } | undefined;
          if (typeof image?.url === 'string') return { type: 'input_image', image_url: image.url, ...(image.detail ? { detail: image.detail } : {}) };
        }
        throw this.error(`unsupported Responses content block: ${part.type ?? 'unknown'}`, 422);
      });
      if (content.length) input.push({ role: message.role, content });
      for (const call of message.tool_calls ?? []) {
        input.push({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments });
      }
    }
    // Codex-style upstreams require streaming even for a non-streaming caller.
    const body: Record<string, unknown> = { model: modelId, instructions: instructions.join('\n\n'), input, stream: true, store: false };
    const maxOutput = resolveMaxTokens(this.platform, options?.max_tokens, options?.contextBudget);
    if (maxOutput !== undefined) body.max_output_tokens = maxOutput;
    if (options?.temperature !== undefined) body.temperature = options.temperature;
    if (options?.top_p !== undefined) body.top_p = options.top_p;
    if (options?.reasoning_effort) body.reasoning = { effort: options.reasoning_effort };
    if (options?.tools) body.tools = options.tools.map(tool => ({ type: 'function', ...tool.function }));
    if (options?.tool_choice) body.tool_choice = typeof options.tool_choice === 'string'
      ? options.tool_choice : { type: 'function', name: options.tool_choice.function.name };
    if (options?.parallel_tool_calls !== undefined) body.parallel_tool_calls = options.parallel_tool_calls;
    const format = options?.response_format;
    if (format) body.text = { format: format.type === 'json_schema' ? { type: 'json_schema', ...format.json_schema } : { type: format.type } };
    return body;
  }

  private record(res: Response, endpoint: string, context?: QuotaObservationContext, modelId?: string): void {
    recordQuotaObservationsFromResponse(res, { ...context, platform: this.platform, modelId, endpoint });
  }

  async validateKey(apiKey: string, context?: QuotaObservationContext): Promise<KeyValidationResult> {
    const res = await this.fetchWithTimeout(`${this.apiBaseUrl}/models`, { headers: this.headers(apiKey) },
      this.config.timeoutMs, { timeoutBounds: 'request' });
    this.record(res, 'models', context);
    if ([401, 403].includes(res.status)) return this.validationResult(res);
    if (!res.ok) throw providerHttpError(res, `${this.name} key validation is temporarily inconclusive`);
    const body = await res.json() as { data?: unknown };
    if (!Array.isArray(body.data)) throw this.error('returned an invalid model catalog');
    return true;
  }

  private normalize(response: ResponsesResult, modelId: string): ChatCompletionResponse {
    if (!response || typeof response !== 'object') throw this.error('returned an invalid Responses result');
    if (response.error || !['completed', 'incomplete'].includes(response.status ?? '')) {
      throw this.error(`response failed: ${response.error?.message ?? response.status ?? 'missing status'}`);
    }
    if (!Array.isArray(response.output)) throw this.error('returned no Responses output items');
    const parts = response.output.filter(item => item.type === 'message').flatMap(item => item.content ?? []);
    const text = parts.map(part => part.type === 'output_text' ? part.text ?? '' : part.type === 'refusal' ? part.refusal ?? '' : '').join('');
    const reasoning = response.output.filter(item => item.type === 'reasoning').flatMap(item => item.summary ?? []).map(part => part.text ?? '').join('');
    const calls: ChatToolCall[] = response.output.filter(item => item.type === 'function_call').map(item => {
      if (!item.call_id || !item.name || typeof item.arguments !== 'string') throw this.error('returned an invalid function call');
      return { id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } };
    });
    let finishReason = calls.length ? 'tool_calls' : 'stop';
    if (response.status === 'incomplete') {
      const reason = response.incomplete_details?.reason;
      if (reason !== 'max_output_tokens' && reason !== 'content_filter') throw this.error('returned an unknown incomplete status');
      finishReason = reason === 'max_output_tokens' ? 'length' : 'content_filter';
    } else if (!text && !calls.length) {
      throw this.error('returned an empty completion');
    }
    const usage = response.usage;
    return {
      id: response.id ?? this.makeId(), object: 'chat.completion', created: response.created_at ?? Math.floor(Date.now() / 1000), model: modelId,
      choices: [{ index: 0, message: { role: 'assistant', content: text,
        ...(reasoning ? { reasoning_content: reasoning } : {}), ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: finishReason }],
      usage: {
        prompt_tokens: usage?.input_tokens ?? 0, completion_tokens: usage?.output_tokens ?? 0,
        total_tokens: usage?.total_tokens ?? (usage?.input_tokens ?? 0) + (usage?.output_tokens ?? 0),
        ...(usage?.input_tokens_details ? { prompt_tokens_details: usage.input_tokens_details } : {}),
        ...(usage?.output_tokens_details ? { completion_tokens_details: usage.output_tokens_details } : {}),
      },
      _routed_via: { platform: this.platform, model: modelId },
    };
  }

  private async text(res: Response, timeoutMs: number): Promise<string> {
    const reader = res.body?.getReader();
    if (!reader) throw this.error('returned no response body');
    const read = this.watchedStreamRead(reader, timeoutMs);
    const decoder = new TextDecoder();
    let text = '';
    try {
      while (true) {
        const { done, value } = await read();
        if (done) return text + decoder.decode();
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      await reader.cancel().catch(() => { /* Upstream may already be closed. */ });
    }
  }

  private async *events(res: Response, timeoutMs: number): AsyncGenerator<ResponsesEvent> {
    const reader = res.body?.getReader();
    if (!reader) throw this.error('returned no response body');
    const read = this.watchedStreamRead(reader, timeoutMs);
    const decoder = new TextDecoder();
    let buffer = '';
    let data: string[] = [];
    try {
      while (true) {
        const { done, value } = await read();
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
        if (done) buffer += '\n\n';
        let newline: number;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline).replace(/\r$/, '');
          buffer = buffer.slice(newline + 1);
          if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
          if (!line && data.length) {
            const payload = data.join('\n');
            data = [];
            if (payload === '[DONE]') return;
            let event: ResponsesEvent;
            try { event = JSON.parse(payload) as ResponsesEvent; } catch { throw this.error('returned malformed Responses event data'); }
            if (!event || typeof event !== 'object') throw this.error('returned an invalid Responses event');
            yield event;
          }
        }
        if (done) return;
      }
    } finally {
      await reader.cancel().catch(() => { /* Upstream may already be closed. */ });
    }
  }

  private async *complete(apiKey: string, messages: ChatMessage[], modelId: string,
    options?: CompletionOptions, context?: QuotaObservationContext): AsyncGenerator<ChatCompletionChunk, ChatCompletionResponse> {
    const timeoutMs = options?.timeoutMs ?? this.config.timeoutMs;
    const res = await this.fetchWithTimeout(`${this.apiBaseUrl}/responses`, {
      method: 'POST', headers: this.headers(apiKey), body: JSON.stringify(this.body(messages, modelId, options)),
    }, timeoutMs, { signal: options?.signal });
    this.record(res, 'responses', context, modelId);
    if (!res.ok) {
      const text = await this.text(res, timeoutMs);
      let detail: unknown = text;
      try { detail = JSON.parse(text); } catch { /* Preserve non-JSON upstream diagnostics. */ }
      throw providerHttpError(res, `${this.name} API error ${res.status}: ${text.slice(0, 500)}`, detail);
    }
    let response: ResponsesResult | undefined;
    let id = this.makeId();
    let created = Math.floor(Date.now() / 1000);
    let text = '';
    let reasoning = '';
    let started = false;
    const tools = new Map<string, { index: number; name: string; arguments: string }>();
    const callIds = new Map<number, string>();
    const chunk = (delta: ChatCompletionChunk['choices'][number]['delta'], finish_reason: string | null = null): ChatCompletionChunk => {
      started = true;
      return { id, object: 'chat.completion.chunk', created, model: modelId, choices: [{ index: 0, delta, finish_reason }] };
    };
    const toolChunk = (calls: ToolDelta[]): ChatCompletionChunk =>
      chunk({ role: 'assistant', tool_calls: calls as unknown as ChatToolCall[] });
    if (res.headers.get('content-type')?.includes('application/json')) {
      try { response = JSON.parse(await this.text(res, timeoutMs)) as ResponsesResult; } catch (error) {
        if (error instanceof SyntaxError) throw this.error('returned invalid Responses JSON');
        throw error;
      }
    } else {
      for await (const event of this.events(res, timeoutMs)) {
        if (!started && event.response?.id) id = event.response.id;
        if (!started && event.response?.created_at !== undefined) created = event.response.created_at;
        if (event.type === 'error' || event.type === 'response.failed') {
          throw this.error(`response failed: ${event.response?.error?.message ?? event.message ?? 'upstream error'}`);
        }
        if (event.type === 'response.completed' || event.type === 'response.incomplete') {
          response = event.response;
          break;
        }
        if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
          text += event.delta ?? '';
          yield chunk({ role: 'assistant', content: event.delta ?? '' });
        } else if (event.type === 'response.reasoning_summary_text.delta' || event.type === 'response.reasoning_text.delta') {
          reasoning += event.delta ?? '';
          yield chunk({ role: 'assistant', reasoning_content: event.delta ?? '' });
        } else if (event.type === 'response.output_item.added' && event.item?.type === 'function_call') {
          const item = event.item;
          if (!item.call_id || !item.name || event.output_index === undefined) throw this.error('returned an invalid streamed function call');
          if (tools.has(item.call_id)) throw this.error('returned a duplicate streamed function call');
          const tool = { index: tools.size, name: item.name, arguments: item.arguments ?? '' };
          tools.set(item.call_id, tool);
          callIds.set(event.output_index, item.call_id);
          yield toolChunk([{ index: tool.index, id: item.call_id, type: 'function',
            function: { name: item.name, arguments: tool.arguments } }]);
        } else if (event.type === 'response.function_call_arguments.delta') {
          const callId = callIds.get(event.output_index ?? -1);
          const tool = callId ? tools.get(callId) : undefined;
          if (!tool) throw this.error('returned tool arguments without a function call');
          tool.arguments += event.delta ?? '';
          yield toolChunk([{ index: tool.index, function: { arguments: event.delta ?? '' } }]);
        }
      }
    }
    if (!response) throw this.error('Responses stream ended unexpectedly without a terminal response');
    const result = this.normalize(response, modelId);
    if (started) {
      result.id = id;
      result.created = created;
    } else {
      id = result.id;
      created = result.created;
    }
    const message = result.choices[0].message;
    const finalText = contentToString(message.content);
    if (!finalText.startsWith(text)) throw this.error('returned inconsistent streamed text');
    if (finalText.length > text.length) yield chunk({ role: 'assistant', content: finalText.slice(text.length) });
    const finalReasoning = message.reasoning_content ?? reasoning;
    if (!finalReasoning.startsWith(reasoning)) throw this.error('returned inconsistent streamed reasoning');
    if (finalReasoning.length > reasoning.length) yield chunk({ role: 'assistant', reasoning_content: finalReasoning.slice(reasoning.length) });
    if (finalReasoning) message.reasoning_content = finalReasoning;
    for (const callId of tools.keys()) {
      if (!message.tool_calls?.some(call => call.id === callId)) throw this.error('terminal response omitted a streamed function call');
    }
    for (const call of message.tool_calls ?? []) {
      const tool = tools.get(call.id);
      if (!tool) {
        const index = tools.size;
        tools.set(call.id, { index, name: call.function.name, arguments: call.function.arguments });
        yield toolChunk([{ ...call, index }]);
      } else {
        if (call.function.name !== tool.name || !call.function.arguments.startsWith(tool.arguments)) throw this.error('returned inconsistent streamed tool arguments');
        if (call.function.arguments.length > tool.arguments.length) {
          yield toolChunk([{ index: tool.index, function: { arguments: call.function.arguments.slice(tool.arguments.length) } }]);
        }
      }
    }
    yield chunk({}, result.choices[0].finish_reason);
    if (options?.stream_options?.include_usage) yield { id, object: 'chat.completion.chunk', created, model: modelId, choices: [], usage: result.usage };
    return result;
  }

  async chatCompletion(apiKey: string, messages: ChatMessage[], modelId: string,
    options?: CompletionOptions, context?: QuotaObservationContext): Promise<ChatCompletionResponse> {
    const generator = this.complete(apiKey, messages, modelId, options, context);
    let next = await generator.next();
    while (!next.done) next = await generator.next();
    return next.value;
  }

  async *streamChatCompletion(apiKey: string, messages: ChatMessage[], modelId: string,
    options?: CompletionOptions, context?: QuotaObservationContext): AsyncGenerator<ChatCompletionChunk> {
    yield* this.complete(apiKey, messages, modelId, options, context);
  }
}
