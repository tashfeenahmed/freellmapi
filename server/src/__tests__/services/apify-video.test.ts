import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apifyVideo } from '../../services/media-apify.js';
import { proxyFetch } from '../../lib/proxy.js';
import { BlazeProvider } from '../../providers/blaze.js';
import { specialistTask } from '../../services/specialist-text.js';

vi.mock('../../lib/proxy.js', async (original) => ({
  ...await original<typeof import('../../lib/proxy.js')>(), proxyFetch: vi.fn(),
}));
const transport = vi.mocked(proxyFetch);
const ltx = 'lightricks/ltx-2-fast', kling = 'kwaivgi/kling-v2.5-turbo-pro';
const origin = 'https://api.apify.com', path = '/v2/key-value-stores/store1/records/result.mp4';
const sample = Buffer.alloc(32); sample.write('ftyp', 4);
function setup(model: string, settings: {plan?: string; cap?: number; usage?: number; output?: Record<string, unknown>} = {}) {
  const duration = model === ltx ? 6 : 5;
  transport.mockImplementation(async (url, init) => {
    const u = new URL(String(url)); expect(u.origin).toBe(origin);
    expect(init?.redirect).toBe('error'); expect(new Headers(init?.headers).get('authorization')).toBe('Bearer unit-test');
    if (u.pathname === '/v2/users/me') return Response.json({data:{plan:{id:settings.plan ?? 'FREE'},isPaying:false}});
    if (u.pathname === '/v2/users/me/limits') return Response.json({data:{limits:{maxMonthlyUsageUsd:settings.cap ?? 5},current:{monthlyUsageUsd:settings.usage ?? 0}}});
    if (u.pathname.endsWith('/runs')) {
      expect(u.pathname).toBe('/v2/acts/pnda~'+(duration === 6 ? 'ltx' : 'kling')+'-video-generator/runs');
      expect(u.searchParams.get('permissionLevel')).toBe('LIMITED_PERMISSIONS');
      expect(Number(u.searchParams.get('maxTotalChargeUsd'))).toBe(duration === 6 ? 1.22 : 1.77);
      expect(JSON.parse(String(init.body))).toMatchObject({model,duration,prompt:'Water',qualityScore:false,optimizePrompt:false});
      return Response.json({data:{id:'run1',status:'SUCCEEDED',defaultDatasetId:'dataset1',defaultKeyValueStoreId:'store1'}});
    }
    if (u.pathname === '/v2/datasets/dataset1/items') return Response.json([{model,success:true,freePlan:true,durationSeconds:duration,videoUrl:origin+path+'?ignored=1',...settings.output}]);
    expect(u.pathname).toBe(path); expect(u.search).toBe('');
    return new Response(new Uint8Array(sample));
  });
}
describe('Apify free video', () => {
  beforeEach(() => { transport.mockReset(); });
  it.each([ltx,kling])('submits one pinned, capped job and returns its MP4 for %s',async model=>{
    setup(model);expect(await apifyVideo(model,'unit-test',{prompt:'Water'})).toEqual({video:sample,contentType:'video/mp4'});
    expect(transport.mock.calls.filter(c=>c[1].method==='POST')).toHaveLength(1);
  });
  it.each([{plan:'PERSONAL'},{cap:50},{usage:4.5}])('rejects an ineligible account before submitting',async settings=>{
    setup(ltx,settings);await expect(apifyVideo(ltx,'unit-test',{prompt:'Water'})).rejects.toMatchObject({status:429});
    expect(transport.mock.calls.some(c=>c[1].method==='POST')).toBe(false);
  });
  it.each([{freePlan:false},{model:'different'},{status:'free-plan-limit'},{videoUrl:'https://example.com/movie.mp4'},{videoUrl:origin+path.replace('store1','store2')}])('rejects unverified results without following actor URLs',async output=>{
    setup(ltx,{output});await expect(apifyVideo(ltx,'unit-test',{prompt:'Water'})).rejects.toThrow();expect(transport).toHaveBeenCalledTimes(4);
  });
  it('rejects arbitrary actors and unsupported video settings without network calls',async()=>{
    await expect(apifyVideo('other','unit-test',{prompt:'Water'})).rejects.toMatchObject({status:400});
    await expect(apifyVideo(ltx,'unit-test',{prompt:'Water',duration:30})).rejects.toMatchObject({status:400});
    expect(transport).not.toHaveBeenCalled();
  });
  it('keeps Hunyuan out of ordinary chat and streaming even if manually registered',async()=>{
    const id='free/hunyuan-mt-7b', blaze=new BlazeProvider();
    expect(specialistTask(id,'blaze')).toBe('translation');expect(specialistTask(id,'electronhub')).toBeUndefined();
    await expect(blaze.chatCompletion('unused',[],id)).rejects.toThrow('translation endpoint');
    await expect(blaze.streamChatCompletion('unused',[],id).next()).rejects.toThrow('translation endpoint');
  });
});
