import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apifyVideo } from '../../services/media-apify.js';
import { proxyFetch } from '../../lib/proxy.js';
import { BlazeProvider } from '../../providers/blaze.js';
import { specialistTask } from '../../services/specialist-text.js';

vi.mock('../../lib/proxy.js', async (original) => ({
  ...await original<typeof import('../../lib/proxy.js')>(), proxyFetch: vi.fn(),
}));
const transport = vi.mocked(proxyFetch);
const origin = 'https://api.apify.com';
const ltx = 'lightricks/ltx-2-fast', kling = 'kwaivgi/kling-v2.5-turbo-pro';
const seedance = 'bytedance/seedance-1-pro-fast', wan = 'wan-video/wan-2.2-fast', ltx25 = 'LTX-2.5';
const sample = Buffer.alloc(32); sample.write('ftyp', 4);
const prompt = 'A blue paper boat drifts slowly across a calm pond in daylight.';
const fixed = { optimizePrompt: false, qualityScore: false };

// Result rows exactly as the Actors returned them in the validation runs of 1 Dec 2026.
const fixtures = {
  [seedance]: { model: seedance, replicateModel: seedance, prompt, mode: 'text-to-video', aspectRatio: 'auto', resolution: '480p', index: 1,
    videoUrl: origin + '/v2/key-value-stores/pTQhz2gCJx7MtO9j4/records/video-1', durationSeconds: 2, contentType: 'video/mp4',
    chargedEvent: 'video-lite-second', chargedUnits: 2, executionTime: 15.595, freePlan: true,
    notice: 'Free Apify plan: 1 generation per month on this Actor, with Seedance 1 Pro Fast, 480p, 2 s only, billed at the normal price. Upgrade at https://apify.com/pricing to use every model and option without this limit.',
    success: true },
  [wan]: { model: wan, replicateModel: 'wan-video/wan-2.2-t2v-fast', prompt, mode: 'text-to-video', aspectRatio: 'auto', resolution: '480p', index: 1,
    videoUrl: origin + '/v2/key-value-stores/6dMtrjPk2wZCUjr5w/records/video-1', durationSeconds: 5, contentType: 'video/mp4',
    chargedEvent: 'video-lite-second', chargedUnits: 5, executionTime: 43.309, freePlan: true,
    notice: 'Free Apify plan: 1 generation per month on this Actor, with Wan 2.2 Fast, 480p only, billed at the normal price. Upgrade at https://apify.com/pricing to use every model and option without this limit.',
    success: true },
  [ltx25]: { prompt: 'A blue paper boat rocking gently on a calm pond.', mode: 'text-to-video', status: 'success',
    videoUrl: origin + '/v2/key-value-stores/iKzLzTMhJOzV1zihM/records/01-a-blue-paper-boat-rocking-gently-on-a-calm-pond.mp4?signature=11YrHmRvnon4gxPzl79Lt',
    kvsKey: '01-a-blue-paper-boat-rocking-gently-on-a-calm-pond.mp4', model: 'LTX-2.5', quality: 'hd', aspectRatio: '16:9', width: 1344, height: 768,
    durationSeconds: 5.04, seed: 1766667574, fps: 24, hasAudio: true, fileMB: 4.31, generationSeconds: 73, billedEvent: 'video-5s', error: null },
} as Record<string, Record<string, unknown>>;
const skipped = { prompt: 'A blue paper boat rocking gently on a calm pond.', mode: 'text-to-video', quality: 'hd', aspectRatio: '16:9', width: 1344, height: 768,
  durationSeconds: 5, seed: 1086676463, status: 'skipped',
  error: 'Skipped: the run is close to its timeout, so no new video was started. Nothing was charged. Raise the run timeout, or run the rest in a new run.' };
const legacyRow = (model: string, duration: number) => ({ model, success: true, freePlan: true, durationSeconds: duration,
  videoUrl: origin + '/v2/key-value-stores/store1/records/result.mp4?ignored=1' });

/** What each validated configuration must send to Apify. */
const routes = {
  [ltx]: { actor: 'pnda~ltx-video-generator', timeout: '300', cap: 1.22, body: { model: ltx, prompt, duration: 6, resolution: '1080p', ...fixed }, row: legacyRow(ltx, 6) },
  [kling]: { actor: 'pnda~kling-video-generator', timeout: '300', cap: 1.77, body: { model: kling, prompt, duration: 5, ...fixed }, row: legacyRow(kling, 5) },
  [seedance]: { actor: 'pnda~ai-video-generator', timeout: '300', cap: 0.18, body: { model: seedance, prompt, duration: 2, resolution: '480p', ...fixed }, row: fixtures[seedance] },
  [wan]: { actor: 'pnda~wan-video-generator', timeout: '300', cap: 0.39, body: { model: wan, prompt, duration: 5, resolution: '480p', ...fixed }, row: fixtures[wan] },
  [ltx25]: { actor: 'deapi~ltx-video-generator', timeout: '1200', cap: 0.15, body: { prompt, duration: '5', aspectRatio: '16:9' }, row: fixtures[ltx25] },
} as Record<string, { actor: string; timeout: string; cap: number; body: object; row: Record<string, unknown> }>;
const newModels = [seedance, wan, ltx25];

type Settings = { plan?: string; paying?: boolean; cap?: number; usage?: number; output?: Record<string, unknown>; row?: Record<string, unknown>; media?: () => Response };
function setup(model: string, settings: Settings = {}) {
  const route = routes[model];
  const row = { ...(settings.row ?? route.row), ...settings.output };
  const store = new URL(String(route.row.videoUrl)).pathname.split('/')[3];
  transport.mockImplementation(async (url, init) => {
    const u = new URL(String(url)); expect(u.origin).toBe(origin);
    expect(init?.redirect).toBe('error'); expect(new Headers(init?.headers).get('authorization')).toBe('Bearer unit-test');
    if (u.pathname === '/v2/users/me') return Response.json({ data: { plan: { id: settings.plan ?? 'FREE' }, isPaying: settings.paying ?? false } });
    if (u.pathname === '/v2/users/me/limits') return Response.json({ data: { limits: { maxMonthlyUsageUsd: settings.cap ?? 5 }, current: { monthlyUsageUsd: settings.usage ?? 0 } } });
    if (u.pathname.endsWith('/runs')) {
      expect(u.pathname).toBe('/v2/acts/' + route.actor + '/runs');
      expect(Object.fromEntries(u.searchParams)).toEqual({ timeout: route.timeout, maxTotalChargeUsd: String(route.cap), permissionLevel: 'LIMITED_PERMISSIONS' });
      expect(JSON.parse(String(init?.body))).toEqual(route.body);
      return Response.json({ data: { id: 'run1', status: 'SUCCEEDED', defaultDatasetId: 'dataset1', defaultKeyValueStoreId: store } });
    }
    if (u.pathname === '/v2/datasets/dataset1/items') return Response.json([row]);
    // The record is fetched from the run's own store on the fixed origin, without the actor's query.
    const expected = new URL(String(route.row.videoUrl));
    expect(u.pathname).toBe(expected.pathname); expect(u.search).toBe('');
    return settings.media?.() ?? new Response(new Uint8Array(sample));
  });
}
const posts = () => transport.mock.calls.filter(c => c[1]?.method === 'POST');
const stream = (chunk: number, count: number) => new Response(new ReadableStream({
  pull(controller) { if (count-- > 0) controller.enqueue(new Uint8Array(chunk)); else controller.close(); },
}));

describe('Apify free video', () => {
  beforeEach(() => { transport.mockReset(); });

  it.each(Object.keys(routes))('submits one pinned, capped job and returns its MP4 for %s', async model => {
    setup(model);
    expect(await apifyVideo(model, 'unit-test', { prompt })).toEqual({ video: sample, contentType: 'video/mp4' });
    expect(posts()).toHaveLength(1); expect(transport).toHaveBeenCalledTimes(5);
  });

  it.each([ltx, kling])('still forwards the tested 16:9 aspect ratio for %s', async model => {
    const route = routes[model]; const body = route.body;
    route.body = { ...body, aspectRatio: '16:9' };
    try { setup(model); await apifyVideo(model, 'unit-test', { prompt, aspectRatio: '16:9' }); }
    finally { route.body = body; }
    expect(posts()).toHaveLength(1);
  });

  it('accepts the fixed LTX-2.5 duration and aspect ratio when the caller states them', async () => {
    setup(ltx25);
    await expect(apifyVideo(ltx25, 'unit-test', { prompt, duration: 5, aspectRatio: '16:9' })).resolves.toMatchObject({ contentType: 'video/mp4' });
  });

  it.each(Object.keys(routes).flatMap(model => [
    { model, settings: { plan: 'PERSONAL' } }, { model, settings: { paying: true } }, { model, settings: { cap: 50 } },
    // Remaining credit just below this route's per-run ceiling.
    { model, settings: { usage: 5 - routes[model].cap + 0.01 } },
  ]))('rejects an ineligible account before submitting ($model, $settings)', async ({ model, settings }) => {
    setup(model, settings);
    await expect(apifyVideo(model, 'unit-test', { prompt })).rejects.toMatchObject({ status: 429 });
    expect(posts()).toHaveLength(0);
  });

  it.each([ltx, seedance, wan])('maps the free-plan allowance row to 429 for %s', async model => {
    setup(model, { row: { status: 'free-plan-limit', freePlan: true, success: false, model } });
    await expect(apifyVideo(model, 'unit-test', { prompt })).rejects.toMatchObject({ status: 429 });
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it.each([
    ...[seedance, wan].flatMap(model => [
      { model, output: { model: 'different' } }, { model, output: { model: undefined } },
      { model, output: { freePlan: false } }, { model, output: { success: false } },
      { model, output: { durationSeconds: model === seedance ? 5 : 2 } }, { model, output: { durationSeconds: undefined } },
      { model, output: { videoUrl: undefined } },
    ]),
    { model: ltx25, output: { model: 'LTX-2' } }, { model: ltx25, output: { model: undefined } },
    { model: ltx25, output: { status: 'failed', error: 'Generation failed' } }, { model: ltx25, output: { status: undefined } },
    { model: ltx25, output: { error: 'partial' } }, { model: ltx25, output: { billedEvent: 'video-10s' } },
    { model: ltx25, output: { durationSeconds: 10.04 } }, { model: ltx25, output: { durationSeconds: 4.5 } }, { model: ltx25, output: { durationSeconds: '5.04' } },
  ])('rejects a substituted or failed result without downloading ($model, $output)', async ({ model, output }) => {
    setup(model, { output });
    await expect(apifyVideo(model, 'unit-test', { prompt })).rejects.toMatchObject({ status: 502 });
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it('reports a skipped LTX-2.5 run as a failure, not a result', async () => {
    setup(ltx25, { row: skipped });
    await expect(apifyVideo(ltx25, 'unit-test', { prompt })).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/skipped/i) });
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it.each(Object.keys(routes).flatMap(model => [
    { model, output: { videoUrl: 'https://example.com/movie.mp4' } },
    { model, output: { videoUrl: 'https://api.apify.com.example.com/v2/key-value-stores/x/records/video-1' } },
    { model, output: { videoUrl: 'https://user:pass@api.apify.com' + new URL(String(routes[model].row.videoUrl)).pathname } },
    { model, output: { videoUrl: origin + '/v2/key-value-stores/otherStore1/records/video-1' } },
    { model, output: { videoUrl: origin + '/v2/datasets/dataset1/items' } },
    { model, output: { videoUrl: String(routes[model].row.videoUrl).replace(/records\/[^?]+/, 'records/..') } },
  ]))('never follows an actor URL outside the run store ($model, $output)', async ({ model, output }) => {
    setup(model, { output });
    await expect(apifyVideo(model, 'unit-test', { prompt })).rejects.toMatchObject({ status: 502 });
    // Users/me, limits, submit, dataset only: no request (and so no token) to the actor-supplied URL.
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it.each(newModels)('rejects bytes that are not an MP4 for %s', async model => {
    setup(model, { media: () => new Response(new Uint8Array(Buffer.alloc(64, 1))) });
    await expect(apifyVideo(model, 'unit-test', { prompt })).rejects.toThrow('Invalid Apify MP4');
  });

  it.each(newModels.flatMap(model => [
    { model, media: () => new Response(new Uint8Array(sample), { headers: { 'content-length': String(65 * 1024 * 1024) } }) },
    { model, media: () => stream(1024 * 1024, 65) },
  ]))('stops reading an oversized video for $model', async ({ model, media }) => {
    setup(model, { media });
    await expect(apifyVideo(model, 'unit-test', { prompt })).rejects.toThrow(/oversized/i);
  });

  it.each([
    { model: seedance, p: { duration: 5 } }, { model: seedance, p: { aspectRatio: '16:9' as const } }, { model: seedance, p: { aspectRatio: '9:16' as const } },
    { model: wan, p: { duration: 2 } }, { model: wan, p: { aspectRatio: '16:9' as const } },
    { model: ltx25, p: { duration: 6 } }, { model: ltx25, p: { aspectRatio: '9:16' as const } },
    ...newModels.flatMap(model => [{ model, p: { image: 'https://example.com/a.png' } }, { model, p: { seed: 7 } }, { model, p: { audio: true } }, { model, p: { audio: false } }]),
    { model: ltx, p: { duration: 30 } }, { model: kling, p: { aspectRatio: '9:16' as const } },
  ])('rejects options the free configuration cannot honor without network calls ($model, $p)', async ({ model, p }) => {
    await expect(apifyVideo(model, 'unit-test', { prompt, ...p })).rejects.toMatchObject({ status: 400 });
    expect(transport).not.toHaveBeenCalled();
  });

  it('rejects arbitrary actors, image routes and a missing token without network calls', async () => {
    await expect(apifyVideo('other', 'unit-test', { prompt })).rejects.toMatchObject({ status: 400 });
    await expect(apifyVideo('black-forest-labs/flux-schnell', 'unit-test', { prompt })).rejects.toMatchObject({ status: 400 });
    await expect(apifyVideo(seedance, null, { prompt })).rejects.toMatchObject({ status: 401 });
    expect(transport).not.toHaveBeenCalled();
  });

  it('does not resubmit when the submission itself fails', async () => {
    setup(wan);
    const routed = transport.getMockImplementation()!;
    transport.mockImplementation(async (url, init) => String(url).includes('/runs?') ? new Response('busy', { status: 503 }) : routed(url, init));
    await expect(apifyVideo(wan, 'unit-test', { prompt })).rejects.toMatchObject({ status: 503 });
    expect(posts()).toHaveLength(1);
  });

  it('keeps Hunyuan out of ordinary chat and streaming even if manually registered', async () => {
    const id = 'free/hunyuan-mt-7b', blaze = new BlazeProvider();
    expect(specialistTask(id, 'blaze')).toBe('translation'); expect(specialistTask(id, 'electronhub')).toBeUndefined();
    await expect(blaze.chatCompletion('unused', [], id)).rejects.toThrow('translation endpoint');
    await expect(blaze.streamChatCompletion('unused', [], id).next()).rejects.toThrow('translation endpoint');
  });
});
