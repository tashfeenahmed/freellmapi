import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { routeRequest } from '../../services/router.js';
import { getProvider } from '../../providers/index.js';
import { DailyGateway, megaRankId, parseMegaRanks } from '../../providers/daily-gateways.js';
import { runRerank } from '../../services/rerank.js';
import { inferPoolForPlatform } from '../../services/provider-quota.js';
import { isBuiltinDiscoveryEligible } from '../../services/builtin-model-discovery.js';

beforeEach(()=>{process.env.ENCRYPTION_KEY='0'.repeat(64);initDb(':memory:');});
afterEach(()=>{vi.restoreAllMocks();getDb().close();});
describe('renewing BYOK gateways',()=>{
  it('does not seed, discover, or confuse their quota pools',()=>{
    for(const p of ['meganova','voidai','munito'] as const){
      expect(getProvider(p)).toBeInstanceOf(DailyGateway);
      expect(isBuiltinDiscoveryEligible(getDb(),p)).toBe(false);
      for(const table of ['models','embedding_models','media_models'])
        expect(getDb().prepare('SELECT id FROM '+table+' WHERE platform=?').all(p)).toEqual([]);
    }
    expect(inferPoolForPlatform('voidai','a')).toBe(inferPoolForPlatform('voidai','b'));
    expect(inferPoolForPlatform('meganova','a')).not.toBe(inferPoolForPlatform('meganova','b'));
  });
  it('keeps MegaNova out of auto and sticky fallback, but honors an explicit pin',()=>{
    const db=getDb(),e=encrypt('synthetic'),model='meganova-ai/manta-mini-1.0';
    const row=db.prepare("SELECT id FROM models WHERE platform='google' LIMIT 1").get() as {id:number};
    db.prepare("UPDATE models SET platform='meganova', model_id=?, enabled=1 WHERE id=?").run(model,row.id);
    db.prepare("INSERT INTO api_keys(platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES('meganova','test',?,?,?,'healthy',1)").run(e.encrypted,e.iv,e.authTag);
    expect(()=>routeRequest(10,undefined,row.id)).toThrow();
    expect(routeRequest(10,undefined,row.id,false,false,undefined,undefined,false,undefined,0,undefined,undefined,model).modelId).toBe(model);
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
  it('pins Munito to flex at the fixed endpoint and rejects the held route before dispatch', async () => {
    const api = new DailyGateway('munito');
    const model = 'qwen/qwen3.8-27b';
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({
      model, choices: [{index: 0, message: {role: 'assistant', content: 'ok'}, finish_reason: 'stop'}],
    }));
    expect(api.supportsKeyValidation).toBe(false); // The upstream model list is public.
    await expect(api.chatCompletion('test', [], 'deepseek-ai/deepseek-v4.1-flash-1017')).rejects.toThrow();
    await expect(api.chatCompletion('no-key', [], model)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    await api.chatCompletion('test', [{role: 'user', content: 'hi'}], model);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://api.munito.ai/inference/v1/chat/completions');
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('munito-service-tier')).toBe('flex');
    expect(inferPoolForPlatform('munito', model)).not.toBe(inferPoolForPlatform('munito', 'google/gemma-4-12b'));
  });
  it('never yields a substituted Munito model to a streaming client', async () => {
    const api = new DailyGateway('munito');
    const event = {model: 'wrong', choices: [{index: 0, delta: {content: 'wrong'}, finish_reason: null}]};
    vi.spyOn(global,'fetch').mockResolvedValue(new Response('data: '+JSON.stringify(event)+'\n\ndata: [DONE]\n\n'));
    const stream = api.streamChatCompletion('test', [{role:'user', content:'hi'}], 'google/gemma-4-12b');
    await expect(stream.next()).rejects.toThrow(/different/);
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
