import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { routeRequest } from '../../services/router.js';
import { getProvider } from '../../providers/index.js';
import { DailyGateway, megaRankId, parseMegaRanks } from '../../providers/daily-gateways.js';
import { runDecision } from '../../services/decision.js';
import { runRerank } from '../../services/rerank.js';
import { inferPoolForPlatform } from '../../services/provider-quota.js';
import { isBuiltinDiscoveryEligible } from '../../services/builtin-model-discovery.js';

beforeEach(()=>{process.env.ENCRYPTION_KEY='0'.repeat(64);initDb(':memory:');});
afterEach(()=>{vi.restoreAllMocks();getDb().close();});
describe('renewing BYOK gateways',()=>{
  it('does not seed, discover, or confuse their quota pools',()=>{
    for(const p of ['meganova','voidai','munito','kado'] as const){
      expect(getProvider(p)).toBeInstanceOf(DailyGateway);
      expect(isBuiltinDiscoveryEligible(getDb(),p)).toBe(false);
      for(const table of ['models','embedding_models','media_models'])
        expect(getDb().prepare('SELECT id FROM '+table+' WHERE platform=?').all(p)).toEqual([]);
    }
    expect(inferPoolForPlatform('voidai','a')).toBe(inferPoolForPlatform('voidai','b'));
    expect(inferPoolForPlatform('meganova','a')).not.toBe(inferPoolForPlatform('meganova','b'));
  });
  it.each([['meganova','meganova-ai/manta-mini-1.0'],['kado','kado'],
    ['kilo','nvidia/nemotron-3-ultra-550b-a55b:free'],
    ['kilo','reflection/beam-contributor'],['kilo','liquid/lfm-3-1.7b:free']])('keeps %s out of auto and sticky fallback, but honors an explicit pin',(platform,model)=>{
    const db=getDb(),e=encrypt('synthetic');
    // Kilo has unrelated seeded routes; only the row under test should be available.
    db.prepare('UPDATE models SET enabled=0').run();
    const row=db.prepare("SELECT id FROM models WHERE platform='google' LIMIT 1").get() as {id:number};
    db.prepare("UPDATE models SET platform=?, model_id=?, enabled=1 WHERE id=?").run(platform,model,row.id);
    db.prepare("INSERT INTO api_keys(platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES(?,'test',?,?,?,'healthy',1)").run(platform,e.encrypted,e.iv,e.authTag);
    expect(()=>routeRequest(10,undefined,row.id)).toThrow();
    const pinned = (name: string) => routeRequest(10,undefined,row.id,false,false,undefined,undefined,false,undefined,0,undefined,undefined,name);
    if (platform === 'kilo') {
      expect(() => pinned(model)).toThrow();
      expect(() => pinned('openrouter:' + model)).toThrow();
    }
    expect(pinned(platform === 'kilo' ? 'kilo:' + model : model).modelId).toBe(model);
    if (platform === 'meganova' || platform === 'kado') {
      expect(pinned(`${platform}:${model}`).modelId).toBe(model);
      expect(() => pinned(`other:${model}`)).toThrow();
    }
  });
  it('rejects unknown IDs without spending credits or treating public discovery as auth',async()=>{
    const fetch=vi.spyOn(global,'fetch');const api=new DailyGateway('meganova');
    expect(api.supportsKeyValidation).toBe(false);
    await expect(api.validateKey('test')).rejects.toThrow();
    await expect(api.chatCompletion('test',[],'paid-model')).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
  it('rejects a provider substitution',async()=>{
    vi.spyOn(global,'fetch').mockResolvedValue(Response.json({id:'c',model:'other',choices:[{index:0,message:{role:'assistant',content:'ok'},finish_reason:'stop'}]}));
    await expect(new DailyGateway('voidai').chatCompletion('test', [{role:'user',content:'hi'}],'gpt-4o-mini')).rejects.toThrow(/different/);
  });
  it.each([
    'deepseek-v4.1-flash-1214', 'deepseek-v4-flash-0731', 'kimi-k2.7-code',
    'qwen3.8-27b', 'qwen3.8-2.4t-a95b',
  ])('pins VoidAI %s and rejects a substituted stream before yielding text', async model => {
    const api = new DailyGateway('voidai');
    const messages = [{role: 'user' as const, content: 'hi'}];
    const fallback = {model: 'deepseek-v4.1-flash', choices: [{index: 0, delta: {content: 'wrong'}, finish_reason: null}]};
    const fetch = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(Response.json({
        model, choices: [{index: 0, message: {role: 'assistant', content: 'ok'}, finish_reason: 'stop'}],
      }))
      .mockResolvedValueOnce(new Response('data: '+JSON.stringify(fallback)+'\n\ndata: [DONE]\n\n'));
    expect((await api.chatCompletion('test', messages, model)).model).toBe(model);
    await expect(api.streamChatCompletion('test', messages, model).next()).rejects.toThrow(/different/);
    expect(fetch.mock.calls.map(([,init]) => JSON.parse(String(init?.body)).model)).toEqual([model, model]);
  });
  it.each([
    'deepseek-ai/deepseek-v4.1-flash-1017',
    'deepseek-ai/deepseek-v4.1-flash-1214',
    'qwen/qwen4-35b-a3b',
  ])('pins Munito %s to flex and rejects unknown routes before dispatch', async model => {
    const api = new DailyGateway('munito');
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({
      model, choices: [{index: 0, message: {role: 'assistant', content: 'ok'}, finish_reason: 'stop'}],
    }));
    expect(api.supportsKeyValidation).toBe(false); // The upstream model list is public.
    await expect(api.chatCompletion('test', [], 'unapproved-model')).rejects.toThrow();
    await expect(api.chatCompletion('no-key', [], model)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    await api.chatCompletion('test', [{role: 'user', content: 'hi'}], model);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://api.munito.ai/inference/v1/chat/completions');
    expect(JSON.parse(String(init?.body)).model).toBe(model);
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('munito-service-tier')).toBe('flex');
    expect(inferPoolForPlatform('munito', model)).not.toBe(inferPoolForPlatform('munito', 'google/gemma-4-12b'));
  });
  it('requires per-user opt-in before transmitting anything to Kado', async () => {
    const api=new DailyGateway('kado'), msgs=[{role:'user' as const,content:'hello'}];
    const fetch=vi.spyOn(global,'fetch');
    await expect(api.chatCompletion('test',msgs,'kado')).rejects.toThrow(/explicitly selected/);
    await expect(api.streamChatCompletion('test',msgs,'kado').next()).rejects.toThrow(/explicitly selected/);
    await expect(api.chatCompletion('test',msgs,'kado-overflow',{kadoSubject:'a'.repeat(64)})).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockResolvedValue(Response.json({model:'kado',choices:[{index:0,message:{role:'assistant',content:'hi'},finish_reason:'stop'}]}));
    await api.chatCompletion('test',msgs,'kado',{kadoSubject:'a'.repeat(64)});
    const [url,init]=fetch.mock.calls[0]!;
    expect(url).toBe('https://api.kado.so/v1/chat/completions');
    expect(JSON.parse(String(init?.body)).safety_identifier).toBe('a'.repeat(64));
    expect(init?.redirect).toBe('error');
  });
  it('never yields a substituted Munito model to a streaming client', async () => {
    const api = new DailyGateway('munito');
    const event = {model: 'wrong', choices: [{index: 0, delta: {content: 'wrong'}, finish_reason: null}]};
    vi.spyOn(global,'fetch').mockResolvedValue(new Response('data: '+JSON.stringify(event)+'\n\ndata: [DONE]\n\n'));
    const stream = api.streamChatCompletion('test', [{role:'user', content:'hi'}], 'google/gemma-4-12b');
    await expect(stream.next()).rejects.toThrow(/different/);
  });
  it('restricts Munito decisions to the declared choice on its signed catalog route', async () => {
    const db = getDb(), e = encrypt('synthetic'), model = 'perplexity-ai/pplx-decider-v1.3';
    const body = {state:'A blue bicycle.',questions:{color:{type:'choice' as const,instructions:'Pick the color',criteria:{red:'red',blue:'blue'}}}};
    db.prepare("INSERT INTO api_keys(platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES('munito','test',?,?,?,'healthy',1)").run(e.encrypted,e.iv,e.authTag);
    const fetch = vi.spyOn(global,'fetch');
    await expect(runDecision(body,{model})).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    db.prepare("INSERT INTO media_models(platform,model_id,display_name,modality,enabled,source) VALUES('munito',?,'Decider','decision',1,'catalog')").run(model);
    fetch.mockResolvedValueOnce(Response.json({model,answers:[{type:'choice',choice:'green'}]}));
    await expect(runDecision(body,{model})).rejects.toThrow();
    fetch.mockResolvedValueOnce(Response.json({model,answers:[{type:'choice',choice:'blue'}]}));
    expect((await runDecision(body,{model})).answers.color).toMatchObject({choice:'blue'});
    expect(fetch.mock.calls[0]?.[0]).toBe('https://api.munito.ai/inference/v1/decisions');
    expect(fetch.mock.calls[0]?.[1]?.redirect).toBe('error');
  });
  it('requires an enabled catalog-owned reranker before using the key',async()=>{
    const db=getDb(),e=encrypt('synthetic');
    db.prepare("INSERT INTO api_keys(platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES('meganova','test',?,?,?,'healthy',1)").run(e.encrypted,e.iv,e.authTag);
    const fetch=vi.spyOn(global,'fetch').mockImplementation(async()=>Response.json({results:[{index:1,relevance_score:0.9}]}));
    await expect(runRerank(megaRankId,'q',['a','b'])).rejects.toThrow();
    db.prepare("INSERT INTO media_models(platform,model_id,display_name,modality,enabled,source) VALUES('meganova',?,'BGE','decision',0,'catalog')").run(megaRankId);
    await expect(runRerank(megaRankId,'q',['a','b'])).rejects.toThrow();
    db.prepare("UPDATE media_models SET enabled=1 WHERE platform='meganova'").run();
    await expect(runRerank(undefined,'q',['a','b'])).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    expect((await runRerank(megaRankId,'q',['a','b'])).results[0]?.document).toBe('b');
    expect(fetch.mock.calls[0]?.[0]).toBe('https://api.meganova.ai/v1/rerank');
    expect(fetch.mock.calls[0]?.[1]?.redirect).toBe('error');
  });
  it('rejects duplicate indices, missing relevance scores and explicit identity mismatches',()=>{
    const r={index:0,relevance_score:0.8};
    for(const v of [{results:[r,r]},{results:[{index:1}]},{model:'other',results:[r]},{results:[{...r,index:3}]}]) expect(parseMegaRanks(v,2)).toBeNull();
  });
});
