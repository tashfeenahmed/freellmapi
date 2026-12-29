import type { ChatMessage, ChatCompletionResponse, ChatCompletionChunk } from '@freellmapi/shared/types.js';
import { OpenAICompatProvider } from './openai-compat.js';
import { providerRequestError, type ProviderFetchOptions, type CompletionOptions, type KeyValidationResult } from './base.js';
import type { QuotaObservationContext } from '../services/provider-quota.js';

export const endpoints = {
  meganova: 'https://api.meganova.ai/v1',
  voidai: 'https://api.voidai.app/v1',
  kado: 'https://api.kado.so/v1',
  munito: 'https://api.munito.ai/inference/v1',
} as const;
export type Gateway = keyof typeof endpoints;
const names: Record<Gateway, string> = { meganova: 'MegaNova', voidai: 'VoidAI', munito: 'Munito AI', kado: 'Kado' };
export const megaRankId = 'BAAI/bge-reranker-v2-m3';
export const embeddingWidths = {
  munito: new Map([['google/embeddinggemma-2', 768], ['microsoft/harrier-oss-v1-0.6b', 1024]]),
  meganova: new Map([['Qwen/Qwen3-Embedding-8B', 4096]]),
  voidai: new Map([['text-embedding-3-small', 1536], ['text-embedding-3-large', 3072]]),
};
// Transport allowlists are not seeds: the signed catalog alone controls visibility.
const chatModels: Record<Gateway, ReadonlySet<string>> = {
  kado: new Set(['kado']),
  munito: new Set([
    'deepseek-ai/deepseek-v4.1-flash-1214',
    'qwen/qwen4-35b-a3b',
    'deepseek-ai/deepseek-v4.1-flash-1017',
    'zai-org/glm-5.3-flash',
    'deepseek-ai/deepseek-v4-flash',
    'qwen/qwen3.8-27b',
    'google/gemma-4-12b',
    'thinkingmachines/inkling-2-mini',
    'aleph-alpha/kolibri-1',
    'allenai/molmo3-4b',
    'xiaofengalg/mechvl-4b-rl',
  ]),
  meganova: new Set([
    'meganova-ai/manta-mini-1.0',
    'meganova-ai/manta-flash-1.0',
    'Sao10K/L3-8B-Stheno-v3.2',
    'Sao10K/L3-70B-Euryale-v2.1',
    'Steelskull/L3.3-MS-Nevoria-70b',
    'BruhzWater/Sapphira-L3.3-70b-0.1',
    'FallenMerick/MN-Violet-Lotus-12B',
    'mistralai/Mistral-Small-3.2-24B-Instruct-2506',
  ]),
  voidai: new Set([
    'deepseek-v3.2',
    'deepseek-v4-flash',
    'deepseek-v4-flash-0731',
    'deepseek-v4-pro',
    'deepseek-v4-pro-0813',
    'deepseek-v4.1-flash',
    'deepseek-v4.1-flash-1214',
    'gemini-2.5-flash',
    'gemini-3-flash-preview',
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.6-flash',
    'gemini-3.7-flash',
    'gemini-3.8-flash',
    'gemma-4-31b-it',
    'glm-5.2',
    'glm-5.3',
    'glm-5.3-flash',
    'gpt-4.1',
    'gpt-4.1-mini',
    'gpt-4o',
    'gpt-4o-mini',
    'gpt-5',
    'gpt-5-mini',
    'gpt-5-nano',
    'gpt-5.1',
    'gpt-5.2',
    'gpt-5.3-codex',
    'gpt-5.4',
    'gpt-5.4-mini',
    'gpt-5.4-nano',
    'gpt-5.5',
    'gpt-5.6-luna',
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-oss-120b',
    'gpt-oss-20b',
    'kimi-k2.5',
    'kimi-k2.6',
    'kimi-k2.7-code',
    'kimi-k3',
    'kimi-k3.1-pro',
    'qwen3.8-27b',
    'qwen3.8-2.4t-a95b',
    'sonar',
    'sonar-pro',
    'sonar-reasoning-pro',
  ]),
};

export function parseMegaRanks(value: unknown, length:number): {index:number; relevanceScore:number}[] | null {
  const body=value as {model?:string;results?:{index:number;relevance_score:number}[]}|null;
  if (!body || (body.model !== undefined && body.model !== megaRankId) || !Array.isArray(body.results) || !body.results.length) return null;
  const seen=new Set<number>();
  for(const r of body.results){
    if(!r || !Number.isInteger(r.index) || r.index<0 || r.index>=length || seen.has(r.index) || !Number.isFinite(r.relevance_score)) return null;
    seen.add(r.index);
  }
  return body.results.map(r=>({index:r.index,relevanceScore:r.relevance_score})).sort((a,b)=>b.relevanceScore-a.relevanceScore);
}

export class DailyGateway extends OpenAICompatProvider {
  constructor(private readonly gateway: Gateway) {
    super({ platform: gateway, name: names[gateway], baseUrl: endpoints[gateway],
      // Flex excludes priority and upstream overflow. A funded account can still be billed for flex.
      ...(gateway === 'munito' ? { extraHeaders: { 'munito-service-tier': 'flex' } } : {}),
      ...(gateway === 'voidai' ? { validateUrl: endpoints.voidai+'/credits',
        quotaProbe: {url: endpoints.voidai+'/credits', metric: 'credits', limitFields:['daily_limit'], remainingFields:['current_credits'], notes:'Shared daily VoidAI credits, not tokens'} } : {}),
    });
  }
  override get supportsKeyValidation() { return this.gateway === 'voidai'; }
  override async validateKey(key:string, ctx?:QuotaObservationContext):Promise<KeyValidationResult> {
    if (!key.trim() || key.trim() === 'no-key') return {valid:false,error:this.name+' key required'};
    if (!this.supportsKeyValidation) throw new Error(this.name+' model discovery is public; validate with a real request');
    return super.validateKey(key, ctx);
  }
  protected override requestIdentity(options?: CompletionOptions): Record<string, unknown> {
    if (this.gateway !== 'kado') return {};
    if (!options?.kadoSubject || !/^[a-f0-9]{64}$/.test(options.kadoSubject)) {
      throw providerRequestError('Kado requires explicitly selected, authenticated interactive chat', 'model');
    }
    return { safety_identifier: options.kadoSubject };
  }
  private check(key:string, model:string) {
    if (!key.trim() || key.trim() === 'no-key') throw Object.assign(new Error(this.name+' key required'), {status:401});
    if (!chatModels[this.gateway].has(model)) throw providerRequestError(this.name+' unsupported free chat model', 'model');
  }
  private identity(model:string, got:unknown) {
    if (model !== got) throw Object.assign(new Error(this.name+' returned a different or missing model ID'), {status:502});
  }
  protected override fetchWithTimeout(url:string, init:RequestInit, ms?:number, opts?:ProviderFetchOptions) {
    return super.fetchWithTimeout(url,{...init,redirect:'error'},ms,opts);
  }
  override async chatCompletion(key:string, msgs:ChatMessage[], model:string, opts?:CompletionOptions, ctx?:QuotaObservationContext):Promise<ChatCompletionResponse> {
    this.check(key,model);
    const result=await super.chatCompletion(key,msgs,model,opts,ctx);
    this.identity(model,result.model);
    return result;
  }
  override async *streamChatCompletion(key:string, msgs:ChatMessage[], model:string, opts?:CompletionOptions, ctx?:QuotaObservationContext):AsyncGenerator<ChatCompletionChunk> {
    this.check(key,model);
    let identified=false;
    for await(const chunk of super.streamChatCompletion(key,msgs,model,opts,ctx)) {
      if (!identified || chunk.model || chunk.choices?.length) { this.identity(model,chunk.model); identified=true; }
      yield chunk;
    }
    if (!identified) this.identity(model,undefined);
  }
}
