import { apifyClient, fail } from './apify-run.js';
export { ApifyRunError as ApifyMediaError } from './apify-run.js';
import { APIFY_ORIGIN } from '../providers/apify.js';
import type { ImageParams, VideoParams } from './media.js';

type Row = Record<string, unknown>;
/** One validated free-plan configuration: what is sent, and what a genuine result looks like. */
interface Route {
  kind: 'video' | 'image';
  actor: string;
  /** Apify run timeout in seconds (the app's own wait stays 330 s). */
  timeout: number;
  /** maxTotalChargeUsd for the run, and the remaining credit required before submitting. */
  cap: number;
  jpeg?: boolean;
  /** Fixed clip length and the only aspect ratio a caller may state (none: the caller may not set one). */
  duration?: number;
  aspect?: '16:9';
  body: (model: string, prompt: string, aspect?: string) => object;
  valid: (row: Row, model: string) => boolean;
}

const pndaResult = (row: Row, model: string) => row.success === true && row.freePlan === true && row.model === model;
const pnda = (actor: string, duration: number, cap: number, resolution?: string, aspect?: '16:9'): Route => ({
  kind: 'video', actor, timeout: 300, cap, duration, aspect,
  body: (model, prompt, requested) => ({ model, prompt, duration, ...(requested ? { aspectRatio: requested } : {}),
    ...(resolution ? { resolution } : {}), optimizePrompt: false, qualityScore: false }),
  valid: (row, model) => pndaResult(row, model) && row.durationSeconds === duration,
});
const routes = new Map<string, Route>([
  ['MiniMax H3 Max Turbo', {
    kind: 'video', actor: 'borderless~h3-max-turbo-video', timeout: 240, cap: 0.178, duration: 5, aspect: '16:9',
    body: (_model, prompt) => ({ prompt, resolution: '480p', durationSeconds: 5, aspectRatio: '16:9' }),
    valid: (row, model) => row.model === model && row.durationSeconds === 5 && row.error == null,
  }],
  ...(['google/nano-banana-2-lite','openai/gpt-image-2'] as const).map((id): [string, Route] => {
    const banana = id === 'google/nano-banana-2-lite';
    return [id, { kind:'image', actor:banana?'pnda~nano-banana-generator':'pnda~gpt-image-generator',
      timeout:240, cap:banana?0.133:0.803, jpeg:banana,
      body:(model,prompt)=>({model,prompt,aspectRatio:'1:1',numberOfVariants:1,optimizePrompt:false,qualityScore:false}),
      valid:(row,model)=>pndaResult(row,model)&&row.chargedUnits===1&&row.chargedEvent===(banana?'image-standard':'image-ultra'),
    }];
  }),
  ['lightricks/ltx-2-fast', pnda('pnda~ltx-video-generator', 6, 1.22, '1080p', '16:9')],
  ['kwaivgi/kling-v2.5-turbo-pro', pnda('pnda~kling-video-generator', 5, 1.77, undefined, '16:9')],
  // Tested without an aspect ratio (the Actor reports 'auto'), so none is sent or accepted.
  ['bytedance/seedance-1-pro-fast', pnda('pnda~ai-video-generator', 2, 0.18, '480p')],
  ['wan-video/wan-2.2-fast', pnda('pnda~wan-video-generator', 5, 0.39, '480p')],
  // With a 300 s run timeout this Actor skips the job ("close to its timeout") and makes nothing.
  ['LTX-2.5', {
    kind: 'video', actor: 'deapi~ltx-video-generator', timeout: 1200, cap: 0.15, duration: 5, aspect: '16:9',
    body: (_model, prompt) => ({ prompt, duration: '5', aspectRatio: '16:9' }),
    valid: (row, model) => row.status === 'success' && row.model === model && row.billedEvent === 'video-5s' && row.error == null &&
      typeof row.durationSeconds === 'number' && Math.abs(row.durationSeconds - 5) <= 0.25,
  }],
  ['black-forest-labs/flux-schnell', {
    kind: 'image', actor: 'pnda~flux-image-generator', timeout: 300, cap: 0.025,
    body: (model, prompt) => ({ model, prompt, numOutputs: 1, optimizePrompt: false, qualityScore: false }), valid: pndaResult,
  }],
]);
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Runs one validated free-plan configuration: no arbitrary actors, premium variants,
 * redirects, paid plans, or retries of a potentially billable submission. */
async function run(route: Route, model: string, key: string, prompt: string, aspect: string | undefined, caller?: AbortSignal) {
  const timeout = AbortSignal.timeout(330_000), signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
  const { json, requireFreeCredit, submit, download } = apifyClient(key, route.kind, signal);
  await requireFreeCredit(route.cap);
  const job = await submit(route.actor, route.timeout, route.cap, route.body(model, prompt, aspect));
  const rows = await json<Row[]>('/v2/datasets/' + job.dataset + '/items?limit=1&clean=1');
  const row = Array.isArray(rows) ? rows[0] : undefined;
  if (row?.status === 'free-plan-limit') return fail('Apify free ' + route.kind + ' allowance reached', 429);
  if (row?.status === 'skipped') return fail('Apify skipped the ' + route.kind + ' job and made nothing');
  const location = route.kind === 'image' ? row?.imageUrl : row?.videoUrl;
  if (!row || !route.valid(row, model) || typeof location !== 'string') return fail('Missing, failed or substituted Apify ' + route.kind + ' result');
  const expected = '/v2/key-value-stores/' + job.store + '/records/';
  // Reconstruct the request on the fixed API origin. Never attach a token to an actor-supplied URL.
  const url = URL.canParse(location) ? new URL(location) : undefined;
  if (!url || url.origin !== APIFY_ORIGIN || url.username || url.password || !url.pathname.startsWith(expected)) return fail('Invalid Apify ' + route.kind + ' location');
  const record = url.pathname.slice(expected.length);
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(record) || record.includes('..')) return fail('Invalid Apify ' + route.kind + ' record');
  return download(expected + record, (route.kind === 'image' ? 16 : 64) * 1024 * 1024);
}

export async function apifyVideo(model: string, key: string | null, p: VideoParams, caller?: AbortSignal) {
  const route = routes.get(model);
  if (route?.kind !== 'video') return fail('Unknown free Apify video model', 400);
  if (!key) return fail('Apify token required', 401);
  if (p.image !== undefined || p.seed !== undefined || p.audio !== undefined ||
      (p.duration !== undefined && p.duration !== route.duration) ||
      (p.aspectRatio !== undefined && p.aspectRatio !== route.aspect)) {
    return fail('Unsupported option for this free Apify video configuration', 400);
  }
  const video = await run(route, model, key, p.prompt, p.aspectRatio, caller);
  if (video.length < 24 || video.toString('ascii', 4, 8) !== 'ftyp') return fail('Invalid Apify MP4');
  return { video, contentType: 'video/mp4' };
}

export async function apifyImage(model: string, key: string | null, p: ImageParams): Promise<Array<{ b64_json: string }>> {
  const route = routes.get(model);
  if (route?.kind !== 'image') return fail('Unknown free Apify image model', 400);
  if (!key) return fail('Apify token required', 401);
  // The free plan makes one 1024x1024 image (measured on the validated run); no other size was validated.
  if ((p.n !== undefined && p.n !== 1) || (p.size !== undefined && p.size !== '1024x1024')) return fail('This free Apify image configuration makes one 1024x1024 image', 400);
  const image = await run(route, model, key, p.prompt, undefined);
  if (!image.subarray(0, 8).equals(PNG) && !(route.jpeg && image.length > 32 && image.readUIntBE(0,3) === 0xffd8ff)) return fail('Invalid Apify PNG or JPEG');
  return [{ b64_json: image.toString('base64') }];
}
