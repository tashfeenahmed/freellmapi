import type { ChatMessage } from '@freellmapi/shared/types.js';
import { contentToString } from '../lib/content.js';
import type { QuotaObservationContext } from '../services/provider-quota.js';
import type { CompletionOptions, ProviderFetchOptions } from './base.js';
import { OpenAICompatProvider } from './openai-compat.js';

const invalid = (message: string, status = 502) => Object.assign(new Error(message), { status });

type Bill = { cost?: unknown; total_cost?: unknown; charge?: { cost?: unknown } } | undefined;

/** A gateway that sells paid models beside its free ones, where only the model
 *  id tells them apart. Refuses any id that is not free before a request goes
 *  out, on custom and imported rows too, and refuses an answer from another
 *  model or one that reports a cost. */
export class FreeRouteProvider extends OpenAICompatProvider {
  private readonly freeId: RegExp;
  private readonly freeSuffix: string;

  constructor(opts: ConstructorParameters<typeof OpenAICompatProvider>[0] & { freeSuffix: string }) {
    super(opts);
    this.freeSuffix = opts.freeSuffix;
    this.freeId = new RegExp(`^[\\w-]+/[\\w.-]+${opts.freeSuffix}$`);
  }

  protected requireFree(model: string): void {
    if (!this.freeId.test(model)) throw invalid(`${this.name} requires an explicit ${this.freeSuffix} model`, 400);
  }

  private checkResponse(requested: string, actual: unknown, usage: unknown): void {
    if (actual !== requested) throw invalid(`${this.name} returned an unexpected model`);
    const bill = usage as Bill;
    if ([bill?.cost, bill?.total_cost, bill?.charge?.cost].some(v => v != null && Number(v) !== 0)) {
      throw invalid(`${this.name} reported a nonzero or invalid cost for a free route`);
    }
  }

  protected override async fetchWithTimeout(url: string, init: RequestInit, timeoutMs?: number, options?: ProviderFetchOptions) {
    return super.fetchWithTimeout(url, { ...init, redirect: 'error' }, timeoutMs, options);
  }

  override async chatCompletion(key: string, messages: ChatMessage[], model: string, options?: CompletionOptions, quota?: QuotaObservationContext) {
    this.requireFree(model);
    const result = await super.chatCompletion(key, messages, model, options, quota);
    this.checkResponse(model, result.model, result.usage);
    if (!result.choices?.some(c => contentToString(c.message?.content).trim() || c.message?.tool_calls?.length)) {
      throw invalid(`Empty ${this.name} completion`);
    }
    return result;
  }

  override async *streamChatCompletion(key: string, messages: ChatMessage[], model: string, options?: CompletionOptions, quota?: QuotaObservationContext) {
    this.requireFree(model);
    let finished = false;
    for await (const chunk of super.streamChatCompletion(key, messages, model, options, quota)) {
      if ('error' in chunk || !Array.isArray(chunk.choices)) throw invalid(`Invalid ${this.name} stream`);
      // Usage-only events may omit the ID, but never trust unidentified content.
      this.checkResponse(model, chunk.choices.length ? chunk.model : chunk.model ?? model, chunk.usage);
      if (chunk.choices.some(c => c.finish_reason != null)) finished = true;
      yield chunk;
    }
    if (!finished) throw invalid(`Incomplete ${this.name} stream`);
  }
}
