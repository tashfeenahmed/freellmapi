import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {ChatCompletionChunk} from '@freellmapi/shared/types.js';
import {classifyAttemptError} from '../../lib/fallback-loop.js';
import {isClientAbortError,isRetryableError,newClientAbortError} from '../../lib/error-classify.js';
import {PuterProvider} from '../../providers/puter.js';
import {autoRegistrable} from '../../services/builtin-model-discovery.js';
import {specialistTask} from '../../services/specialist-text.js';
import {isClairic} from '../../services/decision.js';

const model='gemini-3.8-flash', messages=[{role:'user' as const,content:'Hi'}];
describe('native Puter wire protocol',()=>{
  afterEach(()=>vi.unstubAllGlobals());
  it.each([
    ['gpt-6.2-sol', 'infron:openai/gpt-6.2-sol'],
    ['kimi-k3.1-pro', 'infron:moonshotai/kimi-k3.1-pro'],
    ['grok-4.7', 'infron:x-ai/grok-4.7'],
    ['nvidia-nemotron-3.5-super-vl', 'infron:nvidia/nvidia-nemotron-3.5-super-vl'],
    ['inkling-2-mini', 'infron:thinkingmachines/inkling-2-mini'],
    ['nvidia-nemotron-3.5-lightning', 'infron:nvidia/nvidia-nemotron-3.5-lightning'],
    ['mimo-v2.6-flash', 'infron:xiaomi/mimo-v2.6-flash'],
    ['longcat-2.0', 'infron:meituan/longcat-2.0'],
    ['hy4', 'infron:tencent/hy4'],
    ['gemma-4-31b-it', 'infron:google/gemma-4-31b-it'],
    ['gemma-4-26b-a4b', 'infron:google/gemma-4-26b-a4b'],
    ['step-3.7-flash', 'infron:stepfun/step-3.7-flash'],
    ['mimo-v2.6-pro', 'infron:xiaomi/mimo-v2.6-pro'],
    ['ternary-bonsai-2-27b', 'infron:prism-ml/ternary-bonsai-2-27b'],
    ['claude-haiku-5.5', 'infron:anthropic/claude-haiku-5.5'],
    ['ernie-5.5-flash-preview', 'infron:baidu/ernie-5.5-flash-preview'],
    ['gpt-5.6-luna', 'infron:openai/gpt-5.6-luna'],
    ['ripple-65b-preview', 'infron:ricursive-ai/ripple-65b-preview'],
    ['nemotron-3-super-120b-a12b', 'infron:nvidia/nemotron-3-super-120b-a12b'],
    ['ling-3.1-flash', 'infron:inclusionai/ling-3.1-flash'],
    ['gpt-4.1-nano', 'infron:openai/gpt-4.1-nano'],
    ['hy3', 'infron:tencent/hy3'],
    ['gpt-5.4-nano', 'infron:openai/gpt-5.4-nano'],
    ['gpt-5-mini', 'infron:openai/gpt-5-mini'],
    ['gpt-5.4-mini', 'infron:openai/gpt-5.4-mini'],
    ['gpt-5-nano', 'infron:openai/gpt-5-nano'],
    ['beam-1.0-501b-a23b', 'infron:reflection/beam-1.0-501b-a23b'],
    ['lfm3-1.7b', 'infron:liquid/lfm3-1.7b'],
    ['glm-5.4', 'infron:z-ai/glm-5.4'],
    ['minimax-m4', 'infron:minimax/minimax-m4'],
    ['ling-3.2-flash', 'infron:inclusionai/ling-3.2-flash'],
    ['xing4.1-preview', 'infron:xingchen-agi/xing4.1-preview'],
    ['daisyrose-27b', 'infron:radixark/daisyrose-27b'],
    ['qwen3-coder-next', 'infron:qwen/qwen3-coder-next'],
    ['qwen3-30b-a3b-instruct-2507', 'infron:qwen/qwen3-30b-a3b-instruct-2507'],
    ['inkling-2-small', 'infron:thinkingmachines/inkling-2-small'],
    ['hy4-flash', 'infron:tencent/hy4-flash'],
    ['savant-1.4', 'infron:subq/savant-1.4'],
    ['muse-ember-1.1', 'infron:meta-ai/muse-ember-1.1'],
    ['muse-glimmer-30b', 'infron:meta-ai/muse-glimmer-30b'],
    ['gemini-helium', 'openrouter:google/gemini-helium'],
    ['intellect-4', 'openrouter:prime-intellect/intellect-4'],
    ['mistral-5-nano', 'openrouter:mistralai/mistral-5-nano'],
    ['mistral-5-flash', 'openrouter:mistralai/mistral-5-flash'],
    ['glm-5-3-flash-260828', 'byteplus:byteplus/glm-5-3-flash-260828'],
    ['deepseek-v4-1-flash-261017', 'byteplus:byteplus/deepseek-v4-1-flash-261017'],
    ['deepseek-v4.1-flash-1214', 'openrouter:deepseek/deepseek-v4.1-flash-1214'],
    ['deepseek-v4-1-flash-economy-261017', 'byteplus:byteplus/deepseek-v4-1-flash-economy-261017'],
    ['deepseek-v4-1-flash-260910', 'byteplus:byteplus/deepseek-v4-1-flash-260910'],
    ['deepseek-v4-pro-ga-260813', 'byteplus:byteplus/deepseek-v4-pro-ga-260813'],
    ['seed-2-0-mini-260428', 'byteplus:byteplus/seed-2-0-mini-260428'],
    ['dola-seed-2-1-turbo-260628', 'byteplus:byteplus/dola-seed-2-1-turbo-260628'],
    ['kimi-k2.7-code-highspeed', 'moonshotai:moonshotai/kimi-k2.7-code-highspeed'],
    ['seed-2-0-code-preview-260328', 'byteplus:byteplus/seed-2-0-code-preview-260328'],
    ['seed-2-0-pro-260328', 'byteplus:byteplus/seed-2-0-pro-260328'],
    ['glm-5-2-260617', 'byteplus:byteplus/glm-5-2-260617'],
    ['qwen-max', 'alibaba:qwen/qwen-max'],
    ['qwen3-omni-flash', 'alibaba:qwen/qwen3-omni-flash'],
    ['qwen3.5-omni-plus', 'alibaba:qwen/qwen3.5-omni-plus'],
    ['qwen-plus-2025-12-01', 'alibaba:qwen/qwen-plus-2025-12-01'],
    ['glm-5.2-fast-preview', 'alibaba:zhipu/glm-5.2-fast-preview'],
    ['glm-4.6', 'z-ai:z-ai/glm-4.6'],
    ['glm-4.7', 'z-ai:z-ai/glm-4.7'],
    ['glm-5', 'z-ai:z-ai/glm-5'],
    ['glm-5.1', 'z-ai:z-ai/glm-5.1'],
    ['glm-5.3', 'z-ai:z-ai/glm-5.3'],
    ['gemini-2.5-flash', 'google:google/gemini-2.5-flash'],
    ['gemini-3-flash-preview', 'google:google/gemini-3-flash-preview'],
    ['mistral-large-4', 'mistralai:mistralai/mistral-large-4'],
    ['mistral-large-2512', 'mistralai:mistralai/mistral-large-2512'],
    ['codestral-2508', 'mistralai:mistralai/codestral-2508'],
    ['qwen-plus-2025-01-25', 'alibaba:qwen/qwen-plus-2025-01-25'],
    ['qwen-plus-2025-04-28', 'alibaba:qwen/qwen-plus-2025-04-28'],
    ['qwen3.5-plus-2026-02-15', 'alibaba:qwen/qwen3.5-plus-2026-02-15'],
    ['qwen3.5-plus-2026-04-20', 'alibaba:qwen/qwen3.5-plus-2026-04-20'],
    ['gpt-6-luna', 'openai:openai/gpt-6-luna'],
    ['gpt-4.1', 'openai:openai/gpt-4.1'],
    ['gemini-4-neon', 'google:google/gemini-4-neon'],
    ['gpt-4o-2024-11-20', 'openai:openai/gpt-4o-2024-11-20'],
    ['qwen3-vl-plus', 'alibaba:qwen/qwen3-vl-plus'],
    ['glm-5.3-flashx', 'z-ai:z-ai/glm-5.3-flashx'],
    ['qwen-plus', 'alibaba:qwen/qwen-plus'],
    ['gemini-3.1-flash-lite', 'google:google/gemini-3.1-flash-lite'],
    ['deepseek-v4-pro-0813', 'alibaba:deepseek/deepseek-v4-pro-0813'],
    ['minimax-m3.1-flash', 'minimax:minimax/minimax-m3.1-flash'],
    ['qwen3.5-omni-flash', 'alibaba:qwen/qwen3.5-omni-flash'],
    ['gemini-3.5-flash', 'google:google/gemini-3.5-flash'],
    ['deepseek-v4-flash-0731', 'alibaba:deepseek/deepseek-v4-flash-0731'],
    ['qwen3.8-omni-flash', 'alibaba:qwen/qwen3.8-omni-flash'],
    ['kimi-k2.6', 'moonshotai:moonshotai/kimi-k2.6'],
    ['gemini-4-hydrogen', 'google:google/gemini-4-hydrogen'],
    ['qwen4-max', 'alibaba:qwen/qwen4-max'],
    ['qwen3.8-max-0902', 'alibaba:qwen/qwen3.8-max-0902'],
    ['qwen4-35b-a3b', 'infron:qwen/qwen4-35b-a3b'],
    ['kimi-k3.1-pro-highspeed', 'moonshotai:moonshotai/kimi-k3.1-pro-highspeed'],
    ['qwen3.8-max', 'alibaba:qwen/qwen3.8-max'],
    ['qwen3.7-max-2026-05-17', 'alibaba:qwen/qwen3.7-max-2026-05-17'],
    ['qwen3.7-max', 'alibaba:qwen/qwen3.7-max'],
    ['qwen3.7-flash', 'alibaba:qwen/qwen3.7-flash'],
    ['qwen3.6-flash', 'alibaba:qwen/qwen3.6-flash'],
    ['qwen3.6-plus', 'alibaba:qwen/qwen3.6-plus'],
    ['qwen3.5-plus', 'alibaba:qwen/qwen3.5-plus'],
    ['qwen3.5-122b-a10b', 'alibaba:qwen/qwen3.5-122b-a10b'],
    ['qwen3.5-397b-a17b', 'alibaba:qwen/qwen3.5-397b-a17b'],
    ['qwen-flash', 'alibaba:qwen/qwen-flash'],
    ['gemini-3.7-flash', 'google:google/gemini-3.7-flash'],
    ['gpt-4o-mini', 'openai:openai/gpt-4o-mini'],
    ['qwen3.5-flash', 'alibaba:qwen/qwen3.5-flash'],
    ['qwen3.5-27b', 'alibaba:qwen/qwen3.5-27b'],
    ['qwen3.5-35b-a3b', 'alibaba:qwen/qwen3.5-35b-a3b'],
  ])('pins %s for both ordinary and streamed chat',async(id,nativeId)=>{
    const f=vi.fn()
      .mockResolvedValueOnce(Response.json({result:{message:{content:'Hi'}}}))
      .mockResolvedValueOnce(new Response('{"type":"text","text":"Hi"}\n{"type":"usage","finish_reason":"stop"}\n'));
    vi.stubGlobal('fetch',f);
    const p=new PuterProvider();
    expect((await p.chatCompletion('test',messages,id)).model).toBe(id);
    const chunks=[];for await(const chunk of p.streamChatCompletion('test',messages,id)) chunks.push(chunk);
    expect(chunks.at(-1)?.choices[0].finish_reason).toBe('stop');
    expect(f.mock.calls.map(([,init])=>JSON.parse(init.body).args)).toEqual([
      expect.objectContaining({model:nativeId,stream:false,refusalFallback:false}),
      expect.objectContaining({model:nativeId,stream:true,refusalFallback:false}),
    ]);
  });
  it('pins issuer, native ID and refusal behavior; preserves returned usage',async()=>{
    const f=vi.fn().mockResolvedValue(Response.json({result:{message:{content:[{text:'Hi'}]},usage:{prompt_tokens:2,completion_tokens:1}}}));
    vi.stubGlobal('fetch',f);
    const r=await new PuterProvider().chatCompletion('unit-test',messages,model);
    expect(r.choices[0].message.content).toBe('Hi');expect(r.usage.total_tokens).toBe(3);
    expect(f.mock.calls[0][0]).toBe('https://api.puter.com/drivers/call');
    expect(JSON.parse(f.mock.calls[0][1].body).args).toMatchObject({model:'google:google/gemini-3.8-flash',refusalFallback:false,stream:false});
  });
  it('does not accept substituted or unknown models',async()=>{
    const f=vi.fn().mockResolvedValue(Response.json({result:{usageDetails:{fallbackModel:'other'},message:{content:'valid-looking'}}}));
    vi.stubGlobal('fetch',f);const p=new PuterProvider();
    await expect(p.chatCompletion('test',messages,model)).rejects.toThrow('substituted');
    await expect(p.chatCompletion('test',messages,'constructor')).rejects.toThrow('Unsupported');expect(f).toHaveBeenCalledTimes(1);
  });
  it('decodes split native NDJSON and rejects a truncated or fallback stream',async()=>{
    const p=new PuterProvider();
    for(const [suffix,valid] of [['{"type":"usage","finish_reason":"stop"}',true],['',false],['{"type":"refusal_fallback"}',false]] as const){
      const data=['{"type":"te','xt","text":"Hi"}\n',suffix];
      vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response(new ReadableStream({start(c){data.forEach(x=>c.enqueue(new TextEncoder().encode(x)));c.close();}}))));
      const read=async()=>{const out=[];for await(const c of p.streamChatCompletion('test',messages,model))out.push(c);return out;};
      if(valid)expect((await read()).at(-1)?.choices[0].finish_reason).toBe('stop');else await expect(read()).rejects.toThrow();
    }
  });
  it('rejects an oversized frame even when its newline arrives in the same chunk',async()=>{
    const frame=JSON.stringify({type:'text',text:'x'.repeat(2_000_001)})+'\n';
    const stream=frame+'{"type":"usage","finish_reason":"stop"}\n';
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response(stream)));
    const read=async()=>{const chunks=[];for await(const chunk of new PuterProvider().streamChatCompletion('test',messages,model))chunks.push(chunk);return chunks;};
    await expect(read()).rejects.toThrow('Oversized Puter stream frame');
  });
  it('keeps translation and extraction routes out of chat and routing policy',()=>{
    for(const [platform,id] of [['xkiro','cohere/command-a-translate'],['cloudflare','@cf/meta/m2m100-1.2b']] as const){
      expect(specialistTask(id,platform)).toBe('translation');expect(specialistTask(id,'ovh')).toBeUndefined();
      expect(autoRegistrable([{id,ownedBy:null}],platform).accepted).toHaveLength(0);
    }
    expect(isClairic('@cf/cloudflare/clairic-flash')).toBe(true);expect(isClairic('other')).toBe(false);
  });
});

// Issue #2271 item 4: a Puter stream must outlive the 90 s chat timeout while
// tokens arrive, and stop on a mid-stream stall like every other stream.
describe('Puter stream deadlines',()=>{
  const enc=new TextEncoder(),frame=(o:unknown)=>enc.encode(JSON.stringify(o)+'\n');
  const ENV=['PROVIDER_STREAM_STALL_TIMEOUT_MS','PROVIDER_STREAM_STALL_TIMEOUT_PUTER','PROVIDER_TIMEOUT_PUTER'];
  const saved:Record<string,string|undefined>={};
  beforeEach(()=>{vi.useFakeTimers();for(const k of ENV){saved[k]=process.env[k];delete process.env[k];}});
  afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();for(const k of ENV){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k];}});
  /** A fetch whose body errors with the request signal's reason, as undici does. */
  function wiredFetch(produce:(c:ReadableStreamDefaultController<Uint8Array>)=>void){
    return vi.fn(async(_url:string,init:RequestInit)=>new Response(new ReadableStream<Uint8Array>({start(c){
      init.signal?.addEventListener('abort',()=>{try{c.error(init.signal!.reason);}catch{/* closed */}},{once:true});
      produce(c);
    }})));
  }
  /** One text frame every 10 s for `count` frames, then usage (unless `stallAfter`). */
  function ticking(count:number,stallAfter=false){
    return wiredFetch(c=>{
      for(let i=0;i<count;i++)setTimeout(()=>{try{c.enqueue(frame({type:'text',text:'t'+i}));}catch{/* errored */}},i*10_000);
      if(!stallAfter)setTimeout(()=>{try{c.enqueue(frame({type:'usage',finish_reason:'stop'}));c.close();}catch{/* errored */}},count*10_000);
    });
  }
  const settle=<T,>(p:Promise<T>)=>p.then(v=>({ok:true as const,v}),(e:unknown)=>({ok:false as const,e:e as Error}));
  const collect=async(it:AsyncGenerator<ChatCompletionChunk>)=>{const out:ChatCompletionChunk[]=[];for await(const c of it)out.push(c);return out;};

  it('does not cut a stream that keeps sending past the 90 s chat timeout',async()=>{
    vi.stubGlobal('fetch',ticking(15));
    const done=settle(collect(new PuterProvider().streamChatCompletion('test',messages,model)));
    await vi.advanceTimersByTimeAsync(160_000);
    const r=await done;
    if(!r.ok)throw r.e;
    expect(r.v.filter(c=>c.choices[0].delta.content).length).toBe(15);
    expect(r.v.at(-1)?.choices[0].finish_reason).toBe('stop');
  });
  it('aborts a stream that stalls mid-way at the stall timeout, as a retryable timeout',async()=>{
    vi.stubGlobal('fetch',ticking(2,true));
    // A long chat timeout so only the stall watchdog can end this stream.
    const done=settle(collect(new PuterProvider().streamChatCompletion('test',messages,model,{timeoutMs:300_000})));
    let finished=false;void done.then(()=>{finished=true;});
    await vi.advanceTimersByTimeAsync(10_000+89_000);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(finished).toBe(true);
    const r=await done;
    expect(r.ok).toBe(false);
    if(r.ok)return;
    expect(r.e.message).toMatch(/Puter stream stalled: no data for 90000ms/);
    expect(classifyAttemptError(r.e)).toBe('timeout');
    expect(isRetryableError(r.e)).toBe(true);
  });
  it('gives the first byte the chat timeout when it is longer than the stall budget',async()=>{
    vi.stubGlobal('fetch',wiredFetch(()=>{}));
    const done=settle(collect(new PuterProvider().streamChatCompletion('test',messages,model,{timeoutMs:120_000})));
    let finished=false;void done.then(()=>{finished=true;});
    await vi.advanceTimersByTimeAsync(119_000);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(finished).toBe(true);
    const r=await done;
    expect(r.ok).toBe(false);
    if(!r.ok){expect(r.e.message).toMatch(/first-byte timeout/);expect(classifyAttemptError(r.e)).toBe('timeout');}
  });
  it('still stops the stream when the client goes away',async()=>{
    vi.stubGlobal('fetch',ticking(15));
    const client=new AbortController();
    const done=settle(collect(new PuterProvider().streamChatCompletion('test',messages,model,{signal:client.signal})));
    await vi.advanceTimersByTimeAsync(25_000);
    client.abort(newClientAbortError());
    await vi.advanceTimersByTimeAsync(0);
    const r=await done;
    expect(r.ok).toBe(false);
    if(!r.ok)expect(isClientAbortError(r.e)).toBe(true);
  });
  it('keeps the whole-request deadline on a non-stream body that never finishes',async()=>{
    vi.stubGlobal('fetch',wiredFetch(c=>c.enqueue(enc.encode('{"result":'))));
    const done=settle(new PuterProvider().chatCompletion('test',messages,model));
    let finished=false;void done.then(()=>{finished=true;});
    await vi.advanceTimersByTimeAsync(89_000);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(finished).toBe(true);
    const r=await done;
    expect(r.ok).toBe(false);
    if(!r.ok)expect(classifyAttemptError(r.e)).toBe('timeout');
  });
});
