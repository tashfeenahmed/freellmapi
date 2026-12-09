import { describe,it,expect,vi,afterEach } from 'vitest';
import {createApp} from '../../app.js';
import {initDb,getDb,getUnifiedApiKey} from '../../db/index.js';
import {applyCatalog} from '../../services/catalog-sync.js';
import {autoRegistrable} from '../../services/builtin-model-discovery.js';
import {listSpecialists} from '../../services/specialist-text.js';
import {encrypt} from '../../lib/crypto.js';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';

describe('explicit OVH text specialists',()=>{
  afterEach(()=>vi.unstubAllGlobals());
  it('isolates tasks from chat and discovery, forwards language fields and revokes access on downgrade',async()=>{
    process.env.ENCRYPTION_KEY='0'.repeat(64);initDb(':memory:');
    const ids=['Olala-v1.0-translate','Olala-v1.0-summarise'], tasks=['translation','summarization'];
    const cat={version:'2099.01.01',generatedAt:new Date().toISOString(),tier:'live' as const,models:[],quirks:[]};
    const specialists=ids.map((modelId,i)=>({platform:'ovh',modelId,displayName:modelId,enabled:true,task:tasks[i]}));
    applyCatalog(getDb(),{...cat,specialistTextModels:specialists});
    expect(listSpecialists()).toHaveLength(2);
    expect(getDb().prepare("SELECT id FROM models WHERE platform='ovh' AND model_id IN (?,?)").all(...ids)).toHaveLength(0);
    expect(autoRegistrable(ids.map(id=>({id,ownedBy:null})),'ovh').accepted).toEqual([]);
    const app=createApp().listen(0,'127.0.0.1');await once(app,'listening');
    const root='http://127.0.0.1:'+(app.address() as AddressInfo).port+'/v1/text/',real=globalThis.fetch;
    const http=(p:string,data?:unknown,key=getUnifiedApiKey())=>real(root+p,{method:data?'POST':'GET',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:data?JSON.stringify(data):undefined});
    const upstream=vi.fn(async(_url:unknown,req:RequestInit)=>{
      const b=JSON.parse(String(req.body));
      return b.stream?new Response('data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}}):Response.json({model:b.model,choices:[{message:{content:'La lune.'}}]});
    });vi.stubGlobal('fetch',upstream);
    try{
      expect((await http('models',undefined,'wrong')).status).toBe(401);
      expect((await (await http('models')).json()).data).toHaveLength(2);
      const data={model:ids[0],input:'The moon.',source_language:'en',target_language:'fr'};
      expect((await http('translate',{model:ids[0],input:'Hi'})).status).toBe(400);
      expect((await http('summarize',{model:ids[0],input:'Hi'})).status).toBe(404);
      expect((await http('summarize',{model:ids[1],input:'Hi',target_language:'fr'})).status).toBe(400);
      expect(upstream).not.toHaveBeenCalled();
      expect((await (await http('translate',data)).json()).output).toBe('La lune.');
      const [url,req]=upstream.mock.calls[0];expect(url).toBe('https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions');
      expect(JSON.parse(String(req.body))).toMatchObject({model:ids[0],source_language:'en',target_language:'fr'});
      expect(req.headers).not.toHaveProperty('Authorization');
      expect(await (await http('summarize',{model:ids[1],input:'Hi',stream:true})).text()).toContain('[DONE]');
      expect(JSON.parse(String(upstream.mock.calls[1][1].body)).messages).toEqual([
        {role:'system',content:expect.stringMatching(/Summarize the supplied text/)},{role:'user',content:'Hi'}
      ]);
      expect(JSON.parse(String(req.body)).messages).toEqual([{role:'user',content:'The moon.'}]);
      getDb().prepare('UPDATE media_models SET enabled=0 WHERE model_id=?').run(ids[0]);
      applyCatalog(getDb(),{...cat,specialistTextModels:specialists});
      expect((await http('translate',data)).status).toBe(404);
      applyCatalog(getDb(),{...cat,tier:'monthly'});expect(listSpecialists()).toHaveLength(0);
    }finally{app.close();getDb().close();}
  });
});

// #2269: the OVH call goes through proxyFetch, every upstream attempt writes a
// `requests` row, and the Blaze/xKiro prompt carries a real newline.
describe('specialist text proxy, logging and prompt',()=>{
  afterEach(()=>{vi.unstubAllGlobals();delete process.env.PROXY_REQUIRED_PLATFORMS;});
  const cat={version:'2099.01.01',generatedAt:new Date().toISOString(),tier:'live' as const,models:[],quirks:[]};
  async function setup(specialists:{platform:string;modelId:string;task:string}[]){
    process.env.ENCRYPTION_KEY='0'.repeat(64);initDb(':memory:');
    applyCatalog(getDb(),{...cat,specialistTextModels:specialists.map(s=>({...s,displayName:s.modelId,enabled:true}))});
    const app=createApp().listen(0,'127.0.0.1');await once(app,'listening');
    const root='http://127.0.0.1:'+(app.address() as AddressInfo).port+'/v1/text/',real=globalThis.fetch;
    const http=(p:string,data:unknown)=>real(root+p,{method:'POST',headers:{Authorization:'Bearer '+getUnifiedApiKey(),'Content-Type':'application/json'},body:JSON.stringify(data)});
    return {app,http};
  }
  const rows=()=>getDb().prepare('SELECT platform,model_id,key_id,status,request_type,input_tokens,output_tokens,error FROM requests ORDER BY id').all() as Record<string,unknown>[];
  const addKey=(platform:string,key:string)=>{const {encrypted,iv,authTag}=encrypt(key);return Number(getDb().prepare("INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES (?,'t',?,?,?,'healthy',1)").run(platform,encrypted,iv,authTag).lastInsertRowid);};

  it('refuses OVH under PROXY_REQUIRED_PLATFORMS=ovh instead of fetching directly, and logs the error',async()=>{
    const {app,http}=await setup([{platform:'ovh',modelId:'Olala-v1.0-translate',task:'translation'}]);
    const direct=vi.fn(async()=>Response.json({model:'Olala-v1.0-translate',choices:[{message:{content:'x'}}]}));vi.stubGlobal('fetch',direct);
    process.env.PROXY_REQUIRED_PLATFORMS='ovh';
    try{
      expect((await http('translate',{model:'Olala-v1.0-translate',input:'Hi',source_language:'en',target_language:'fr'})).status).toBe(502);
      expect(direct).not.toHaveBeenCalled();
      expect(rows()).toEqual([expect.objectContaining({platform:'ovh',model_id:'Olala-v1.0-translate',key_id:null,status:'error',request_type:'translation',error:expect.stringContaining('Outbound proxy required for ovh')})]);
    }finally{app.close();getDb().close();}
  });

  it('logs OVH translation and summarization rows on success and upstream error',async()=>{
    const {app,http}=await setup([{platform:'ovh',modelId:'Olala-v1.0-translate',task:'translation'},{platform:'ovh',modelId:'Olala-v1.0-summarise',task:'summarization'}]);
    let fail=false;
    vi.stubGlobal('fetch',vi.fn(async(_u:unknown,req:RequestInit)=>{
      const b=JSON.parse(String(req.body));
      if(fail)return new Response('busy',{status:503});
      return b.stream?new Response('data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}}):Response.json({model:b.model,choices:[{message:{content:'La lune est belle.'}}]});
    }));
    try{
      expect((await (await http('translate',{model:'Olala-v1.0-translate',input:'The moon is nice.',source_language:'en',target_language:'fr'})).json()).output).toBe('La lune est belle.');
      expect(await (await http('summarize',{model:'Olala-v1.0-summarise',input:'Hi',stream:true})).text()).toContain('[DONE]');
      fail=true;
      expect((await http('summarize',{model:'Olala-v1.0-summarise',input:'Hi'})).status).toBe(502);
      // No upstream call, no row: caller errors are not traffic.
      expect((await http('translate',{model:'Olala-v1.0-translate',input:'Hi'})).status).toBe(400);
      const r=rows();
      expect(r).toHaveLength(3);
      expect(r[0]).toMatchObject({platform:'ovh',status:'success',request_type:'translation',error:null});
      expect(r[0].input_tokens as number).toBeGreaterThan(0);expect(r[0].output_tokens as number).toBeGreaterThan(0);
      expect(r[1]).toMatchObject({status:'success',request_type:'summarization'});
      expect(r[2]).toMatchObject({status:'error',request_type:'summarization',error:'OVH returned HTTP 503'});
    }finally{app.close();getDb().close();}
  });

  it('sends a real newline to Blaze and logs the row against the provider key and monthly ledger',async()=>{
    const {app,http}=await setup([{platform:'blaze',modelId:'free/hunyuan-mt-7b',task:'translation'}]);
    const keyId=addKey('blaze','sk-blaze');
    let ok=true;
    const upstream=vi.fn(async(_u:unknown,req:RequestInit)=>ok?Response.json({model:JSON.parse(String(req.body)).model,choices:[{message:{content:'Bonjour'}}]}):new Response('no',{status:500}));
    vi.stubGlobal('fetch',upstream);
    try{
      expect((await (await http('translate',{model:'free/hunyuan-mt-7b',input:'Hello',source_language:'en',target_language:'fr'})).json()).output).toBe('Bonjour');
      expect(JSON.parse(String(upstream.mock.calls[0][1].body)).messages[0].content).toBe('Translate from en to fr. Return only the translation:\nHello');
      ok=false;
      expect((await http('translate',{model:'free/hunyuan-mt-7b',input:'Hello',source_language:'en',target_language:'fr'})).status).toBe(502);
      expect(rows()).toEqual([
        expect.objectContaining({platform:'blaze',model_id:'free/hunyuan-mt-7b',key_id:keyId,status:'success',request_type:'translation'}),
        expect.objectContaining({key_id:keyId,status:'error',request_type:'translation',error:'Translation unavailable: HTTP 500'}),
      ]);
      expect(getDb().prepare('SELECT requests FROM key_monthly_usage WHERE key_id=?').get(keyId)).toEqual({requests:1});
    }finally{app.close();getDb().close();}
  });
});
