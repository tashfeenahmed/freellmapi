import { proxyFetch } from '../lib/proxy.js';
import { eligibleSpacesIdentity, SPACES_KEY_HINT } from '../providers/hfspaces.js';
import { MediaError, sniffImageMime, type ImageParams, type VideoParams } from './media.js';

type Route = { kind: 'image' | 'video'; space: string; host: string; endpoint: string; size: string; inputs: (prompt: string) => unknown[] };
const routes = new Map<string, Route>([
  ['black-forest-labs/flux-3-image-klein', {kind:'image', space:'black-forest-labs/flux-3-image-klein', host:'black-forest-labs-flux-3-image-klein.hf.space', endpoint:'image', size:'1024x1024', inputs: p => [p]}],
  ['Tongyi-MAI/Z-Image-Turbo', {kind:'image', space:'Tongyi-MAI/Z-Image-Turbo', host:'tongyi-mai-z-image-turbo.hf.space', endpoint:'generate', size:'1024x1024',
    inputs: p => [p,'1024x1024 ( 1:1 )',42,8,3,true,[]]}],
  ['black-forest-labs/FLUX.2-klein-4B', {kind:'image', space:'black-forest-labs/FLUX.2-klein-4B', host:'black-forest-labs-flux-2-klein-4b.hf.space', endpoint:'infer', size:'512x512',
    inputs: p => [p,[],'Distilled (4 steps)',0,true,512,512,4,1,false]}],
  ['Lightricks/LTX-Video-0.9.8-13B-distilled', {kind:'video', space:'Lightricks/ltx-video-distilled', host:'lightricks-ltx-video-distilled.hf.space', endpoint:'text_to_video', size:'704x512',
    inputs: p => [p,'worst quality, inconsistent motion, blurry, jittery, distorted',null,null,512,704,'text-to-video',2,9,42,true,1,false]}],
]);
const fail = (message: string, status = 502): never => { throw new MediaError(message, status); };
async function bounded(r: Response, max: number) {
  if (!r.body || Number(r.headers.get('content-length')) > max) { await r.body?.cancel(); return fail('Invalid Spaces response size'); }
  const reader = r.body.getReader(), chunks: Buffer[] = []; let n = 0;
  try { for (;;) {
    const {value,done}=await reader.read(); if(done) break;
    n+=value.length; if(n>max){await reader.cancel();return fail('Oversized Spaces response');} chunks.push(Buffer.from(value));
  } } finally { reader.releaseLock(); }
  return Buffer.concat(chunks,n);
}
async function generate(route: Route, key: string|null, prompt: string, caller?: AbortSignal) {
  const deadline=AbortSignal.timeout(150_000), signal=caller?AbortSignal.any([caller,deadline]):deadline;
  const origin='https://'+route.host, path='/gradio_api/call/'+route.endpoint;
  async function request(url: URL, init: RequestInit, max: number) {
    const r=await proxyFetch(url.toString(),{...init,signal,redirect:'error'},'hfspaces',route.kind,150_000);
    if(!r.ok){await r.body?.cancel();return fail('Spaces returned HTTP '+r.status,r.status);}
    return bounded(r,max);
  }
  const queueHeaders = new Headers();
  if(key && key!=='no-key'){
    const headers={Authorization:'Bearer '+key};
    const user=JSON.parse((await request(new URL('https://huggingface.co/api/whoami-v2'),{headers},128*1024)).toString());
    if(!eligibleSpacesIdentity(user))return fail(SPACES_KEY_HINT,403);
    queueHeaders.set('Authorization',headers.Authorization);
  }
  // The documented HTTP API attributes quota via Bearer on submit and poll, not __sign.
  // Both requests use pinned hosts and paths; downloads receive no credentials.
  const submitHeaders=new Headers(queueHeaders);submitHeaders.set('Content-Type','application/json');
  const submitted=JSON.parse((await request(new URL(origin+path),{method:'POST',headers:submitHeaders,body:JSON.stringify({data:route.inputs(prompt)})},32768)).toString());
  if(typeof submitted.event_id!=='string'||!/^[-\w]{1,100}$/.test(submitted.event_id))return fail('Invalid Spaces event ID');
  const pollHeaders=new Headers(queueHeaders);pollHeaders.set('Accept','text/event-stream');
  const stream=(await request(new URL(origin+path+'/'+submitted.event_id),{headers:pollHeaders},512*1024)).toString();
  const event=stream.match(/^event: complete\r?\ndata: ([^\r\n]+)$/m);
  if(!event){if(/quota|rate.limit/i.test(stream))return fail('Spaces daily allowance exhausted',429);return fail('Space did not complete generation');}
  const result=JSON.parse(event[1])?.[0];
  const file=route.kind==='video'?result?.video:route.endpoint==='generate'?result?.[0]?.image:result;
  const url=typeof file?.url==='string'&&URL.canParse(file.url)?new URL(file.url):null;
  // Follow only a Gradio-generated file on this exact Space. Never follow redirects or forward upstream query strings.
  if(!url||url.origin!==origin||url.username||url.password||!/^\/gradio_api\/file=\/tmp\/gradio\/[a-fA-F0-9]+\/[\w. -]+\.(?:png|webp|jpe?g|mp4)$/i.test(url.pathname)||url.pathname.includes('..'))return fail('Invalid Space output file');
  return request(new URL(origin+url.pathname),{},(route.kind==='video'?32:12)*1024*1024);
}
export async function spacesImage(model:string,key:string|null,p:ImageParams,signal?:AbortSignal) {
  const r=routes.get(model);
  if(r?.kind!=='image'||(p.n??1)!==1||(p.size!==undefined&&p.size!==r.size)||p.image?.length)return fail('Unsupported Spaces image configuration',400);
  const bytes=await generate(r,key,p.prompt,signal);
  if(bytes.length<32||!['image/png','image/webp','image/jpeg'].includes(sniffImageMime(bytes)??''))return fail('Invalid Space image');
  return [{b64_json:bytes.toString('base64')}];
}
export async function spacesVideo(model:string,key:string|null,p:VideoParams,signal?:AbortSignal) {
  const r=routes.get(model);
  if(r?.kind!=='video'||(p.duration??2)!==2||p.image!==undefined||p.seed!==undefined||p.audio!==undefined||p.aspectRatio!==undefined)return fail('Unsupported Spaces video configuration',400);
  const video=await generate(r,key,p.prompt,signal);
  if(video.length<24||video.toString('ascii',4,8)!=='ftyp')return fail('Invalid Space MP4');
  return {video,contentType:'video/mp4'};
}
