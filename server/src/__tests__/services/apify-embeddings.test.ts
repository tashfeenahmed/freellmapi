import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apifyEmbed } from '../../services/apify-embeddings.js';
import { proxyFetch } from '../../lib/proxy.js';

vi.mock('../../lib/proxy.js', () => ({ proxyFetch: vi.fn() }));
const fetcher = vi.mocked(proxyFetch), actor = '6uloxyKHk56CFpj3O';
const model = 'nomic-embed-text-v1.5', one = Array(768).fill(1), two = Array(768).fill(2);
const invoke = (query = false) => apifyEmbed(model, 'test', ['one','two'], 768, query);
function mock(opts: { paying?: boolean; usage?: number; pricing?: string; permission?: string; output?: unknown; runActor?: string } = {}) {
  fetcher.mockImplementation(async (url, init) => {
    const u = new URL(String(url));
    expect(u.origin).toBe('https://api.apify.com');
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test');
    if (u.pathname === '/v2/users/me') return Response.json({data:{plan:'FREE',isPaying:opts.paying ?? false}});
    if (u.pathname === '/v2/users/me/limits') return Response.json({data:{limits:{maxMonthlyUsageUsd:5},current:{monthlyUsageUsd:opts.usage ?? 0}}});
    if (u.pathname === '/v2/acts/'+actor) return Response.json({data:{id:actor,isPublic:true,actorPermissionLevel:opts.permission ?? 'LIMITED_PERMISSIONS',pricingInfos:opts.pricing ? [{pricingModel:opts.pricing}] : null}});
    if (u.pathname === '/v2/acts/'+actor+'/runs') {
      expect(Object.fromEntries(u.searchParams)).toEqual({timeout:'100',memory:'1024',build:'0.0.13',maxTotalChargeUsd:'0.025',permissionLevel:'LIMITED_PERMISSIONS'});
      return Response.json({data:{id:'run1',actId:opts.runActor ?? actor,status:'SUCCEEDED',defaultDatasetId:'dataset1',defaultKeyValueStoreId:'store1'}});
    }
    expect(u.pathname).toBe('/v2/key-value-stores/store1/records/embeddings');
    return Response.json(opts.output ?? {input_1:two,input_0:one});
  });
}
describe('Apify Free embeddings', () => {
  beforeEach(() => { fetcher.mockReset(); });
  it.each([false,true])('pins the build, preserves batch order (query=%s)', async query => {
    mock();
    expect(await invoke(query)).toEqual({vectors:[one,two],inputTokens:null});
    const posts = fetcher.mock.calls.filter(c => c[1]?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0][1]?.body))).toEqual({jsonData:{input_0:'one',input_1:'two'},taskType:query?'search_query':'search_document'});
  });
  it.each([{paying:true},{usage:4.99},{pricing:'PAY_PER_EVENT'},{permission:'FULL_PERMISSIONS'}])('never submits with ineligible funding or permissions (%j)', async opts => {
    mock(opts); await expect(invoke()).rejects.toThrow();
    expect(fetcher.mock.calls.some(c => c[1]?.method === 'POST')).toBe(false);
  });
  it.each([{input_0:one},{input_0:one,input_1:[2]},{input_0:one,input_1:Array(768).fill(0)}])('rejects invalid batches', async output => {
    mock({output}); await expect(invoke()).rejects.toThrow();
  });
  it('rejects a mismatched job identity without reading the store', async () => {
    mock({runActor:'other'}); await expect(invoke()).rejects.toThrow();
    expect(fetcher.mock.calls.some(c=>String(c[0]).includes('/records/'))).toBe(false);
  });
  it('rejects unverified models and dimensions without issuing requests', async () => {
    for (const [id,dim] of [['other',768],[model,512]] as const) await expect(apifyEmbed(id,'test',['a'],dim)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
