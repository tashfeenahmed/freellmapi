import { beforeEach, describe, expect, it, vi } from 'vitest';
import { proxyFetch } from '../../lib/proxy.js';
import { apifyImage, apifyVideo } from '../../services/media-apify.js';
vi.mock('../../lib/proxy.js', async (original) => ({...await original<typeof import('../../lib/proxy.js')>(),proxyFetch:vi.fn()}));
const http=vi.mocked(proxyFetch),prompt='A small sailboat';
const cases=[
  {model:'google/nano-banana-2-lite',actor:'pnda~nano-banana-generator',cap:'0.133',event:'image-standard'},
  {model:'openai/gpt-image-2',actor:'pnda~gpt-image-generator',cap:'0.803',event:'image-ultra'},
  {model:'MiniMax H3 Max Turbo',actor:'borderless~h3-max-turbo-video',cap:'0.178',event:'video-second-480p'},
];
function setup(c:typeof cases[number], overrides:Record<string,unknown>={}){
  const video=c.model==='MiniMax H3 Max Turbo', record='/v2/key-value-stores/store/records/output', media=Buffer.alloc(64);
  if(video)media.write('ftyp',4);else if(c.model.startsWith('google'))Buffer.from([255,216,255]).copy(media);else Buffer.from([137,80,78,71,13,10,26,10]).copy(media);
  http.mockImplementation(async(url,init)=>{
    const u=new URL(String(url));expect(u.origin).toBe('https://api.apify.com');
    if(u.pathname==='/v2/users/me')return Response.json({data:{isPaying:false,plan:{id:'FREE'}}});
    if(u.pathname==='/v2/users/me/limits')return Response.json({data:{limits:{maxMonthlyUsageUsd:5},current:{monthlyUsageUsd:1}}});
    if(init?.method==='POST'){
      expect(u.pathname).toBe('/v2/acts/'+c.actor+'/runs');expect(Object.fromEntries(u.searchParams)).toEqual({timeout:'240',permissionLevel:'LIMITED_PERMISSIONS',maxTotalChargeUsd:c.cap});
      expect(JSON.parse(String(init.body))).toEqual(video?{prompt,resolution:'480p',durationSeconds:5,aspectRatio:'16:9'}:{prompt,model:c.model,aspectRatio:'1:1',numberOfVariants:1,optimizePrompt:false,qualityScore:false});
      return Response.json({data:{id:'run',status:'SUCCEEDED',defaultDatasetId:'ds',defaultKeyValueStoreId:'store'}});
    }
    if(u.pathname==='/v2/datasets/ds/items')return Response.json([{model:c.model,success:true,freePlan:true,chargedUnits:1,chargedEvent:c.event,durationSeconds:5,[video?'videoUrl':'imageUrl']:u.origin+record,...overrides}]);
    expect(u.pathname).toBe(record);return new Response(new Uint8Array(media));
  });
  return video?()=>apifyVideo(c.model,'test',{prompt}):()=>apifyImage(c.model,'test',{prompt});
}
describe('Apify capped media configurations',()=>{
  beforeEach(()=>{http.mockReset();});
  it.each(cases)('accepts only the pinned configuration for $model',async c=>{await expect(setup(c)()).resolves.toBeDefined();expect(http).toHaveBeenCalledTimes(5);});
  it.each(cases)('rejects a substituted output for $model',async c=>{await expect(setup(c,{model:'something-else'})()).rejects.toMatchObject({status:502});expect(http).toHaveBeenCalledTimes(4);});
  it('rejects an unexpected billing class',async()=>{await expect(setup(cases[0],{chargedEvent:'image-ultra'})()).rejects.toMatchObject({status:502});});
});
