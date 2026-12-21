import { randomUUID } from 'node:crypto';
import type { ChatCompletionChunk, ChatCompletionResponse, ChatMessage } from '@freellmapi/shared/types.js';
import { BaseProvider, providerHttpError, type CompletionOptions } from './base.js';

// Wire IDs only. No route is discovered or enabled without the signed catalog.
const pinned: Record<string,string> = {
  "gpt-6.2-sol": "infron:openai/gpt-6.2-sol",
  "kimi-k3.1-pro": "infron:moonshotai/kimi-k3.1-pro",
  "grok-4.7": "infron:x-ai/grok-4.7",
  "nvidia-nemotron-3.5-super-vl": "infron:nvidia/nvidia-nemotron-3.5-super-vl",
  "inkling-2-mini": "infron:thinkingmachines/inkling-2-mini",
  "nvidia-nemotron-3.5-lightning": "infron:nvidia/nvidia-nemotron-3.5-lightning",
  "mimo-v2.6-flash": "infron:xiaomi/mimo-v2.6-flash",
  "longcat-2.0": "infron:meituan/longcat-2.0",
  "hy4": "infron:tencent/hy4",
  "gemma-4-31b-it": "infron:google/gemma-4-31b-it",
  "gemma-4-26b-a4b": "infron:google/gemma-4-26b-a4b",
  "step-3.7-flash": "infron:stepfun/step-3.7-flash",
  "mimo-v2.6-pro": "infron:xiaomi/mimo-v2.6-pro",
  "ternary-bonsai-2-27b": "infron:prism-ml/ternary-bonsai-2-27b",
  "claude-haiku-5.5": "infron:anthropic/claude-haiku-5.5",
  "ernie-5.5-flash-preview": "infron:baidu/ernie-5.5-flash-preview",
  "gpt-5.6-luna": "infron:openai/gpt-5.6-luna",
  "ripple-65b-preview": "infron:ricursive-ai/ripple-65b-preview",
  "nemotron-3-super-120b-a12b": "infron:nvidia/nemotron-3-super-120b-a12b",
  "ling-3.1-flash": "infron:inclusionai/ling-3.1-flash",
  "gpt-4.1-nano": "infron:openai/gpt-4.1-nano",
  "hy3": "infron:tencent/hy3",
  "beam-1.0-501b-a23b": "infron:reflection/beam-1.0-501b-a23b",
  "lfm3-1.7b": "infron:liquid/lfm3-1.7b",
  "glm-5.4": "infron:z-ai/glm-5.4",
  "minimax-m4": "infron:minimax/minimax-m4",
  "ling-3.2-flash": "infron:inclusionai/ling-3.2-flash",
  "xing4.1-preview": "infron:xingchen-agi/xing4.1-preview",
  "daisyrose-27b": "infron:radixark/daisyrose-27b",
  "qwen3-coder-next": "infron:qwen/qwen3-coder-next",
  "qwen3-30b-a3b-instruct-2507": "infron:qwen/qwen3-30b-a3b-instruct-2507",
  "inkling-2-small": "infron:thinkingmachines/inkling-2-small",
  "hy4-flash": "infron:tencent/hy4-flash",
  "savant-1.4": "infron:subq/savant-1.4",
  "muse-ember-1.1": "infron:meta-ai/muse-ember-1.1",
  "muse-glimmer-30b": "infron:meta-ai/muse-glimmer-30b",
  "gemini-helium": "openrouter:google/gemini-helium",
  "intellect-4": "openrouter:prime-intellect/intellect-4",
  "mistral-5-nano": "openrouter:mistralai/mistral-5-nano",
  "mistral-5-flash": "openrouter:mistralai/mistral-5-flash",
  "seed-2-0-lite-260428": "byteplus:byteplus/seed-2-0-lite-260428",
  "deepseek-v4-flash-ga-260731": "byteplus:byteplus/deepseek-v4-flash-ga-260731",
  "zai-glm-5-3": "mistralai:mistralai/zai-glm-5-3",
  "zai-glm-5-3-flash": "mistralai:mistralai/zai-glm-5-3-flash",
  "deepseek-v4-1-flash-1017": "mistralai:mistralai/deepseek-v4-1-flash-1017",
  "glm-5-3-flash-260828": "byteplus:byteplus/glm-5-3-flash-260828",
  "deepseek-v4-1-flash-261017": "byteplus:byteplus/deepseek-v4-1-flash-261017",
  "deepseek-v4-1-flash-economy-261017": "byteplus:byteplus/deepseek-v4-1-flash-economy-261017",
  "deepseek-v4-1-flash-260910": "byteplus:byteplus/deepseek-v4-1-flash-260910",
  "deepseek-v4-pro-ga-260813": "byteplus:byteplus/deepseek-v4-pro-ga-260813",
  "seed-2-0-mini-260428": "byteplus:byteplus/seed-2-0-mini-260428",
  "dola-seed-2-1-turbo-260628": "byteplus:byteplus/dola-seed-2-1-turbo-260628",
  "kimi-k2.7-code-highspeed": "moonshotai:moonshotai/kimi-k2.7-code-highspeed",
  "seed-2-0-code-preview-260328": "byteplus:byteplus/seed-2-0-code-preview-260328",
  "seed-2-0-pro-260328": "byteplus:byteplus/seed-2-0-pro-260328",
  "glm-5-2-260617": "byteplus:byteplus/glm-5-2-260617",
  "qwen-max": "alibaba:qwen/qwen-max",
  "qwen3-omni-flash": "alibaba:qwen/qwen3-omni-flash",
  "qwen3.5-omni-plus": "alibaba:qwen/qwen3.5-omni-plus",
  "qwen-plus-2025-12-01": "alibaba:qwen/qwen-plus-2025-12-01",
  "glm-5.2-fast-preview": "alibaba:zhipu/glm-5.2-fast-preview",
  "glm-4.6": "z-ai:z-ai/glm-4.6",
  "glm-4.7": "z-ai:z-ai/glm-4.7",
  "glm-5": "z-ai:z-ai/glm-5",
  "glm-5.1": "z-ai:z-ai/glm-5.1",
  "glm-5.3": "z-ai:z-ai/glm-5.3",
  "gemini-2.5-flash": "google:google/gemini-2.5-flash",
  "gemini-3-flash-preview": "google:google/gemini-3-flash-preview",
  "mistral-large-4": "mistralai:mistralai/mistral-large-4",
  "mistral-large-2512": "mistralai:mistralai/mistral-large-2512",
  "codestral-2508": "mistralai:mistralai/codestral-2508",
  "qwen-plus-2025-01-25": "alibaba:qwen/qwen-plus-2025-01-25",
  "qwen-plus-2025-04-28": "alibaba:qwen/qwen-plus-2025-04-28",
  "qwen3.5-plus-2026-02-15": "alibaba:qwen/qwen3.5-plus-2026-02-15",
  "qwen3.5-plus-2026-04-20": "alibaba:qwen/qwen3.5-plus-2026-04-20",
  "gpt-6-luna": "openai:openai/gpt-6-luna",
  "gpt-4.1": "openai:openai/gpt-4.1",
  "gemini-4-neon": "google:google/gemini-4-neon",
  "gpt-4o-2024-11-20": "openai:openai/gpt-4o-2024-11-20",
  "qwen3-vl-plus": "alibaba:qwen/qwen3-vl-plus",
  "glm-5.3-flashx": "z-ai:z-ai/glm-5.3-flashx",
  "qwen-plus": "alibaba:qwen/qwen-plus",
  "gemini-3.1-flash-lite": "google:google/gemini-3.1-flash-lite",
  "deepseek-v4-pro-0813": "alibaba:deepseek/deepseek-v4-pro-0813",
  "minimax-m3.1-flash": "minimax:minimax/minimax-m3.1-flash",
  "qwen3.5-omni-flash": "alibaba:qwen/qwen3.5-omni-flash",
  "gemini-3.5-flash": "google:google/gemini-3.5-flash",
  "deepseek-v4-flash-0731": "alibaba:deepseek/deepseek-v4-flash-0731",
  "qwen3.8-omni-flash": "alibaba:qwen/qwen3.8-omni-flash",
  "kimi-k2.6": "moonshotai:moonshotai/kimi-k2.6",
  "gemini-4-hydrogen": "google:google/gemini-4-hydrogen",
  "qwen4-max": "alibaba:qwen/qwen4-max",
  "qwen3.8-max-0902": "alibaba:qwen/qwen3.8-max-0902",
  "qwen4-35b-a3b": "infron:qwen/qwen4-35b-a3b",
  "kimi-k3.1-pro-highspeed": "moonshotai:moonshotai/kimi-k3.1-pro-highspeed",
  "qwen3.8-max": "alibaba:qwen/qwen3.8-max",
  "qwen3.7-max-2026-05-17": "alibaba:qwen/qwen3.7-max-2026-05-17",
  "qwen3.7-max": "alibaba:qwen/qwen3.7-max",
  "qwen3.7-flash": "alibaba:qwen/qwen3.7-flash",
  "qwen3.6-flash": "alibaba:qwen/qwen3.6-flash",
  "qwen3.6-plus": "alibaba:qwen/qwen3.6-plus",
  "qwen3.5-plus": "alibaba:qwen/qwen3.5-plus",
  "qwen3.5-122b-a10b": "alibaba:qwen/qwen3.5-122b-a10b",
  "qwen3.5-397b-a17b": "alibaba:qwen/qwen3.5-397b-a17b",
  "qwen-flash": "alibaba:qwen/qwen-flash",
  "gemini-3.7-flash": "google:google/gemini-3.7-flash",
  "gpt-4o-mini": "openai:openai/gpt-4o-mini",
  "qwen3.5-flash": "alibaba:qwen/qwen3.5-flash",
  "qwen3.5-27b": "alibaba:qwen/qwen3.5-27b",
  "qwen3.5-35b-a3b": "alibaba:qwen/qwen3.5-35b-a3b",
  "gemini-3.8-flash": "google:google/gemini-3.8-flash",
  "gpt-5.4-nano": "infron:openai/gpt-5.4-nano",
  "qwen3.8-flash": "alibaba:qwen/qwen3.8-flash",
  "glm-5.3-flash": "z-ai:z-ai/glm-5.3-flash",
  "deepseek-v4.1-flash": "alibaba:deepseek/deepseek-v4.1-flash",
  "deepseek-v4.1-flash-1214": "openrouter:deepseek/deepseek-v4.1-flash-1214",
  "kimi-k3": "moonshotai:moonshotai/kimi-k3",
  "minimax-m3": "minimax:minimax/minimax-m3",
  "mistral-small-2603": "mistralai:mistralai/mistral-small-2603",
  "gpt-4.1-mini": "openai:openai/gpt-4.1-mini",
  "gemini-3.5-flash-lite": "google:google/gemini-3.5-flash-lite",
  "qwen3.8-27b": "alibaba:qwen/qwen3.8-27b",
  "glm-5.2": "z-ai:z-ai/glm-5.2",
  "gpt-5-mini": "infron:openai/gpt-5-mini",
  "ministral-8b-2512": "mistralai:mistralai/ministral-8b-2512",
  "gemini-3.6-flash": "google:google/gemini-3.6-flash",
  "qwen3.7-plus": "alibaba:qwen/qwen3.7-plus",
  "deepseek-v4-pro": "deepseek:deepseek/deepseek-v4-pro",
  "qwen3-coder-flash": "alibaba:qwen/qwen3-coder-flash",
  "gpt-5.4-mini": "infron:openai/gpt-5.4-mini",
  "ministral-3b-2512": "mistralai:mistralai/ministral-3b-2512",
  "qwen3.6-35b-a3b": "alibaba:qwen/qwen3.6-35b-a3b",
  "kimi-k2.7-code": "moonshotai:moonshotai/kimi-k2.7-code",
  "gemini-2.5-flash-lite": "google:google/gemini-2.5-flash-lite",
  "ministral-14b-2512": "mistralai:mistralai/ministral-14b-2512",
  "gpt-5-nano": "infron:openai/gpt-5-nano",
  "qwen3.6-27b": "alibaba:qwen/qwen3.6-27b",
  "mistral-medium-2604": "mistralai:mistralai/mistral-medium-2604",
  "glm-5-turbo": "z-ai:z-ai/glm-5-turbo"
};
const origin = 'https://api.puter.com';
interface NativeResult {error?:unknown;usageDetails?:{fallbackModel?:unknown};message?:{content?:string|{text?:string}[]};finish_reason?:string;usage?:{prompt_tokens?:number;completion_tokens?:number}}
function usage(raw?: {prompt_tokens?:number; completion_tokens?:number}) {
  const count=(v:unknown)=>typeof v==='number' && Number.isSafeInteger(v) && v>=0 ? v : 0;
  const p=count(raw?.prompt_tokens), c=count(raw?.completion_tokens);
  return {prompt_tokens:p,completion_tokens:c,total_tokens:p+c};
}
const chatTimeoutMs=(opts?:CompletionOptions)=>opts?.timeoutMs??90000;
export class PuterProvider extends BaseProvider {
  readonly platform='puter' as const;
  readonly name='Puter';
  async validateKey(key:string) {
    if(!key.trim())return false;
    const r=await this.fetchWithTimeout(origin+'/metering/usage',{headers:{Authorization:'Bearer '+key},redirect:'error'},15000,{timeoutBounds:'request'});
    if(r.status===401||r.status===403){await r.body?.cancel();return false;}
    if(!r.ok){await r.body?.cancel();throw providerHttpError(r,'Puter metering unavailable');}
    return Number.isFinite((await r.json() as {allowanceInfo?:{monthUsageAllowance?:number}}).allowanceInfo?.monthUsageAllowance);
  }
  private async call(key:string,messages:ChatMessage[],model:string,opts:CompletionOptions={},stream:boolean){
    if(!Object.hasOwn(pinned,model))throw new Error('Unsupported Puter model');
    if(opts.tools?.length || opts.tool_choice)throw new Error('Puter tool calls are not supported');
    const r=await this.fetchWithTimeout(origin+'/drivers/call',{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
      body:JSON.stringify({interface:'puter-chat-completion',driver:'ai-chat',method:'complete',args:{model:pinned[model],messages,stream,normalize:true,refusalFallback:false,
        max_tokens:opts.max_tokens,temperature:opts.temperature,top_p:opts.top_p,stop:opts.stop}})},chatTimeoutMs(opts),
      // A stream outlives any fixed deadline: its body is bounded by the stall watchdog instead (#2271).
      {signal:opts.signal,timeoutBounds:stream?'headers':'request'});
    if(!r.ok){await r.body?.cancel();throw providerHttpError(r,'Puter native request returned HTTP '+r.status);}
    return r;
  }
  async chatCompletion(key:string,messages:ChatMessage[],model:string,opts?:CompletionOptions):Promise<ChatCompletionResponse>{
    const j=await (await this.call(key,messages,model,opts,false)).json() as NativeResult & {result?:NativeResult},v=j.result??j;
    if(j.error||v.error||v.usageDetails?.fallbackModel)throw new Error('Puter returned an error or substituted completion');
    const raw=v.message?.content;
    const content=Array.isArray(raw)?raw.map(x=>typeof x?.text==='string'?x.text:'').join(''):raw;
    if(typeof content!=='string'||!content.trim())throw new Error('Empty Puter completion');
    return {id:randomUUID(),created:Math.floor(Date.now()/1000),object:'chat.completion',model,choices:[{index:0,message:{role:'assistant',content},finish_reason:v.finish_reason??'stop'}],usage:usage(v.usage)};
  }
  async *streamChatCompletion(key:string,messages:ChatMessage[],model:string,opts?:CompletionOptions):AsyncGenerator<ChatCompletionChunk>{
    const r=await this.call(key,messages,model,opts,true);
    if(!r.body)throw new Error('Missing Puter stream');
    const reader=r.body.getReader(),decoder=new TextDecoder(),id=randomUUID(),created=Math.floor(Date.now()/1000);
    const read=this.watchedStreamRead(reader,chatTimeoutMs(opts));
    let buf='',finished=false,sawText=false;
    try{
      for(;;){
        const {done,value}=await read();buf+=decoder.decode(value,{stream:!done});
        const lines=buf.split('\n');buf=done?'':lines.pop()!;
        if(buf.length>2_000_000)throw new Error('Oversized Puter stream frame');
        for(const raw of lines){
          const line=raw.trim();if(!line)continue;
          if(line.length>2_000_000)throw new Error('Oversized Puter stream frame');
          const e=JSON.parse(line);
          if(e.error||e.type==='error'||e.type==='refusal_fallback'||e.usageDetails?.fallbackModel)throw new Error('Puter returned an error or substituted stream');
          if(e.type==='text'&&typeof e.text==='string' && e.text){sawText=true;yield {id,created,object:'chat.completion.chunk',model,choices:[{index:0,delta:{content:e.text},finish_reason:null}]};}
          else if(e.type==='reasoning'&&typeof e.text==='string'){yield {id,created,object:'chat.completion.chunk',model,choices:[{index:0,delta:{reasoning_content:e.text},finish_reason:null}]};}
          else if(e.type==='usage'&&sawText&&!finished){finished=true;yield {id,created,object:'chat.completion.chunk',model,choices:[{index:0,delta:{},finish_reason:e.finish_reason??'stop'}],...(opts?.stream_options?.include_usage?{usage:usage(e.usage)}:{})};}
        }
        if(done)break;
      }
      if(!finished)throw new Error('Incomplete Puter stream');
    } finally {await reader.cancel().catch(()=>{});reader.releaseLock();}
  }
}
