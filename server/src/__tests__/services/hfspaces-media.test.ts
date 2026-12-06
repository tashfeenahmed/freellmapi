import { beforeEach, describe, expect, it, vi } from 'vitest';
import { proxyFetch } from '../../lib/proxy.js';
import { spacesImage, spacesVideo } from '../../services/media-hfspaces.js';
vi.mock('../../lib/proxy.js', async (original) => ({
  ...await original<typeof import('../../lib/proxy.js')>(), proxyFetch: vi.fn(),
}));
const transport = vi.mocked(proxyFetch);
const prompt = 'A boat floating on a pond.';
const routes = [
  ['Tongyi-MAI/Z-Image-Turbo','generate','png'],
  ['black-forest-labs/FLUX.2-klein-4B','infer','webp'],
  ['Lightricks/LTX-Video-0.9.8-13B-distilled','text_to_video','mp4'],
] as const;
function setup(ep:string, ext:string, settings:{foreign?:boolean;pro?:boolean;quota?:boolean}={}) {
  const media=Buffer.alloc(64);
  if(ext==='png')Buffer.from([137,80,78,71,13,10,26,10]).copy(media);
  if(ext==='webp'){media.write('RIFF');media.write('WEBP',8);}
  if(ext==='mp4')media.write('ftyp',4);
  transport.mockImplementation(async(url,init)=>{
    const u=new URL(String(url));expect(init?.redirect).toBe('error');
    const header=new Headers(init?.headers).get('authorization');
    if(u.hostname==='huggingface.co'){
      expect(header).toBe('Bearer unit-test');
      if(u.pathname==='/api/whoami-v2')return Response.json({type:'user',isPro:!!settings.pro});
      expect(u.pathname).toMatch(/^\/api\/spaces\/[^/]+\/[^/]+\/jwt$/);return Response.json({token:'abc.def.ghi'});
    }
    expect(u.hostname).toMatch(/\.hf\.space$/);expect(header).toBeNull();expect(u.searchParams.get('__sign')).toBe('abc.def.ghi');
    if(u.pathname==='/gradio_api/call/'+ep){expect(JSON.parse(String(init?.body)).data[0]).toBe(prompt);return Response.json({event_id:'test123'});}
    if(u.pathname==='/gradio_api/call/'+ep+'/test123'){
      if(settings.quota)return new Response('event: error\ndata: "GPU quota exhausted"\n\n');
      const file={url:(settings.foreign?'https://elsewhere.invalid':u.origin)+'/gradio_api/file=/tmp/gradio/abc123/output.'+ext};
      const data=ext==='png'?[[{image:file}]]:ext==='mp4'?[{video:file}]:[file];
      return new Response('event: heartbeat\ndata: null\n\nevent: complete\ndata: '+JSON.stringify(data)+'\n\n');
    }
    expect(u.pathname).toMatch(/^\/gradio_api\/file=/);return new Response(new Uint8Array(media));
  });
  return media;
}
describe('Hugging Face Spaces public media routes',()=>{
  beforeEach(()=>{transport.mockReset();});
  it.each(routes)('pins %s and keeps the personal token on the Hub',async(id,ep,ext)=>{
    const media=setup(ep,ext);if(ext==='mp4')expect((await spacesVideo(id,'unit-test',{prompt})).video).toEqual(media);
    else expect(await spacesImage(id,'unit-test',{prompt})).toEqual([{b64_json:media.toString('base64')}]);
    expect(transport).toHaveBeenCalledTimes(5);
  });
  it('does not follow a publisher-supplied foreign file URL',async()=>{
    setup('infer','webp',{foreign:true});await expect(spacesImage(routes[1][0],'unit-test',{prompt})).rejects.toThrow('Invalid Space output');expect(transport).toHaveBeenCalledTimes(4);
  });
  it('does not submit on a paid account or fall back anonymously',async()=>{
    setup('infer','webp',{pro:true});await expect(spacesImage(routes[1][0],'unit-test',{prompt})).rejects.toMatchObject({status:403});expect(transport).toHaveBeenCalledTimes(1);
  });
  it('passes quota exhaustion to the router without resubmitting',async()=>{
    setup('infer','webp',{quota:true});await expect(spacesImage(routes[1][0],'unit-test',{prompt})).rejects.toMatchObject({status:429});expect(transport).toHaveBeenCalledTimes(4);
  });
  it('rejects unknown spaces and unsupported video settings before calling upstream',async()=>{
    await expect(spacesImage('arbitrary/id','no-key',{prompt})).rejects.toMatchObject({status:400});
    await expect(spacesVideo(routes[2][0],'no-key',{prompt,duration:20})).rejects.toMatchObject({status:400});expect(transport).not.toHaveBeenCalled();
  });
});
