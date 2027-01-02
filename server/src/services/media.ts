// Generative-media routing (image, video, and audio/TTS).
//
// Self-contained, exactly like embeddings: media models live in their OWN
// `media_models` table so they can NEVER enter the chat router's candidate pool
// (a chat request can't misroute to an image model) and never pollute the chat
// token budget. Each platform has a small adapter here; routing fails over
// across the providers serving the same modality. The rows are maintained in the
// published catalog and arrive via catalog-sync (premium on the live tier within
// ~12h, free once each model is 30 days old) — never seeded by migrations.
import { setTimeout as wait } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { CLOD_BASE_URL } from '../providers/clod.js';
import { getDb } from '../db/index.js';
import { parseRetryAfterMs } from '../providers/base.js';
import { RetryHintTracker } from '../lib/retry-hint.js';
import { secondsUntilNextMonth } from './key-budget.js';
import { noteBudgetAlerts } from './budget-alerts.js';
import { getClientContext } from '../lib/client-context.js';
import { reserveProviderCredential } from './provider-credential.js';
import { speechFlowCredentials } from '../providers/speechflow.js';
import { proxyFetch } from '../lib/proxy.js';
import { bearerAuthHeader } from '../lib/credential.js';
import { assessProviderUrl } from '../lib/url-guard.js';
import { isOnCooldown, setCooldown } from './ratelimit.js';
import { markKeyHealthyFromRequest } from './health.js';
import { SPEECHIFY_BASE_URL, SPEECHIFY_VERSION } from '../providers/speechify.js';
import { TYPHOON_BASE_URL } from '../providers/typhoon.js';
import { BLAZE_BASE_URL } from '../providers/blaze.js';
import { ELECTRONHUB_BASE_URL } from '../providers/electronhub.js';
import { NAGAAI_BASE_URL } from '../providers/nagaai.js';
import { SILVR_BASE_URL } from '../providers/silvr.js';
import { FREEAI_BASE_URL, freeAiAudioUrl } from '../providers/freeai.js';
import { KENARI_BASE_URL, requireKenariFreeModel } from '../providers/kenari.js';
import { PLUGSKY_BASE_URL } from '../providers/plugsky.js';
import { NOVAI_BASE_URL } from '../providers/novai.js';
import { cloudinaryCredentials } from '../providers/cloudinary-nyckel.js';
import { reserveMonthlyCalls } from './specialist-allowance.js';
import { apifyImage, apifyVideo, ApifyMediaError } from './media-apify.js';
import { spacesImage, spacesVideo } from './media-hfspaces.js';
import { VarosityMediaError, varosityImage, varositySpeech, varosityVideo } from './media-varosity.js';
import { checkSixtyDbPlan, SIXTY_DB_URL, SixtyDbError } from '../providers/sixtydb.js';
import { RimeMediaError, rimeSpeech, rimeTranscription } from './media-rime.js';
import { googleLiveTranscription } from './media-google-live.js';
import { solariaTranscription } from './media-solaria.js';
import { FreeTtsMediaError, freeTtsSpeech, isMp3 } from './media-freetts.js';
import { gradiumSpeech, gradiumTranscription, validWave, VoiceGatewayMediaError, voiceGatewaySpeech, cartesiaTranscription } from './media-voice-gateways.js';
import { cpuCanRunSharp } from '../lib/image-normalize.js';
import { FLUX_2_DEV_STEPS, meterCloudflare, type CloudflareNeuronCapError } from './cloudflare-neurons.js';

/** Platforms with a media adapter below. catalog-sync gates media rows on this
 *  (decoupled from the chat provider registry — e.g. SiliconFlow is media-only). */
export const MEDIA_PLATFORMS = new Set(['clod', 'gradium', 'stackbilt', '60db', 'puter', 'cloudinary', 'blaze', 'aihorde', 'xkiro', 'nvidia', 'pollinations', 'cloudflare', 'siliconflow', 'google', 'speechify', 'electronhub', 'freeai', 'kenari', 'plugsky', 'ovh', 'mistral', 'novai', 'varosity', 'rime', 'groq', 'freetts', 'replicavox', 'toshiv', 'typecast', 'cartesia', 'silvr', 'apify', 'hfspaces', 'nagaai', 'agnes']);

/** Video uses a dedicated optional catalog registry so binaries that predate
 *  this modality ignore the rows instead of accidentally ingesting them as
 *  chat models. Keep its adapter allowlist separate for the same reason. */
export const VIDEO_PLATFORMS = new Set(['clod', 'pollinations', 'huggingface', 'novai', 'varosity', 'apify', 'hfspaces']);


/** Platforms whose free media path needs no API key (anonymous). */
const KEYLESS_CAPABLE = new Set(['pollinations','aihorde']);

/** Platforms with a speech-to-text adapter below. catalog-sync gates the
 *  catalog's `transcriptionModels` entries on this, the way MEDIA_PLATFORMS
 *  gates the generative-media rows. */
export const TRANSCRIPTION_PLATFORMS = new Set(['gradium', '60db', 'groq', 'cloudflare', 'typhoon', 'mistral', 'cohere', 'ovh', 'freeai', 'google', 'rime', 'electronhub', 'cartesia', 'silvr', 'speechflow', 'sttai', 'puter']);

// 'transcription' rows live in media_models like the other modalities; they
// arrive via the catalog's dedicated `transcriptionModels` array (see
// catalog-sync), never via migrations. Their per-model adapter metadata
// (native subtitle formats, upload ceiling, request flavor) rides in the
// meta_json column — see TranscriptionMeta below.
export type MediaModality = 'image' | 'video' | 'audio' | 'transcription';

export interface MediaModelRow {
  id: number;
  platform: string;
  model_id: string;
  display_name: string;
  modality: MediaModality;
  priority: number;
  enabled: number;
  quota_label: string;
  key_id: number | null;
  meta_json: string | null;
}

export class MediaError extends Error {
  status: number;
  /** Optional machine-readable error code surfaced in the OpenAI-shaped body. */
  code?: string;
  /** Back-off the upstream provider stated (`Retry-After` header), in
   *  milliseconds — relayed to the client so an SDK sleeps the stated amount
   *  instead of hammering the chain, mirroring the embeddings path. */
  retryAfterMs?: number;
  constructor(message: string, status: number, code?: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface ImageResult {
  platform: string;
  modelId: string;
  images: Array<{ b64_json?: string; url?: string }>;
}

/** Preserve native adapter status/backoff for the existing failover chain. */
async function nativeMediaResult<T>(work: Promise<T>): Promise<T> {
  try { return await work; }
  catch (error) {
    if (error instanceof ApifyMediaError) throw new MediaError(error.message, error.status);
    if (error instanceof VarosityMediaError) throw new MediaError(error.message, error.status, error.code, error.retryAfterMs);
    if (error instanceof RimeMediaError) throw new MediaError(error.message, error.status, error.code, error.retryAfterMs);
    if (error instanceof FreeTtsMediaError) throw new MediaError(error.message, error.status, error.code, error.retryAfterMs);
    if (error instanceof VoiceGatewayMediaError) throw new MediaError(error.message, error.status, error.code, error.retryAfterMs);
    throw error;
  }
}
export interface SpeechResult {
  platform: string;
  modelId: string;
  audio: Buffer;
  contentType: string;
}
export interface VideoResult {
  platform: string;
  modelId: string;
  video: Buffer;
  contentType: string;
}
export interface ImageParams {
  prompt: string;
  n?: number;
  size?: string;
  image?: string[];
  /** Inpainting mask for `image` (one input in the same accepted forms). */
  mask?: string;
  /** `image` inputs already decoded + validated by runImageGeneration, so
   *  the bytes resolve once per request rather than once per chain row. */
  inputImages?: { bytes: Buffer; mime: string }[];
  /** `mask`, decoded + validated the same way. */
  inputMask?: { bytes: Buffer; mime: string };
}
/** OpenAI's image `response_format` (see applyImageResponseFormat). */
export type ImageResponseFormat = 'url' | 'b64_json';
export interface SpeechParams { input: string; voice?: string; format?: string }
export interface VideoParams {
  prompt: string;
  duration?: number;
  aspectRatio?: '16:9' | '9:16';
  image?: string;
  seed?: number;
  audio?: boolean;
}

// OpenAI clients commonly send one of these voice names even when the user did
// not choose a voice explicitly. Native TTS providers use unrelated voice
// vocabularies, so forwarding the value verbatim makes an otherwise ordinary
// OpenAI request fail. Keep the translation here, at the provider boundary;
// custom OpenAI-compatible endpoints still receive the caller's value as-is.
// Pollinations' openai-audio route exposes the original OpenAI TTS vocabulary.
const POLLINATIONS_VOICES = new Set([
  'alloy', 'echo', 'fable', 'nova', 'onyx', 'shimmer',
]);

const SILICONFLOW_NATIVE_VOICES = new Set([
  'alex', 'anna', 'bella', 'benjamin', 'charles', 'claire', 'david', 'diana',
]);

const SILICONFLOW_OPENAI_VOICE_MAP: Record<string, string> = {
  alloy: 'alex',
  ash: 'claire',
  ballad: 'diana',
  coral: 'bella',
  echo: 'benjamin',
  fable: 'charles',
  nova: 'anna',
  onyx: 'david',
  sage: 'benjamin',
  shimmer: 'bella',
  verse: 'charles',
  marin: 'anna',
  cedar: 'david',
};

const GEMINI_NATIVE_VOICES = [
  'Zephyr', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Leda', 'Orus', 'Aoede',
  'Callirrhoe', 'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba',
  'Despina', 'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Achernar',
  'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi',
  'Vindemiatrix', 'Sadachbia', 'Sadaltager', 'Sulafat',
] as const;

const GEMINI_NATIVE_VOICE_LOOKUP = new Map(
  GEMINI_NATIVE_VOICES.map(voice => [voice.toLowerCase(), voice]),
);

const GEMINI_OPENAI_VOICE_MAP: Record<string, string> = {
  alloy: 'Schedar',       // even
  ash: 'Charon',          // informative
  ballad: 'Enceladus',    // breathy
  coral: 'Sulafat',       // warm
  echo: 'Iapetus',        // clear
  fable: 'Puck',          // upbeat
  nova: 'Zephyr',         // bright
  onyx: 'Gacrux',         // mature
  sage: 'Sadaltager',     // knowledgeable
  shimmer: 'Achernar',    // soft
  verse: 'Laomedeia',     // upbeat
  marin: 'Aoede',         // breezy
  cedar: 'Kore',          // firm
};

function normalizedVoice(voice?: string): string | undefined {
  const value = voice?.trim().toLowerCase();
  return value || undefined;
}

function siliconFlowVoice(modelId: string, requested?: string): string {
  const raw = requested?.trim();
  const prefix = `${modelId}:`;
  const qualifiedNative = raw?.startsWith(prefix)
    ? normalizedVoice(raw.slice(prefix.length))
    : undefined;
  const name = qualifiedNative && SILICONFLOW_NATIVE_VOICES.has(qualifiedNative)
    ? qualifiedNative
    : normalizedVoice(raw);
  const native = name && SILICONFLOW_NATIVE_VOICES.has(name) ? name : undefined;
  const mapped = name ? SILICONFLOW_OPENAI_VOICE_MAP[name] : undefined;
  return `${modelId}:${native ?? mapped ?? 'alex'}`;
}

function pollinationsVoice(requested?: string): string {
  const voice = normalizedVoice(requested);
  return voice && POLLINATIONS_VOICES.has(voice) ? voice : 'alloy';
}

function geminiVoice(requested?: string): string {
  const voice = normalizedVoice(requested);
  if (!voice) return 'Kore';
  return GEMINI_NATIVE_VOICE_LOOKUP.get(voice)
    ?? GEMINI_OPENAI_VOICE_MAP[voice]
    ?? 'Kore';
}

// Media generations are slower than chat — a cold FLUX/SDXL run can take 30-60s.
const FETCH_TIMEOUT_MS = 60_000;
// Video providers submit long-running jobs and can legitimately need several
// minutes before the MP4 is ready. This is still bounded end-to-end.
const VIDEO_FETCH_TIMEOUT_MS = 5 * 60_000;

/** Bail out of a long-running media job whose API caller has hung up. Video is
 *  the only surface here that can poll for minutes, so without this a client
 *  that disconnects after two seconds still costs a full generation — and a
 *  second one, when the chain fails over to the next provider. */
function throwIfClientGone(signal?: AbortSignal): void {
  if (signal?.aborted) throw new MediaError('client closed the request', 499);
}

export function listMediaModels(modality: MediaModality): MediaModelRow[] {
  return getDb()
    .prepare('SELECT * FROM media_models WHERE modality = ? AND enabled = 1 ORDER BY priority, id')
    .all(modality) as MediaModelRow[];
}

/** All media models (every media modality, including disabled) for the
 *  dashboard. Search engines and decision models share the table (modality
 *  'search' / 'decision') but have their own pages and APIs, so they are left
 *  out here. */
export function listAllMediaModels(): MediaModelRow[] {
  return getDb()
    .prepare("SELECT * FROM media_models WHERE modality NOT IN ('search', 'decision', 'translation', 'summarization') ORDER BY modality, priority, id")
    .all() as MediaModelRow[];
}

interface ProviderCredential {
  release?: () => void;
  id: number | null;
  key: string | null;
  baseUrl: string | null;
}

function capAsMediaError(e: CloudflareNeuronCapError): MediaError {
  return new MediaError(e.message, 429, 'quota_exceeded', e.retryAfterSec * 1000);
}

async function mediaFetch(
  url: string,
  platform: string,
  modality: MediaModality,
  init: RequestInit,
  timeoutMs = FETCH_TIMEOUT_MS,
  /** The caller's own cancellation (a disconnected API client), folded in on
   *  top of the per-request timeout so a departed client drops the upstream
   *  request instead of leaving it to run out the clock. */
  clientSignal?: AbortSignal,
): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = clientSignal ? AbortSignal.any([timeoutSignal, clientSignal]) : timeoutSignal;
  const r = await proxyFetch(
    url,
    { ...init, signal },
    platform,
    modality,
    timeoutMs,
  );
  if (!r.ok) {
    if (platform === 'clod' || platform === 'stackbilt' || platform === 'toshiv' || platform === '60db' || platform === 'cloudinary' || platform === 'blaze' || platform === 'xkiro' || platform === 'aihorde' || platform === 'silvr' || platform === 'electronhub' || platform === 'speechflow' || platform === 'sttai' || platform === 'puter') {
      await r.body?.cancel();
      throw new MediaError(`${platform} ${modality} request failed (${r.status})`, r.status, undefined, parseRetryAfterMs(r.headers.get('retry-after')));
    }
    const body = await mediaErrorText(r);
    throw new MediaError(
      `${platform} ${r.status}: ${body.slice(0, 200)}`,
      r.status,
      undefined,
      parseRetryAfterMs(r.headers?.get('retry-after') ?? null),
    );
  }
  return r;
}

const MEDIA_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_MEDIA_DOWNLOAD_REDIRECTS = 3;

/**
 * Download a media file from a URL named by an upstream response (#1880). The
 * address is classified before every hop, and redirects are followed by hand
 * (a few at most) so a public result URL cannot bounce the request to a
 * metadata, link-local or (with FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS) private
 * address. The body is read up to maxBytes and no further. No credentials are
 * sent.
 */
async function downloadCheckedMedia(
  rawUrl: string,
  platform: string,
  modality: MediaModality,
  maxBytes: number,
  remaining: () => number,
  clientSignal?: AbortSignal,
  // A URL the API caller sent (not one a provider returned): loopback and
  // private addresses are refused on every hop whatever the env flag says,
  // and an error body is not read or echoed back.
  callerSupplied = false,
): Promise<{ body: Buffer; contentType: string | null }> {
  let url = rawUrl;
  for (let hop = 0; ; hop++) {
    const verdict = await assessProviderUrl(url, callerSupplied ? { blockPrivate: true } : {});
    if (!verdict.allowed) {
      throw new MediaError(`${platform} returned an unusable ${modality} URL: ${verdict.reason}`, 502);
    }
    const timeoutMs = remaining();
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = clientSignal ? AbortSignal.any([timeoutSignal, clientSignal]) : timeoutSignal;
    const res = await proxyFetch(url, { method: 'GET', redirect: 'manual', signal }, platform, modality, timeoutMs);
    if (MEDIA_REDIRECT_STATUSES.has(res.status)) {
      await res.body?.cancel().catch(() => {});
      const location = res.headers.get('location');
      if (!location || hop >= MAX_MEDIA_DOWNLOAD_REDIRECTS) {
        throw new MediaError(`${platform} ${modality} download redirected too many times or without a location`, 502);
      }
      try {
        url = new URL(location, url).href;
      } catch {
        throw new MediaError(`${platform} ${modality} download redirected to an invalid URL`, 502);
      }
      continue;
    }
    if (!res.ok) {
      if (callerSupplied) {
        await res.body?.cancel().catch(() => {});
        throw new MediaError(`${platform} URL returned HTTP ${res.status}`, 502);
      }
      const text = await mediaErrorText(res);
      throw new MediaError(`${platform} ${res.status}: ${text.slice(0, 200)}`, res.status, undefined,
        parseRetryAfterMs(res.headers?.get('retry-after') ?? null));
    }
    if (!res.body || Number(res.headers.get('content-length')) > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new MediaError(`${platform} ${modality} output is missing or too large`, 502);
    }
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      while (true) {
        remaining();
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) {
          await reader.cancel();
          throw new MediaError(`${platform} ${modality} output is too large`, 502);
        }
        chunks.push(Buffer.from(value));
      }
    } finally { reader.releaseLock(); }
    return { body: Buffer.concat(chunks), contentType: res.headers.get('content-type') };
  }
}

function parseSize(size?: string): [number, number] {
  if (size && /^\d+x\d+$/.test(size)) {
    const [w, h] = size.split('x').map(Number);
    return [w, h];
  }
  return [1024, 1024];
}

function parseCfKey(key: string | null): { accountId: string; token: string } {
  if (!key) throw new MediaError('cloudflare key required (account_id:token)', 401);
  const sep = key.indexOf(':');
  if (sep === -1) throw new MediaError('cloudflare key is not in account_id:token form', 500);
  return { accountId: key.slice(0, sep), token: key.slice(sep + 1) };
}

/** Adapter request flavor for a generative media row, read from meta_json.
 *  One platform can host several deployment styles: Cloudflare takes a JSON
 *  body for most image models but multipart/form-data for the FLUX.2 family.
 *  Absent meta = the platform's default style, so old rows are untouched. */
function mediaRequestStyle(row: MediaModelRow): string | null {
  if (!row.meta_json) return null;
  try {
    const parsed = JSON.parse(row.meta_json) as { requestStyle?: unknown };
    return typeof parsed?.requestStyle === 'string' ? parsed.requestStyle : null;
  } catch {
    return null;
  }
}

interface VideoMeta {
  /** Provider-native deployment id. Hugging Face model ids are mapped to fal
   *  queue ids in the catalog so runtime calls need no mutable discovery step. */
  providerModelId?: string;
}

function videoMeta(row: MediaModelRow): VideoMeta {
  if (!row.meta_json) return {};
  try {
    const parsed = JSON.parse(row.meta_json) as VideoMeta;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function contentTypeFor(fmt: string): string {
  switch (fmt) {
    case 'wav': return 'audio/wav';
    case 'opus': return 'audio/ogg';
    case 'aac': return 'audio/aac';
    case 'flac': return 'audio/flac';
    case 'pcm': return 'audio/L16';
    case 'mp3':
    default: return 'audio/mpeg';
  }
}

function parseRate(mime?: string): number | undefined {
  const m = mime?.match(/rate=(\d+)/);
  return m ? Number(m[1]) : undefined;
}

/** Wrap raw 16-bit mono PCM (what Gemini TTS returns) in a WAV header so any
 *  client can play it without knowing the sample rate out of band. */
function wrapPcmAsWav(pcm: Buffer, sampleRate: number): Buffer {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Adapters that can take a source image for editing. Cloudflare's FLUX.2
 *  deployments accept `input_image_N` on their multipart flavor only; AI
 *  Horde takes `source_image` on its native v2 API. */
function canEditImageRow(row: MediaModelRow): boolean {
  if (row.platform === 'aihorde') return true;
  if (row.platform === 'cloudflare') return mediaRequestStyle(row) === 'multipart';
  return false;
}

/** Adapters that accept an inpainting mask. Only AI Horde does: its
 *  `source_mask` (a base64 webp, as with `source_image`) selects the areas
 *  to repaint when `source_processing` is 'inpainting'. */
function canMaskImageRow(row: MediaModelRow): boolean {
  return row.platform === 'aihorde';
}

/** Caps on caller-supplied source images: each one, and all of them together. */
const MAX_EDIT_INPUT_BYTES = 8 * 1024 * 1024;
const MAX_EDIT_INPUTS_TOTAL_BYTES = 16 * 1024 * 1024;
/** Formats every edit-capable adapter accepts as a source image. */
const EDIT_INPUT_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

/** Normalize `image` inputs to bytes, once for the whole chain: data-URL and
 *  bare base64 decode inline; https URLs go through the assessed-download
 *  path (URL check on every redirect, loopback/private/link-local refused,
 *  byte cap, one shared timeout). Every failure here is the caller's bad
 *  input, never a provider fault, so it always surfaces as 400. */
async function resolveImageInputs(
  inputs: string[],
  clientSignal?: AbortSignal,
  label?: string,
): Promise<{ bytes: Buffer; mime: string }[]> {
  const out: { bytes: Buffer; mime: string }[] = [];
  const deadline = Date.now() + FETCH_TIMEOUT_MS;
  let total = 0;
  for (const [i, input] of inputs.entries()) {
    const which = label ?? (inputs.length > 1 ? `image input ${i + 1}` : 'image input');
    const budget = Math.min(MAX_EDIT_INPUT_BYTES, MAX_EDIT_INPUTS_TOTAL_BYTES - total);
    let bytes: Buffer;
    if (/^https:\/\//i.test(input)) {
      const remaining = () => {
        const left = deadline - Date.now();
        if (left <= 0) throw new MediaError('image input download timed out', 504);
        return left;
      };
      try {
        bytes = (await downloadCheckedMedia(input, 'image input', 'image', budget, remaining, clientSignal, true)).body;
      } catch (e) {
        throwIfClientGone(clientSignal);
        const detail = e instanceof MediaError ? e.message : 'download failed';
        if (/too large/.test(detail)) throw new MediaError(`${which} is too large`, 400);
        throw new MediaError(`could not load ${which}: ${detail}`, 400);
      }
    } else {
      const b64 = input.startsWith('data:') ? input.slice(input.indexOf(',') + 1) : input;
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new MediaError(`${which} is not valid base64, a data: URL or an https:// URL`, 400);
      bytes = Buffer.from(b64, 'base64');
      if (bytes.length > budget) throw new MediaError(`${which} is too large`, 400);
    }
    total += bytes.length;
    // Magic bytes decide the type; a content-type header is not proof.
    const mime = sniffImageMime(bytes);
    if (!mime || !EDIT_INPUT_MIMES.has(mime)) throw new MediaError(`${which} is not a PNG, JPEG or WebP image`, 400);
    out.push({ bytes, mime });
  }
  return out;
}

// The free allowance is anonymous and shared by IP. Never use account credit,
// include credentials, or treat a Cloudflare model ID as consent to use img-forge.
async function stackbiltImage(model: string, key: string | null, p: ImageParams, signal?: AbortSignal) {
  if (key !== 'no-key') throw new MediaError('Enable anonymous Stackbilt images first', 403);
  const match = /^stackbilt\/(draft|standard|premium)\/([a-z0-9-]+\/[a-z0-9.-]+)$/.exec(model);
  if (!match || (p.n ?? 1) !== 1 || (p.size && p.size !== '1024x1024' && p.size !== 'auto'))
    throw new MediaError('Stackbilt requires one image (auto or 1024x1024)', 400);
  if (!cpuCanRunSharp()) throw new MediaError('Stackbilt requires a compatible decoder', 502);
  const sharp = (await import('sharp')).default;
  const origin = 'https://imgforge.stackbilt.dev';
  const id = '@cf/' + match[2];
  const response = await mediaFetch(origin + '/v2/generate', 'stackbilt', 'image', {
    method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: p.prompt, sync: true, cf_model: id, quality_tier: match[1], aspect_ratio: '1:1', output_format: 'webp' }),
  }, 120_000, signal);
  const job = await boundedMediaJson(response, 65_536) as {
    state?: string; model_id?: string; asset_url?: string; error?: unknown;
  };
  if (job?.error || job?.state !== 'completed' || job.model_id !== id || typeof job.asset_url !== 'string' || !job.asset_url)
    throw new MediaError('Invalid or substituted Stackbilt image job', 502);
  try {
    const url = new URL(job.asset_url, origin);
    if (url.origin !== origin || url.username || url.password) throw new Error();
    const res = await mediaFetch(url.href, 'stackbilt', 'image', { redirect: 'error' }, 30_000, signal);
    const bytes = await boundedMediaBody(res, MAX_IMAGE_DOWNLOAD_BYTES);
    // img-forge can return JPEG bytes with a PNG content type.
    const image = sharp(bytes, { limitInputPixels: 4096 * 4096, failOn: 'warning' });
    const meta = await image.metadata();
    if (!['jpeg', 'png', 'webp'].includes(meta.format) || (meta.pages ?? 1) !== 1) throw new Error();
    // Some workers return 4:3 even for a square request. Keep the whole frame.
    if (p.size === '1024x1024' && (meta.width !== 1024 || meta.height !== 1024)) {
      const square = await image.resize(1024, 1024, { fit: 'contain' }).toBuffer();
      return [{ b64_json: square.toString('base64') }];
    }
    await image.stats();
    return [{ b64_json: bytes.toString('base64') }];
  } catch {
    // Never log a private asset URL, an upstream error body or the prompt.
    throw new MediaError('Could not download or decode the Stackbilt image', 502);
  }
}

async function toshivImage(model: string, key: string | null, p: ImageParams, signal?: AbortSignal) {
  if (!key) throw new MediaError('Toshiv API key required', 401);
  const [width, height] = parseSize(p.size);
  if (model !== 'toshiv-v1' || (p.n ?? 1) !== 1 || (p.size && p.size !== width + 'x' + height)
    || [width, height].some(n => n < 256 || n > 1024 || n % 16)) {
    throw new MediaError('Toshiv Starter accepts one image, 256–1024 pixels per side in multiples of 16', 400);
  }
  if (!cpuCanRunSharp()) throw new MediaError('Toshiv requires a compatible image decoder', 502);
  const sharp = (await import('sharp')).default;
  const headers = bearerAuthHeader(key);
  const usage = await mediaFetch('https://toshiv.com/v1/usage', 'toshiv', 'image',
    { headers, redirect: 'error' }, 15_000, signal);
  const plan = await boundedMediaJson(usage, 32_768) as { plan?: string; credits_remaining?: number };
  if (plan?.plan !== 'starter') throw new MediaError('Toshiv requires the free Starter plan', 403);
  if (typeof plan.credits_remaining !== 'number' || plan.credits_remaining < 1) throw new MediaError('No free Toshiv credit available', 429);
  const response = await mediaFetch('https://toshiv.com/v1/images/generate', 'toshiv', 'image', {
    method: 'POST', redirect: 'error', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: p.prompt, width, height }),
  }, 120_000, signal);
  const job = await boundedMediaJson(response, 65_536) as {
    model?: string; status?: string; url?: string; credits_used?: number; error?: unknown;
  };
  if (job?.error || job?.status !== 'succeeded' || job.model !== model || job.credits_used !== 1 ||
      typeof job.url !== 'string' || !/^https:\/\/[a-z0-9-]+\.supabase\.co\/storage\/v1\/object\/sign\/generations\//.test(job.url)) {
    throw new MediaError('Invalid Toshiv image response', 502);
  }
  // The download URL is a short-lived credential. Do not log, return, or attach the API key to it.
  try {
    const asset = await mediaFetch(job.url, 'toshiv', 'image', { redirect: 'error' }, 30_000, signal);
    const bytes = await boundedMediaBody(asset, MAX_IMAGE_DOWNLOAD_BYTES);
    const image = sharp(bytes, { limitInputPixels: 1024 * 1024, failOn: 'warning' });
    const meta = await image.metadata();
    if (meta.width !== width || meta.height !== height || !['jpeg','png','webp'].includes(meta.format)) throw new Error();
    await image.stats();
    return [{ b64_json: bytes.toString('base64') }];
  } catch {
    throw new MediaError('Could not decode the requested Toshiv image', 502);
  }
}

async function callImageProvider(
  row: MediaModelRow,
  credential: ProviderCredential,
  p: ImageParams,
  pinned = false,
  clientSignal?: AbortSignal,
): Promise<Array<{ b64_json?: string; url?: string }>> {
  const key = credential.key;
  const [w, h] = parseSize(p.size);
  switch (row.platform) {
    case 'stackbilt':
      if (!pinned) throw new MediaError('Select Stackbilt explicitly', 403);
      return stackbiltImage(row.model_id, key, p, clientSignal);
    case 'clod':
      return clodImage(row.model_id, key, p, clientSignal);
    case 'toshiv':
      return toshivImage(row.model_id, key, p, clientSignal);
    case 'aihorde':
    case 'xkiro':
      return queuedImage(row.platform, row.model_id, key, p, pinned, clientSignal);
    case 'hfspaces':
      return spacesImage(row.model_id, key, p, clientSignal);
    case 'puter':
      return puterImage(row.model_id, key, p, clientSignal);
    case 'blaze':
    case 'electronhub': {
      const blaze = row.platform === 'blaze';
      const label = blaze ? 'BlazeAPI' : 'ElectronHub';
      const models = blaze
        ? ['free/gpt-image-2','free/nano-banana','free/nano-banana-2','free/nano-banana-2-lite','free/nano-banana-2.1','free/nano-banana-pro']
        : ['qwen-image-2512', 'flux-2-flex', 'realvisxl-5.0', 'flux-2-klein-base-4b', 'flux-2-klein-4b', 'flux-3-image-klein', 'sdxl-lightning', 'hidream-i1-fast', 'flux-2-klein-9b', 'flux-schnell', 'flux-2-klein-9b-kv', 'z-image-turbo', 'recraft-v4.1-flash', 'hidream-i1-dev', 'minimax-h3-image-highspeed'];
      if (blaze && (p.n ?? 1) !== 1) throw new MediaError('BlazeAPI supports one image per request', 400);
      if (!key) throw new MediaError(label + ' API key required', 401);
      if (!models.includes(row.model_id)) throw new MediaError('Unknown ' + label + ' image model', 400);
      if (!cpuCanRunSharp()) throw new MediaError(label + ' images require a compatible image decoder', 502);
      let sharp: typeof import('sharp').default;
      try { sharp = (await import('sharp')).default; }
      catch { throw new MediaError(label + ' images require the optional image decoder', 502); }
      const r = await mediaFetch(`${blaze ? BLAZE_BASE_URL : ELECTRONHUB_BASE_URL}/images/generations`, row.platform, 'image', {
        method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', ...bearerAuthHeader(key) },
        body: JSON.stringify({ model: row.model_id, prompt: p.prompt, n: p.n ?? 1, ...(blaze ? (p.size ? { size: p.size } : {}) : { size: p.size ?? '1024x1024' }), response_format: 'b64_json' }),
      }, 180_000);
      // Request inline images only: never fetch an untrusted or expiring URL
      // or forward credentials to a provider-supplied download location.
      const body = await boundedMediaJson(r, 32 * 1024 * 1024) as { model?: unknown; data?: { b64_json?: unknown }[]; error?: unknown } | null;
      // Blaze can echo the exact image ID without its free/ billing namespace.
      // Only the allowlisted, prefixed ID is ever sent upstream.
      const substituted = body?.model !== undefined && body.model !== row.model_id && !(blaze && body.model === row.model_id.slice(5));
      if (!body || body.error || substituted || !Array.isArray(body.data) || body.data.length !== (p.n ?? 1)) {
        throw new MediaError(label + ' returned an invalid or substituted image response', 502);
      }
      const images: Array<{ b64_json: string }> = [];
      for (const image of body.data) {
        if (!image || typeof image.b64_json !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.b64_json)) throw new MediaError(label + ' returned no inline image', 502);
        const bytes = Buffer.from(image.b64_json, 'base64');
        const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        const jpeg = bytes.length > 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217;
        const webp = bytes.length > 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
        if (!png && !jpeg && !webp) throw new MediaError(label + ' returned no recognized image', 502);
        try { await sharp(bytes, { limitInputPixels: 16 * 1024 * 1024, failOn: 'warning' }).stats(); }
        catch { throw new MediaError(label + ' returned an invalid or oversized image', 502); }
        images.push({ b64_json: image.b64_json });
      }
      return images;
    }
    case 'varosity':
      return nativeMediaResult(varosityImage(row.model_id, key, p));
    case 'cloudinary':
      return cloudinaryImage(row.model_id, key, p, clientSignal);
    case 'apify':
      return nativeMediaResult(apifyImage(row.model_id, key, p));
    case 'novai':
      return callNovaiImage(row, key, p);
    case 'plugsky': {
      // Both routes share the monthly image allowance. dall-e-3 is Plugsky's
      // compatibility alias for FLUX Dev, NOT OpenAI DALL-E (catalog label).
      if (!['plugsky-flux', 'dall-e-3'].includes(row.model_id)) {
        throw new MediaError('Plugsky requires a verified free image route', 400);
      }
      const r = await mediaFetch(`${PLUGSKY_BASE_URL}/images/generations`, 'plugsky', 'image', {
        method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', ...bearerAuthHeader(key) },
        body: JSON.stringify({ model: row.model_id, prompt: p.prompt, n: p.n ?? 1,
          ...(p.size ? { size: p.size } : {}), response_format: 'b64_json' }),
      });
      const j = await boundedMediaJson(r, MAX_IMAGE_JSON_BYTES) as { data?: { b64_json?: unknown }[]; error?: unknown } | null;
      if (j?.error || !Array.isArray(j?.data) || !j.data.length ||
          j.data.some(i => !i || typeof i.b64_json !== 'string' || !i.b64_json.trim())) {
        throw new MediaError('plugsky returned no image data', 502);
      }
      return j.data.map(i => ({ b64_json: i.b64_json as string }));
    }
    case 'kenari': {
      requireKenariFreeModel(row.model_id);
      const r = await mediaFetch(`${KENARI_BASE_URL}/images/generations`, 'kenari', 'image', {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', ...bearerAuthHeader(key) },
        body: JSON.stringify({ model: row.model_id, prompt: p.prompt, n: p.n ?? 1,
          size: p.size ?? '1024x1024', response_format: 'b64_json' }),
      });
      const j = await boundedMediaJson(r, MAX_IMAGE_JSON_BYTES) as { data?: { b64_json?: unknown }[]; error?: unknown } | null;
      if (j?.error || !Array.isArray(j?.data) || !j.data.length ||
          j.data.some(i => !i || typeof i.b64_json !== 'string' || !i.b64_json.trim())) {
        throw new MediaError('kenari returned no image data', 502);
      }
      return j.data.map(i => ({ b64_json: i.b64_json as string }));
    }
    case 'agnes': {
      const r = await mediaFetch('https://apihub.agnes-ai.com/v1/images/generations', 'agnes', 'image', {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', ...bearerAuthHeader(key) },
        body: JSON.stringify({ model: row.model_id, prompt: p.prompt, n: p.n ?? 1, size: `${w}x${h}`,
          return_base64: true, extra_body: { response_format: 'b64_json' } }),
      }, FETCH_TIMEOUT_MS, clientSignal);
      const j = await boundedMediaJson(r, MAX_IMAGE_JSON_BYTES) as { data?: ({ b64_json?: unknown; url?: unknown } | null)[]; error?: unknown } | null;
      // Agnes keeps the b64_json key and leaves it empty when it sends only a
      // URL, so an empty or unreadable value must fall back to the URL.
      const images = (!j?.error && Array.isArray(j?.data) ? j.data : []).map(i => ({
        ...(typeof i?.b64_json === 'string' && sniffImageMime(Buffer.from(i.b64_json.slice(0, 24), 'base64')) ? { b64_json: i.b64_json } : {}),
        ...(typeof i?.url === 'string' && i.url ? { url: i.url } : {}),
      }));
      if (!images.length || images.some(i => !i.b64_json && !i.url)) throw new MediaError('agnes returned no image data', 502);
      return images;
    }
    case 'custom': {
      if (!credential.baseUrl) throw new MediaError('custom image provider is missing base_url', 500);
      const body: Record<string, unknown> = { model: row.model_id, prompt: p.prompt };
      if (p.n !== undefined) body.n = p.n;
      if (p.size) body.size = p.size;
      const r = await mediaFetch(`${credential.baseUrl}/images/generations`, 'custom', 'image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...bearerAuthHeader(key) },
        body: JSON.stringify(body),
      });
      const j = (await boundedMediaJson(r, MAX_IMAGE_JSON_BYTES)) as { data?: { b64_json?: string; url?: string }[] };
      return (j.data ?? []).map(i => ({ b64_json: i.b64_json, url: i.url }));
    }
    case 'nvidia': {
      // NVIDIA NIM image models live at ai.api.nvidia.com/v1/genai/{model};
      // response is { artifacts: [{ base64 }] }. The hosted FLUX deployments
      // do not share one request schema: FLUX.1 Dev rejects the four-step
      // defaults used by Schnell, while FLUX.2 Klein rejects `mode` and
      // guidance fields entirely.
      let body: Record<string, unknown>;
      switch (row.model_id) {
        case 'black-forest-labs/flux.1-dev':
          body = {
            prompt: p.prompt,
            mode: 'base',
            steps: 28,
            width: 1024,
            height: 1024,
            cfg_scale: 3.5,
          };
          break;
        case 'black-forest-labs/flux.2-klein-4b':
          body = { prompt: p.prompt, steps: 4, width: 1024, height: 1024 };
          break;
        default:
          body = { prompt: p.prompt, mode: 'base', steps: 4, width: w, height: h };
      }
      const r = await mediaFetch(`https://ai.api.nvidia.com/v1/genai/${row.model_id}`, 'nvidia', 'image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
      });
      const j = (await boundedMediaJson(r, MAX_IMAGE_JSON_BYTES)) as { artifacts?: { base64?: string }[] };
      return (j.artifacts ?? []).map(a => ({ b64_json: a.base64 }));
    }
    case 'pollinations': {
      // Keyless GET image endpoint returns raw image bytes.
      const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(p.prompt)}?width=${w}&height=${h}&nologo=true&model=${encodeURIComponent(row.model_id)}`;
      const r = await mediaFetch(url, 'pollinations', 'image', { method: 'GET' });
      const buf = await boundedMediaBody(r, MAX_IMAGE_DOWNLOAD_BYTES);
      return [{ b64_json: buf.toString('base64') }];
    }
    case 'cloudflare': {
      const { accountId, token } = parseCfKey(key);
      const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${row.model_id}`;
      // Most CF image models take a JSON body. The FLUX.2 family declares a
      // multipart input schema and rejects JSON outright ("required properties
      // at '/' are 'multipart'"), so those rows opt in through catalog meta.
      let init: RequestInit;
      if (mediaRequestStyle(row) === 'multipart') {
        // Never set Content-Type by hand — FormData supplies the boundary.
        const form = new FormData();
        form.append('prompt', p.prompt);
        form.append('width', String(w));
        form.append('height', String(h));
        // Billed per step and the default is undocumented: send the count the
        // neuron meter charges for.
        if (row.model_id === '@cf/black-forest-labs/flux-2-dev') form.append('steps', String(FLUX_2_DEV_STEPS));
        // FLUX.2 takes up to 4 reference images (each ≤512x512) as
        // input_image_0..3 for editing; the chain gate keeps this to the
        // multipart deployments that accept them.
        if (p.inputImages?.length) {
          for (const [i, img] of p.inputImages.slice(0, 4).entries()) {
            form.append(`input_image_${i}`, new Blob([img.bytes], { type: img.mime }));
          }
        }
        init = { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form };
      } else {
        // Cloudflare's FLUX.1 Schnell schema is prompt-only; dimensions that
        // the other JSON image models accept are rejected as extra fields.
        const body = row.model_id === '@cf/black-forest-labs/flux-1-schnell'
          ? { prompt: p.prompt }
          : { prompt: p.prompt, width: w, height: h };
        init = {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        };
      }
      const imageUsage = { tiles: Math.ceil(w / 512) * Math.ceil(h / 512), inputImages: Math.min(p.inputImages?.length ?? 0, 4) };
      const r = await meterCloudflare(`${accountId}:${token}`, row.model_id, imageUsage,
        () => mediaFetch(url, 'cloudflare', 'image', init), () => imageUsage, capAsMediaError);
      // FLUX returns JSON { result: { image: <b64> } }; SDXL returns raw PNG bytes.
      const ct = r.headers.get('content-type') ?? '';
      if (ct.includes('application/json')) {
        const j = (await boundedMediaJson(r, MAX_IMAGE_JSON_BYTES)) as { result?: { image?: string } };
        const b64 = j.result?.image;
        if (!b64) throw new MediaError('cloudflare returned no image', 502);
        return [{ b64_json: b64 }];
      }
      const buf = await boundedMediaBody(r, MAX_IMAGE_DOWNLOAD_BYTES);
      return [{ b64_json: buf.toString('base64') }];
    }
    case 'siliconflow': {
      const r = await mediaFetch('https://api.siliconflow.com/v1/images/generations', 'siliconflow', 'image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: row.model_id, prompt: p.prompt, image_size: `${w}x${h}` }),
      });
      const j = (await boundedMediaJson(r, MAX_IMAGE_JSON_BYTES)) as { images?: { url?: string }[]; data?: { url?: string }[] };
      return (j.images ?? j.data ?? []).map(i => ({ url: i.url }));
    }
    default:
      throw new MediaError(`no image adapter for platform '${row.platform}'`, 500);
  }
}

// Upper bounds for upstream bodies read whole (#2270). Each is far above a real
// response, so only a broken or hostile upstream (or custom base URL) meets it.
// Image bytes: the cap every other image download here uses.
// Image JSON: up to four (n <= 4) such images as base64 (x4/3), plus JSON.
const MAX_IMAGE_JSON_BYTES = 96 * 1024 * 1024;
// Speech: other speech adapters cap at 20-32 MB. Speech input has no length
// limit, and five minutes of 48 kHz stereo 16-bit WAV is about 58 MB.
const MAX_SPEECH_BYTES = 64 * 1024 * 1024;
const MAX_SPEECH_JSON_BYTES = 96 * 1024 * 1024;
// Pollinations video can be 120 s long (nova-reel), more than the 5-10 s clips
// the 100 MB video cap was set for: 120 s at 1080p and ~10 Mbit/s is ~150 MB.
const MAX_POLLINATIONS_VIDEO_BYTES = 256 * 1024 * 1024;
// Job and result-URL JSON (video jobs, NovAI image, Free.ai speech) carries
// ids, a status and a URL: a few hundred bytes.
const MAX_MEDIA_JOB_JSON_BYTES = 4 * 1024 * 1024;
// Transcription JSON: text plus optional segments for a 25 MB upload.
const MAX_TRANSCRIPTION_JSON_BYTES = 32 * 1024 * 1024;

// CLōD bills beyond the daily allowance. A $0 sandbox key cannot use these
// grants. Check the actual account before each submission, not a local count
// (other keys and the dashboard share the pool). Never follow signed URLs.
function clodClient(key: string | null, kind: 'image' | 'video', caller?: AbortSignal) {
  if (!key) throw new MediaError('CLōD key required', 401);
  const auth = bearerAuthHeader(key);
  const timeout = AbortSignal.timeout(kind === 'image' ? 140_000 : 330_000);
  const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
  const zero = (value: unknown) => value === 0 || (typeof value === 'string' && /^0(?:\.0+)?$/.test(value));
  async function request(path: string, payload?: object) {
    const response = await mediaFetch(CLOD_BASE_URL + path, 'clod', kind, {
      method: payload ? 'POST' : 'GET', redirect: 'error',
      headers: {
        ...auth, 'User-Agent': 'FreeLLMAPI/1.0',
        ...(payload ? { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
    }, payload ? 120_000 : 30_000, signal);
    const cost = response.headers.get('x-clod-cost-usd');
    if (cost !== null && !zero(cost)) {
      await response.body?.cancel();
      throw new MediaError('CLōD reported a nonzero or invalid charge', 402);
    }
    return response;
  }
  async function checkBilling() {
    const summary = await boundedMediaJson(await request('/billing/summary'), 128 * 1024) as
      { balance?: unknown; spent_today?: unknown; auto_reload?: { enabled?: unknown }; error?: unknown } | null;
    if (!summary || summary.error || !zero(summary.balance) || !zero(summary.spent_today) ||
        summary.auto_reload?.enabled !== false) {
      throw new MediaError('CLōD media requires a verified zero balance, no spend today and auto-reload off', 402);
    }
  }
  return { request, checkBilling, signal, zero };
}

async function clodImage(model: string, key: string | null, p: ImageParams, caller?: AbortSignal) {
  if (model !== 'clod/flux-1-schnell' || (p.n ?? 1) !== 1 || (p.size && p.size !== 'auto' && p.size !== '1024x1024') ||
      p.image || p.mask || p.inputImages || p.inputMask) {
    throw new MediaError('CLōD free images require a single 1024x1024 text-to-image request', 400);
  }
  if (!cpuCanRunSharp()) throw new MediaError('CLōD requires a compatible decoder', 502);
  const { request, checkBilling, zero } = clodClient(key, 'image', caller);
  await checkBilling();
  const response = await request('/images/generations', {
    model, prompt: p.prompt, size: '1024x1024', n: 1, response_format: 'b64_json',
  });
  const result = await boundedMediaJson(response, 16 * 1024 * 1024) as {
    model?: string; error?: unknown; usage?: { cost?: unknown }; data?: { b64_json?: unknown }[];
  } | null;
  if (!result || result.error || (result.model !== undefined && result.model !== model) ||
      !zero(response.headers.get('x-clod-cost-usd') ?? result.usage?.cost) ||
      (result.usage?.cost !== undefined && !zero(result.usage.cost)) ||
      !Array.isArray(result.data) || result.data.length !== 1 || typeof result.data[0]?.b64_json !== 'string') {
    throw new MediaError('Invalid or unverified CLōD image result', 502);
  }
  await checkBilling();
  const bytes = Buffer.from(result.data[0].b64_json, 'base64');
  try {
    const sharp = (await import('sharp')).default;
    const image = sharp(bytes, { limitInputPixels: 1024 * 1024 });
    const meta = await image.metadata();
    if (meta.width !== 1024 || meta.height !== 1024 || !['jpeg', 'png', 'webp'].includes(meta.format) ||
        (meta.pages ?? 1) !== 1) throw new Error();
    await image.raw().toBuffer();
  } catch { throw new MediaError('Invalid CLōD image data', 502); }
  return [{ b64_json: bytes.toString('base64') }];
}

async function clodVideo(model: string, key: string | null, p: VideoParams, caller?: AbortSignal) {
  if (model !== 'clod/ltx-2p5' || (p.duration ?? 3) !== 3 || (p.aspectRatio ?? '16:9') !== '16:9' ||
      p.image !== undefined || p.seed !== undefined || p.audio === true) {
    throw new MediaError('CLōD free video requires a three-second landscape text-to-video request', 400);
  }
  const { request, checkBilling, signal, zero } = clodClient(key, 'video', caller);
  type Job = { id?: string; model?: string; status?: string; error?: unknown; usage?: { cost?: unknown } };
  async function job(response: Response, expectedId?: string) {
    const data = await boundedMediaJson(response, MAX_MEDIA_JOB_JSON_BYTES) as Job | null;
    if (!data || data.error || typeof data.id !== 'string' || !/^[\w-]{1,200}$/.test(data.id) ||
        (expectedId && data.id !== expectedId) || (data.model !== undefined && data.model !== model) ||
        (data.usage?.cost !== undefined && !zero(data.usage.cost)) ||
        !['queued', 'pending', 'in_progress', 'completed'].includes(data.status ?? '')) {
      throw new MediaError('Invalid or failed CLōD video job', 502);
    }
    return data;
  }
  await checkBilling();
  const submitted = await job(await request('/videos', {
    model, prompt: p.prompt, seconds: 3, size: '1280x704', generate_audio: false,
  }));
  const path = '/videos/' + submitted.id;
  let current = submitted;
  while (current.status !== 'completed') {
    await wait(4000, undefined, { signal });
    current = await job(await request(path), submitted.id);
  }
  if (current.model !== model && submitted.model !== model) throw new MediaError('Missing CLōD video model', 502);
  await checkBilling();
  const video = await boundedMediaBody(await request(path + '/content'), 64 * 1024 * 1024);
  if (video.length < 24 || video.toString('ascii', 4, 8) !== 'ftyp') throw new MediaError('Invalid CLōD MP4', 502);
  return { video, contentType: 'video/mp4' };
}

async function puterImage(model: string, key: string | null, p: ImageParams, signal?: AbortSignal) {
  if (!key) throw new MediaError('Puter token required', 401);
  const inline = model === 'flux.1-schnell';
  const pruna = model === 'p-image';
  if (!inline && !pruna && model !== 'flux-2-klein-4b') throw new MediaError('Unsupported Puter image model', 400);
  const size = inline ? '1024x1024' : pruna ? 'auto' : '512x512';
  if ((p.n ?? 1) !== 1 || p.image || p.inputImages || (p.size && p.size !== 'auto' && p.size !== size)) {
    throw new MediaError('This Puter route supports one ' + size + ' text-to-image result', 400);
  }
  if (!cpuCanRunSharp()) throw new MediaError('Puter images require a compatible decoder', 502);
  const sharp = (await import('sharp')).default;
  const route = inline
    ? { provider: 'cloudflare-image-generation', model: '@cf/black-forest-labs/flux-1-schnell', steps: 4 }
    : pruna
      ? { provider: 'replicate-image-generation', model: 'prunaai/p-image', num_outputs: 1 }
      : { provider: 'replicate-image-generation', model: 'black-forest-labs/flux-2-klein-4b', output_megapixels: '0.25', num_outputs: 1 };
  const response = await mediaFetch('https://api.puter.com/drivers/call', 'puter', 'image', {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json', ...bearerAuthHeader(key) },
    body: JSON.stringify({
      interface: 'puter-image-generation', driver: 'ai-image', method: 'generate',
      args: { ...route, prompt: p.prompt }, test_mode: false,
    }),
  }, 120_000, signal);
  const body = await boundedMediaJson(response, inline ? 12 * 1024 * 1024 : 32 * 1024) as
    { error?: unknown; result?: unknown; fallbackModel?: unknown; usageDetails?: { fallbackModel?: unknown } } | string | null;
  const result = typeof body === 'string' ? body : body?.result;
  if (typeof result !== 'string' || (body && typeof body !== 'string' && (body.error || body.fallbackModel || body.usageDetails?.fallbackModel))) {
    throw new MediaError('Invalid Puter image response', 502);
  }
  let bytes: Buffer;
  if (inline) {
    const encoded = result.replace(/^data:image\/(?:jpeg|jpg|webp|png);base64,/i, '');
    if (!/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded)) throw new MediaError('Invalid Puter inline image', 502);
    bytes = Buffer.from(encoded, 'base64');
  } else {
    // Replicate returns a temporary URL. Never follow redirects, forward the
    // Puter credential, or expose the download URL in the response.
    let url: URL;
    try { url = new URL(result); }
    catch { throw new MediaError('Invalid Puter image location', 502); }
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        !/^([a-z0-9-]+\.)*replicate\.delivery$/.test(url.hostname) ||
        !(await assessProviderUrl(url.href, { blockPrivate: true })).allowed) {
      throw new MediaError('Unsafe Puter image location', 502);
    }
    const asset = await mediaFetch(url.href, 'puter', 'image', { method: 'GET', redirect: 'error' }, 45_000, signal);
    bytes = await boundedMediaBody(asset, 8 * 1024 * 1024);
  }
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(sniffImageMime(bytes) ?? '')) {
    throw new MediaError('Invalid Puter image', 502);
  }
  try { await sharp(bytes, { limitInputPixels: 16 * 1024 * 1024, failOn: 'warning' }).stats(); }
  catch { throw new MediaError('Invalid Puter image data', 502); }
  return [{ b64_json: bytes.toString('base64') }];
}

const cloudinaryCost = new Map([
  ['flux-2-klein-9b', 1], ['flux-2-flash', 1], ['gpt-image-2.6-flare', 5], ['recraft-v4.1-utility', 4],
]);

async function cloudinaryImage(model: string, key: string | null, p: ImageParams, signal?: AbortSignal) {
  const auth = cloudinaryCredentials(key ?? '');
  const units = cloudinaryCost.get(model);
  if (!auth) throw new MediaError('Cloudinary needs a CLOUDINARY_URL credential', 401);
  if (!units || (p.n ?? 1) !== 1 || p.image || p.inputImages || (p.size && p.size !== 'auto')) {
    throw new MediaError('Cloudinary requires a supported model and one default-size text-to-image request', 400);
  }
  if (!cpuCanRunSharp()) throw new MediaError('Cloudinary requires a compatible image decoder', 502);
  const sharp = (await import('sharp')).default;
  if (!reserveMonthlyCalls('cloudinary', auth.cloud, units)) throw new MediaError('Cloudinary local monthly allowance exhausted', 429);
  const response = await mediaFetch('https://api.cloudinary.com/v2/generate/' + auth.cloud + '/text_to_image', 'cloudinary', 'image', {
    method: 'POST', redirect: 'error',
    headers: { Authorization: 'Basic ' + auth.basic, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: p.prompt, model: { id: model }, target: { target_type: 'temporary' } }),
  }, 180_000, signal);
  const body = await boundedMediaJson(response, 512 * 1024) as {
    data?: { assets?: Array<{ model?: { id?: string }; storage?: { storage_type?: string; secure_url?: string } }> };
    error?: unknown;
  };
  const assets = body?.data?.assets;
  const asset = assets?.[0];
  if (body?.error || !Array.isArray(assets) || assets.length !== 1 || asset?.model?.id !== model ||
      asset.storage?.storage_type !== 'temporary' || typeof asset.storage.secure_url !== 'string') {
    throw new MediaError('Cloudinary did not return the requested temporary image', 502);
  }
  let url: URL;
  try { url = new URL(asset.storage.secure_url); }
  catch { throw new MediaError('Invalid Cloudinary asset location', 502); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !/^upload-[a-z0-9-]+\.cloudinary\.com$/.test(url.hostname) || !url.pathname.startsWith('/v2/') ||
      !url.pathname.includes('/uploads/')) throw new MediaError('Unexpected Cloudinary asset location', 502);
  // Retrieve temporary output without account credentials; never relay the signed URL.
  const file = await mediaFetch(url.href, 'cloudinary', 'image', { method: 'GET', redirect: 'error' }, 45_000, signal);
  const bytes = await boundedMediaBody(file, 16 * 1024 * 1024);
  if (!['image/png', 'image/webp', 'image/jpeg'].includes(sniffImageMime(bytes) ?? '')) throw new MediaError('Invalid Cloudinary image', 502);
  try { await sharp(bytes, { limitInputPixels: 16 * 1024 * 1024, failOn: 'warning' }).stats(); }
  catch { throw new MediaError('Invalid Cloudinary image data', 502); }
  return [{ b64_json: bytes.toString('base64') }];
}

/** Bound a streamed body even when Content-Length is absent or dishonest. */
async function boundedMediaBody(response: Response, maximum: number): Promise<Buffer> {
  if (!response.body || Number(response.headers.get('content-length')) > maximum) {
    await response.body?.cancel(); throw new MediaError('Media response is missing or too large', 502);
  }
  const reader = response.body.getReader(), chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.length;
      if (size > maximum) { await reader.cancel(); throw new MediaError('Media response is too large', 502); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}

/** Bound streamed JSON even when Content-Length is absent or dishonest. */
async function boundedMediaJson(response: Response, maximum: number): Promise<unknown> {
  const bytes = await boundedMediaBody(response, maximum);
  try { return JSON.parse(bytes.toString('utf8')); }
  catch { throw new MediaError('Media provider returned invalid JSON', 502); }
}

/** The start of an upstream error body, for the error message only. The rest
 *  is never read, so an endless error body cannot fill memory. */
async function mediaErrorText(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader(), chunks: Buffer[] = [];
  let size = 0;
  try {
    while (size < 4096) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.length; chunks.push(Buffer.from(value));
    }
  } catch { /* the status is the error; its text is a hint */ }
  finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return Buffer.concat(chunks).toString('utf8');
}

/** CogView returns a signed UFile URL, sometimes labelled PNG while containing
 * JPEG bytes. Decode a bounded image and return normalized PNG base64 so SDKs
 * do not inherit that incorrect MIME type or an expiring upstream URL. */
async function queuedImage(platform:'aihorde'|'xkiro',model:string,key:string|null,p:ImageParams,pinned:boolean,clientSignal?:AbortSignal){
  const horde=platform==='aihorde',size=horde?'512x512':'1024x1024';
  const allowed=horde?['Flat-2D Animerge','stable_diffusion','Deliberate','Dreamshaper','AbsoluteReality','AIO Pixel Art','Anything v5']:['sensenova/sensenova-u1.5-lite'];
  if(!allowed.includes(model)||p.n!=null&&p.n!==1||p.size!=null&&p.size!==size)throw new MediaError(platform+' requires one '+size+' image on a supported route',400);
  if(horde&&p.image&&p.image.length>1)throw new MediaError('AI Horde img2img accepts one source image',400);
  if(!horde&&!key)throw new MediaError('xKiro key required',401);
  if(!cpuCanRunSharp())throw new MediaError('Image decoder unavailable',502);
  const sharp=(await import('sharp')).default,base=horde?'https://aihorde.net/api/v2/generate/':'https://api.xkiro.com/v1/images/generations';
  const hordeKey=key?.trim();
  const headers:Record<string,string>=horde?{apikey:hordeKey&&hordeKey!=='no-key'?hordeKey:'0000000000','Client-Agent':'FreeLLMAPI:1:freellmapi.co'}:{Authorization:'Bearer '+key};
  // Anonymous workers may quote a wait of 10–15 minutes. Only an explicit
  // Pixel Art request or a masked one waits that long: no other provider takes
  // a mask, so there is nothing to fail over to. The rest keeps the 2m cap.
  const masked=horde&&!!p.inputMask,slowQueue=masked||horde&&pinned&&model==='AIO Pixel Art';
  const timedOut=masked?'AI Horde did not finish the masked image in 20 minutes. A free AI Horde key gives a better place in the queue':'Image generation timed out';
  const deadline=Date.now()+(slowQueue?20*60_000:120_000), remaining=()=>{const t=deadline-Date.now();if(t<=0)throw new MediaError(timedOut,504);return t;};
  const json=async(path:string,body?:unknown,max=256000)=>await boundedMediaJson(await mediaFetch(base+path,platform,'image',{method:body?'POST':'GET',headers:{...headers,'Content-Type':'application/json'},redirect:'error',...(body?{body:JSON.stringify(body)}:{})},Math.min(remaining(),120_000),clientSignal),max) as
    {id?:string;model?:string;status?:string;faulted?:boolean;done?:boolean;generations?:{model?:string;censored?:boolean;img?:string}[];data?:{url?:string}[]};
  // Horde img2img: source_image/source_processing are top-level job fields
  // (GenerationInputStable), NOT inside params. With a `source_mask` the job
  // becomes inpainting; the mask selects the areas to repaint and must be a
  // base64 webp like the source. Keep the adapter's 512 square output;
  // non-square sources stretch, the strength knob is out of scope. xKiro's
  // OpenAI shape has no edit field at all.
  const source=horde?p.inputImages?.[0]:undefined;
  const toHordeB64=async(part:{bytes:Buffer;mime:string},which:string)=>{
    // The Horde contract names a base64-encoded webp; transcode whatever the
    // caller sent (PNG/JPEG/WEBP) so workers always get the declared format.
    let webp:Buffer;
    try{webp=await sharp(part.bytes,{limitInputPixels:16*1024*1024}).webp({lossless:true}).toBuffer();}
    catch{throw new MediaError(which+' could not be decoded (corrupt, or over 16 megapixels)',400);}
    return webp.toString('base64');
  };
  const sourceB64=source?await toHordeB64(source,'image input'):undefined;
  const maskB64=horde&&p.inputMask?await toHordeB64(p.inputMask,'mask input'):undefined;
  const job=await json(horde?'async':'',horde?{prompt:p.prompt,models:[model],params:{width:512,height:512,steps:10,n:1},...(sourceB64?{source_image:sourceB64,source_processing:maskB64?'inpainting':'img2img'}:{}),...(maskB64?{source_mask:maskB64}:{}),nsfw:false,censor_nsfw:true,r2:false,shared:false}:{prompt:p.prompt,model,n:1,size});
  if(typeof job?.id!=='string'||!/^[a-zA-Z0-9-]{4,120}$/.test(job.id)||!horde&&job.model!==model)throw new MediaError('Invalid image job',502);
  try { for(;;){
    await wait(Math.min(remaining(),slowQueue?10_000:horde?5000:3000),undefined,{signal:clientSignal});
    const info=await json((horde?'check/':'/')+job.id);
    let bytes:Buffer;
    if(horde){
      if(info.faulted)throw new MediaError('Horde job failed',502);
      if(!info.done)continue;
      const g=(await json('status/'+job.id,undefined,16*1024*1024)).generations?.[0];
      if(!g||g.censored||g.model!==model||typeof g.img!=='string'||!g.img.length||!/^[A-Za-z0-9+/]+=*$/.test(g.img))throw new MediaError('Horde returned no matching inline image',502);
      bytes=Buffer.from(g.img,'base64');
    }else{
      if(['pending','processing','queued'].includes(info.status??''))continue;
      if(info.status!=='succeeded'||info.model!==model||!info.data?.[0]?.url)throw new MediaError('xKiro image job did not produce the requested model',502);
      const url=new URL(info.data[0].url);
      if(url.origin!=='https://cdn.xkiro.com'||url.username||url.password||!(await assessProviderUrl(url.href)).allowed)throw new MediaError('Invalid image download origin',502);
      const r=await mediaFetch(url.href,platform,'image',{redirect:'error'},remaining());
      if(!r.body)throw new MediaError('Missing image body',502);
      const reader=r.body.getReader(),chunks:Buffer[]=[];let n=0;
      try{for(;;){const {done,value}=await reader.read();if(done)break;n+=value.length;if(n>16*1024*1024)throw new MediaError('Image exceeds size limit',502);chunks.push(Buffer.from(value));}}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
      bytes=Buffer.concat(chunks);
    }
    const normalized=await sharp(bytes,{limitInputPixels:16*1024*1024,failOn:'warning'}).png().toBuffer();
    if(normalized.length>16*1024*1024)throw new MediaError('Image exceeds size limit',502);
    return [{b64_json:normalized.toString('base64')}];
  }} catch(error) {
    // Cancel only this request's validated Horde job; never leave an abandoned
    // queue entry consuming volunteer capacity after timeout/disconnect.
    if(horde) await mediaFetch(base+'status/'+job.id,platform,'image',{method:'DELETE',headers,redirect:'error'},3500)
      .then(r=>r.body?.cancel()).catch(()=>{});
    throw error;
  }
}
async function callNovaiImage(row: MediaModelRow, key: string | null, p: ImageParams): Promise<Array<{ b64_json: string }>> {
  if (!key) throw new MediaError('NovAI API key required', 401);
  if (row.model_id !== 'cogview-3-flash') throw new MediaError('NovAI images support only the tested free CogView 3 Flash route', 400);
  if ((p.n !== undefined && p.n !== 1) || (p.size !== undefined && p.size !== '1024x1024')) {
    throw new MediaError('NovAI CogView 3 Flash supports one 1024x1024 image per request through this adapter', 400);
  }
  // Keep the gateway bootable on installations without a compatible native
  // image library. In particular, loading libvips on pre-SSE4.2 CPUs can crash
  // the process, not merely reject the import. Fail only this route, before
  // spending provider quota, and let the existing media chain fail over.
  if (!cpuCanRunSharp()) throw new MediaError('NovAI images require a compatible image decoder', 502);
  let sharp: typeof import('sharp').default;
  try { sharp = (await import('sharp')).default; }
  catch { throw new MediaError('NovAI images require the optional image decoder', 502); }
  const deadline = Date.now() + FETCH_TIMEOUT_MS;
  const remaining = () => {
    if (Date.now() >= deadline) throw new MediaError('NovAI image generation timed out', 504);
    return Math.max(1, deadline - Date.now());
  };
  const response = await mediaFetch(`${NOVAI_BASE_URL}/images/generations`, 'novai', 'image', {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json', ...bearerAuthHeader(key) },
    body: JSON.stringify({ model: row.model_id, prompt: p.prompt, size: '1024x1024', n: 1 }),
  }, remaining());
  const body = await boundedMediaJson(response, MAX_MEDIA_JOB_JSON_BYTES) as { error?: unknown; model?: unknown; data?: { url?: unknown }[] } | null;
  if (body?.error || (body?.model !== undefined && body.model !== row.model_id) || !Array.isArray(body?.data)
      || body.data.length !== 1 || typeof body.data[0]?.url !== 'string') {
    throw new MediaError('NovAI returned an invalid image response', 502);
  }
  let url: URL;
  try { url = new URL(body.data[0].url); } catch { throw new MediaError('NovAI returned an invalid image URL', 502); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash
      || !(url.hostname === 'aiapi-pro.com' || url.hostname.endsWith('.ufileos.com'))
      || !(await assessProviderUrl(url.href)).allowed) {
    throw new MediaError('NovAI returned an unsafe image URL', 502);
  }
  // No authorization on output downloads; redirects cannot move the request
  // outside the allowlist or turn a signed URL into a private-network fetch.
  const image = await mediaFetch(url.href, 'novai', 'image', { method: 'GET', redirect: 'error' }, remaining());
  const maxBytes = 16 * 1024 * 1024;
  if (!image.body || Number(image.headers.get('content-length')) > maxBytes) {
    await image.body?.cancel(); throw new MediaError('NovAI image output is missing or too large', 502);
  }
  const reader = image.body.getReader(), chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      remaining();
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) { await reader.cancel(); throw new MediaError('NovAI image output is too large', 502); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  const bytes = Buffer.concat(chunks);
  const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (!png && !jpeg) throw new MediaError('NovAI returned no recognized PNG or JPEG image', 502);
  try {
    const normalized = await sharp(bytes, { limitInputPixels: 16 * 1024 * 1024, failOn: 'warning' }).png().toBuffer();
    if (normalized.length > maxBytes) throw new Error('Decoded image too large');
    return [{ b64_json: normalized.toString('base64') }];
  } catch {
    throw new MediaError('NovAI returned an invalid or oversized image', 502);
  }
}

async function callHuggingFaceVideo(
  row: MediaModelRow,
  key: string | null,
  p: VideoParams,
  clientSignal?: AbortSignal,
): Promise<{ video: Buffer; contentType: string }> {
  if (!key) throw new MediaError('huggingface key required', 401);
  const providerModelId = videoMeta(row).providerModelId;
  if (!providerModelId) {
    throw new MediaError(`huggingface video model '${row.model_id}' is missing providerModelId metadata`, 500);
  }

  const deadline = Date.now() + VIDEO_FETCH_TIMEOUT_MS;
  const remaining = () => Math.max(1, deadline - Date.now());
  const query = '?_subdomain=queue';
  const queueUrl = `https://router.huggingface.co/fal-ai/${providerModelId}${query}`;
  const submitted = await mediaFetch(queueUrl, 'huggingface', 'video', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      prompt: p.prompt,
      ...(p.seed !== undefined ? { seed: p.seed } : {}),
    }),
  }, remaining(), clientSignal);
  const queue = (await boundedMediaJson(submitted, MAX_MEDIA_JOB_JSON_BYTES)) as {
    request_id?: string;
    status?: string;
    response_url?: string;
  };
  if (!queue.request_id || !queue.response_url) {
    throw new MediaError('huggingface returned no video job id', 502);
  }

  // Hugging Face's fal router returns a fal queue response URL. Only reuse its
  // path; all polling stays on router.huggingface.co so the HF token is never
  // sent to an arbitrary host supplied in an upstream JSON body.
  let responsePath: string;
  try {
    responsePath = new URL(queue.response_url, 'https://queue.fal.run').pathname;
  } catch {
    throw new MediaError('huggingface returned an invalid video job URL', 502);
  }
  const routedJobUrl = `https://router.huggingface.co/fal-ai${responsePath}`;
  let status = queue.status ?? 'IN_QUEUE';
  while (status !== 'COMPLETED') {
    if (status === 'FAILED' || status === 'CANCELLED') {
      throw new MediaError(`huggingface video job ${status.toLowerCase()}`, 502);
    }
    if (remaining() <= 1) throw new MediaError('huggingface video generation timed out', 504);
    throwIfClientGone(clientSignal);
    await new Promise(resolve => setTimeout(resolve, 500));
    const polled = await mediaFetch(`${routedJobUrl}/status${query}`, 'huggingface', 'video', {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}` },
    }, remaining(), clientSignal);
    const state = (await boundedMediaJson(polled, MAX_MEDIA_JOB_JSON_BYTES)) as { status?: string; error?: string };
    if (!state.status) throw new MediaError('huggingface returned an invalid video job status', 502);
    status = state.status;
  }

  const completed = await mediaFetch(`${routedJobUrl}${query}`, 'huggingface', 'video', {
    method: 'GET',
    headers: { Authorization: `Bearer ${key}` },
  }, remaining(), clientSignal);
  const result = (await boundedMediaJson(completed, MAX_MEDIA_JOB_JSON_BYTES)) as { video?: { url?: string; content_type?: string } };
  const videoUrl = result.video?.url;
  if (!videoUrl) throw new MediaError('huggingface returned no video URL', 502);
  // Every other URL this adapter contacts is built from constants; this one
  // comes out of an upstream JSON body, which is exactly the shape #440's
  // guard exists for. downloadCheckedMedia classifies it, and every redirect
  // target, before requesting it (#1880): a result URL pointing at cloud
  // metadata or a link-local address, directly or through a redirect, would
  // otherwise be fetched and streamed straight back to the caller. Capped at
  // 100 MB like the NovAI video download.
  const downloaded = await downloadCheckedMedia(videoUrl, 'huggingface', 'video', 100 * 1024 * 1024, remaining, clientSignal);
  return {
    video: downloaded.body,
    contentType: downloaded.contentType ?? result.video?.content_type ?? 'video/mp4',
  };
}

async function callNovaiVideo(row: MediaModelRow, key: string | null, p: VideoParams, clientSignal?: AbortSignal): Promise<{ video: Buffer; contentType: string }> {
  if (!key) throw new MediaError('NovAI API key required', 401);
  if (row.model_id !== 'cogvideox-flash') throw new MediaError('NovAI supports only the tested free CogVideoX Flash route', 400);
  if ((p.duration !== undefined && p.duration !== 5) || p.image || p.audio || (p.aspectRatio && p.aspectRatio !== '16:9') || p.seed !== undefined) {
    throw new MediaError('NovAI CogVideoX Flash supports five-second landscape text-to-video through this adapter', 400);
  }
  const deadline = Date.now() + VIDEO_FETCH_TIMEOUT_MS;
  const remaining = () => {
    throwIfClientGone(clientSignal);
    if (Date.now() >= deadline) throw new MediaError('NovAI video generation timed out', 504);
    return Math.max(1, deadline - Date.now());
  };
  const headers = { 'Content-Type': 'application/json', ...bearerAuthHeader(key) };
  type Job = { id?: string; model?: string; status?: string; task_status?: string; error?: unknown; video_url?: string; video_result?: { url?: string }[] };
  const submitted = await mediaFetch(`${NOVAI_BASE_URL}/video/generations`, 'novai', 'video', {
    method: 'POST', redirect: 'error', headers,
    body: JSON.stringify({ model: row.model_id, prompt: p.prompt, duration: 5 }),
  }, remaining(), clientSignal);
  let job = await boundedMediaJson(submitted, MAX_MEDIA_JOB_JSON_BYTES) as Job | null;
  const id = job?.id;
  if (typeof id !== 'string' || !/^[\w-]{1,200}$/.test(id)) throw new MediaError('NovAI returned no valid video job id', 502);
  while (true) {
    if (!job || job.error || (job.model && job.model !== row.model_id) || (job.id && job.id !== id)) throw new MediaError('NovAI returned an invalid video job', 502);
    const status = String(job.task_status ?? job.status ?? '').toUpperCase();
    if (['SUCCESS', 'SUCCEEDED', 'COMPLETED'].includes(status)) break;
    if (!['PROCESSING', 'QUEUED', 'PENDING', 'RUNNING', 'IN_PROGRESS'].includes(status)) throw new MediaError('NovAI video job failed or returned an unknown status', 502);
    // Five requests/minute: do not hammer the polling endpoint. Cancellation
    // interrupts the wait and never resubmits an already-created generation.
    const delay = Math.min(12_000, remaining());
    await new Promise<void>((resolve, reject) => {
      const done = () => { clientSignal?.removeEventListener('abort', cancel); resolve(); };
      const timer = setTimeout(done, delay);
      const cancel = () => { clearTimeout(timer); clientSignal?.removeEventListener('abort', cancel); reject(new MediaError('client closed the request', 499)); };
      clientSignal?.addEventListener('abort', cancel, { once: true });
      if (clientSignal?.aborted) cancel();
    });
    const polled = await mediaFetch(`${NOVAI_BASE_URL}/video/generations/${encodeURIComponent(id)}?model=cogvideox-flash`, 'novai', 'video', {
      method: 'GET', redirect: 'error', headers: bearerAuthHeader(key),
    }, remaining(), clientSignal);
    job = await boundedMediaJson(polled, MAX_MEDIA_JOB_JSON_BYTES) as Job | null;
  }
  const rawUrl = job.video_result?.[0]?.url ?? job.video_url;
  let url: URL;
  try { url = new URL(rawUrl ?? ''); } catch { throw new MediaError('NovAI returned no video URL', 502); }
  // The tested CDN is UFile. Strict host allowlisting supplements DNS/address
  // checks; credentials never leave the fixed API origin, including redirects.
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash
      || !(url.hostname === 'aiapi-pro.com' || url.hostname.endsWith('.ufileos.com'))) {
    throw new MediaError('NovAI returned an unsafe video URL', 502);
  }
  if (!(await assessProviderUrl(url.href)).allowed) throw new MediaError('NovAI returned an unsafe video URL', 502);
  const output = await mediaFetch(url.href, 'novai', 'video', { method: 'GET', redirect: 'error' }, remaining(), clientSignal);
  const maxBytes = 100 * 1024 * 1024;
  if (!output.body || Number(output.headers.get('content-length')) > maxBytes) {
    await output.body?.cancel(); throw new MediaError('NovAI video output is missing or too large', 502);
  }
  const reader = output.body.getReader(), chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      remaining();
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) { await reader.cancel(); throw new MediaError('NovAI video output is too large', 502); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  const video = Buffer.concat(chunks);
  if (video.length < 24 || video.toString('ascii', 4, 8) !== 'ftyp') throw new MediaError('NovAI returned no recognized MP4 video', 502);
  return { video, contentType: 'video/mp4' };
}

async function callVideoProvider(
  row: MediaModelRow,
  credential: ProviderCredential,
  p: VideoParams,
  clientSignal?: AbortSignal,
): Promise<{ video: Buffer; contentType: string }> {
  const key = credential.key;
  switch (row.platform) {
    case 'varosity':
      return nativeMediaResult(varosityVideo(row.model_id, key, p, clientSignal));
    case 'clod':
      return clodVideo(row.model_id, key, p, clientSignal);
    case 'apify':
      return nativeMediaResult(apifyVideo(row.model_id, key, p, clientSignal));
    case 'hfspaces':
      return spacesVideo(row.model_id, key, p, clientSignal);
    case 'novai':
      return callNovaiVideo(row, key, p, clientSignal);
    case 'pollinations': {
      if (!key) throw new MediaError('pollinations key required', 401);
      // Every Pollinations video model advertises its own allowed durations
      // (nova-reel 6-120 in steps of 6, veo 4/6/8, minimax-h3 exactly 5,
      // wan 5/10/15, seedance-2.5 exactly 4...). There is no length that is
      // valid everywhere, so an omitted `duration` is left off the query and
      // the provider applies the model's own default instead of a guess that
      // would 400 on most of the roster.
      const duration = p.duration;
      if (duration !== undefined && row.model_id === 'nova-reel'
          && (duration < 6 || duration > 120 || duration % 6 !== 0)) {
        throw new MediaError('nova-reel duration must be a multiple of 6 between 6 and 120 seconds', 400);
      }
      const params = new URLSearchParams({ model: row.model_id });
      if (duration !== undefined) params.set('duration', String(duration));
      if (p.aspectRatio) params.set('aspectRatio', p.aspectRatio);
      if (p.image) params.set('image', p.image);
      if (p.seed !== undefined) params.set('seed', String(p.seed));
      if (p.audio !== undefined) params.set('audio', String(p.audio));
      const r = await mediaFetch(
        `https://gen.pollinations.ai/video/${encodeURIComponent(p.prompt)}?${params}`,
        'pollinations',
        'video',
        { method: 'GET', headers: { Authorization: `Bearer ${key}` } },
        VIDEO_FETCH_TIMEOUT_MS,
        clientSignal,
      );
      return {
        video: await boundedMediaBody(r, MAX_POLLINATIONS_VIDEO_BYTES),
        contentType: r.headers.get('content-type') ?? 'video/mp4',
      };
    }
    case 'huggingface':
      return callHuggingFaceVideo(row, key, p, clientSignal);
    default:
      throw new MediaError(`no video adapter for platform '${row.platform}'`, 500);
  }
}

const REPLICAVOX_SIGNATURE = 'replicavox-signature-v1';

// Personal BYOK only. Never route the key or speech through a configured proxy.
async function replicavoxSpeech(model: string, key: string | null, p: SpeechParams) {
  if (model !== REPLICAVOX_SIGNATURE) throw new MediaError('Unsupported Replicavox model', 400);
  if (!key || !/^sk_[A-Za-z0-9_-]{16,160}$/.test(key)) throw new MediaError('Personal Replicavox key required', 401);
  const format = p.format ?? 'mp3';
  if (!['mp3', 'wav'].includes(format)) throw new MediaError('Use mp3 or wav for Replicavox', 400);
  if (!p.input.trim() || p.input.length > 5000) throw new MediaError('Replicavox requires 1–5000 characters', 400);
  if (p.voice && !['archer', 'alloy'].includes(p.voice.toLowerCase())) throw new MediaError('Use the Archer stock voice', 400);
  const signal = AbortSignal.timeout(60000);
  const request = async (path: 'usage' | 'audio/speech', body?: string) => {
    const response = await fetch('https://api.replicavox.com/v1/' + path, {
      method: body ? 'POST' : 'GET', body, signal, redirect: 'error',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new MediaError('Replicavox request failed', response.status);
    }
    return response;
  };
  try {
    const usage = await boundedMediaJson(await request('usage'), 65536) as { plan_slug?: string; char_remaining?: number };
    if (usage?.plan_slug !== 'free' || !Number.isSafeInteger(usage.char_remaining)) {
      throw new MediaError('Could not confirm a free Replicavox allowance', 403);
    }
    if (usage.char_remaining! < p.input.length) throw new MediaError('Insufficient free Replicavox characters', 429);
    const response = await request('audio/speech', JSON.stringify({
      model, voice: 'Archer', input: p.input, response_format: format,
    }));
    const contentType = format === 'mp3' ? 'audio/mpeg' : 'audio/wav';
    const audio = await boundedMediaBody(response, 48 * 1024 * 1024);
    if (response.headers.get('content-type')?.split(';')[0] !== contentType ||
        !(format === 'mp3' ? isMp3(audio) : validWave(audio, 48000))) {
      throw new MediaError('Invalid Replicavox audio', 502);
    }
    return { audio, contentType };
  } catch (error) {
    if (error instanceof MediaError) throw error;
    throw new MediaError('Replicavox request failed', signal.aborted ? 504 : 502);
  }
}

async function sixtyDbMediaKey(key: string | null) {
  try { await checkSixtyDbPlan(key); }
  catch (e) {
    if (e instanceof SixtyDbError) throw new MediaError(e.message, e.status);
    throw e;
  }
  return { Authorization: 'Bearer ' + key };
}

// 60db selects the engine through a voice in its current tier, not a model
// field. The documentation's sample voice need not be accessible to a user.
async function sixtyDbSpeech(model: string, key: string | null, p: SpeechParams) {
  const tier = model === '60db Fast' ? 'fast' : model === '60db Quality' ? 'quality' : null;
  if (!tier || (p.format && p.format !== 'wav')) throw new MediaError('Choose a supported 60db speech tier and WAV format', 400);
  const headers = await sixtyDbMediaKey(key);
  const list = await mediaFetch(SIXTY_DB_URL + '/voices?model=' + tier, '60db', 'audio', { headers, redirect: 'error' });
  type Voice = { voice_id: string; model: string; labels?: { language?: string }; is_custom?: boolean; is_cloned?: boolean };
  const roster = await boundedMediaJson(list, 4 * 1024 * 1024) as { data?: Voice[] };
  const stock = Array.isArray(roster?.data) ? roster.data.filter(v =>
    v?.model === model && typeof v.voice_id === 'string' && v.voice_id && !v.is_custom && !v.is_cloned) : [];
  const automatic = !p.voice || ['alloy','ash','ballad','coral','echo','fable','nova','onyx','sage','shimmer','verse','marin','cedar'].includes(p.voice.toLowerCase());
  const voice = automatic ? stock.find(v => v.labels?.language === 'en') : stock.find(v => v.voice_id === p.voice);
  if (!voice) throw new MediaError('No matching 60db stock voice in this tier', automatic ? 503 : 400);
  const res = await mediaFetch(SIXTY_DB_URL + '/tts-synthesize', '60db', 'audio', {
    method: 'POST', redirect: 'error', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: p.input, voice_id: voice.voice_id, stream: false,
      audio_config: { audio_encoding: 'LINEAR16', sample_rate_hertz: 24000 } }),
  });
  const result = await boundedMediaJson(res, 64 * 1024 * 1024) as { success?: boolean; audio_base64?: string };
  const audio = result?.success && typeof result.audio_base64 === 'string' ? Buffer.from(result.audio_base64, 'base64') : null;
  if (!audio || audio.length <= 44 || audio.toString('ascii', 0, 4) !== 'RIFF' ||
      audio.toString('ascii', 8, 12) !== 'WAVE' || audio.readUInt32LE(4) + 8 !== audio.length) {
    throw new MediaError('60db returned invalid WAV audio', 502);
  }
  return { audio, contentType: 'audio/wav' };
}

async function sixtyDbTranscription(model: string, key: string | null, p: TranscriptionParams) {
  if (model !== 'Garuda' || !['json', 'text', 'verbose_json'].includes(p.responseFormat) || (p.temperature ?? 0) !== 0) {
    throw new MediaError('Unsupported 60db transcription model or options', 400);
  }
  const form = new FormData();
  form.append('file', transcriptionBlob(p), p.filename);
  form.append('language', p.language || 'auto');
  if (p.prompt) form.append('context', p.prompt);
  const res = await mediaFetch(SIXTY_DB_URL + '/stt', '60db', 'transcription', {
    method: 'POST', redirect: 'error', headers: await sixtyDbMediaKey(key), body: form,
  });
  const result = await boundedMediaJson(res, 8 * 1024 * 1024) as {
    success?: boolean; text?: string; language?: string; duration_sec?: number;
  };
  if (result?.success === false || typeof result?.text !== 'string') throw new MediaError('Invalid 60db transcript', 502);
  return { text: result.text, language: typeof result.language === 'string' ? result.language : p.language,
    duration: typeof result.duration_sec === 'number' ? result.duration_sec : undefined };
}

/** Label speech by its bytes: some gateways answer WAV when asked for MP3, or a
 *  JSON error with a 200. */
function mp3OrWav(audio: Buffer, name: string): { audio: Buffer; contentType: string } {
  const wav = audio.length > 44 && audio.toString('ascii', 0, 4) === 'RIFF'
    && audio.toString('ascii', 8, 12) === 'WAVE';
  const mp3 = audio.length > 10 && (audio.toString('ascii', 0, 3) === 'ID3'
    || (audio[0] === 0xff && (audio[1] & 0xe0) === 0xe0 && (audio[1] & 0x06) !== 0));
  if (!wav && !mp3) throw new MediaError(`${name} returned no recognized speech audio`, 502);
  return { audio, contentType: wav ? 'audio/wav' : 'audio/mpeg' };
}

async function callSpeechProvider(
  row: MediaModelRow,
  credential: ProviderCredential,
  p: SpeechParams,
): Promise<{ audio: Buffer; contentType: string }> {
  const key = credential.key;
  switch (row.platform) {
    case 'groq': {
      const arabic = row.model_id === 'canopylabs/orpheus-arabic-saudi';
      if (!arabic && row.model_id !== 'canopylabs/orpheus-v1-english') throw new MediaError('Unknown Groq speech model', 400);
      if (!key) throw new MediaError('Groq API key required', 401);
      if (!p.input.trim() || [...p.input].length > 200) throw new MediaError('Groq Orpheus requires 1–200 characters per request', 400);
      if (p.format && p.format !== 'wav') throw new MediaError('Groq Orpheus supports wav output through this adapter', 400);
      const standardVoices = new Set(['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse', 'marin', 'cedar']);
      const supplied = p.voice?.trim().toLowerCase();
      const voice = !supplied || standardVoices.has(supplied) ? (arabic ? 'fahad' : 'troy') : supplied;
      const voices = arabic ? ['abdullah', 'fahad', 'sultan', 'lulwa', 'noura', 'aisha'] : ['autumn', 'diana', 'hannah', 'austin', 'daniel', 'troy'];
      if (!voices.includes(voice)) throw new MediaError('Unsupported voice for this Groq Orpheus model', 400);
      const r = await mediaFetch('https://api.groq.com/openai/v1/audio/speech', 'groq', 'audio', {
        method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', ...bearerAuthHeader(key) },
        body: JSON.stringify({ model: row.model_id, input: p.input, voice, response_format: 'wav' }),
      });
      const audio = await boundedMediaBody(r, MAX_SPEECH_BYTES);
      // Validate the bytes, not a provider MIME header: HTTP 200 JSON errors
      // or truncated RIFF responses must fail over rather than become audio.
      let pcm = false, data = false;
      const streamed = audio.length >= 12 && audio.readUInt32LE(4) === 0xffffffff;
      const wav = audio.length > 44 && audio.toString('ascii', 0, 4) === 'RIFF'
        && audio.toString('ascii', 8, 12) === 'WAVE' && (streamed || audio.readUInt32LE(4) + 8 === audio.length);
      let offset = 12;
      if (wav) while (offset + 8 <= audio.length) {
        const chunk = audio.toString('ascii', offset, offset + 4), declared = audio.readUInt32LE(offset + 4);
        // Groq streams WAV with unseekable 0xffffffff RIFF/data sizes. Once
        // fully buffered, normalize those sizes without changing any samples.
        const unboundedData = streamed && chunk === 'data' && declared === 0xffffffff;
        const size = unboundedData ? audio.length - offset - 8 : declared;
        if (offset + 8 + size > audio.length) break;
        if (chunk === 'fmt ' && size >= 16) pcm = audio.readUInt16LE(offset + 8) === 1
          && audio.readUInt16LE(offset + 10) > 0 && audio.readUInt32LE(offset + 12) > 0
          && audio.readUInt16LE(offset + 22) === 16;
        if (chunk === 'data') {
          data = size > 0 && size % 2 === 0;
          if (unboundedData) audio.writeUInt32LE(size, offset + 4);
        }
        offset += 8 + size + size % 2;
      }
      if (!wav || !pcm || !data || offset !== audio.length) throw new MediaError('Groq returned no valid PCM16 WAV audio', 502);
      if (streamed) audio.writeUInt32LE(audio.length - 8, 4);
      return { audio, contentType: 'audio/wav' };
    }
    case 'gradium': return nativeMediaResult(gradiumSpeech(row.model_id, key, p));
    case '60db': return sixtyDbSpeech(row.model_id, key, p);
    case 'rime':
      return nativeMediaResult(rimeSpeech(row.model_id, key, p));
    case 'typecast':
    case 'cartesia':
      return nativeMediaResult(voiceGatewaySpeech(row.platform, row.model_id, key, p));
    case 'replicavox':
      return replicavoxSpeech(row.model_id, key, p);
    case 'freetts':
      return nativeMediaResult(freeTtsSpeech(row.model_id, key, p));
    case 'varosity':
      return nativeMediaResult(varositySpeech(row.model_id, key, p));
    case 'freeai': {
      if (!key) throw new MediaError('Free.ai API key required', 401);
      if (!['kokoro', 'melotts', 'chatterbox', 'qwen3-tts', 'vibevoice'].includes(row.model_id)) throw new MediaError('Free.ai speech model is not a tested free route', 400);
      if (p.format && p.format !== 'wav') throw new MediaError('Free.ai speech supports wav output through this adapter', 400);
      const standardVoices = new Set(['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse', 'marin', 'cedar']);
      const defaultVoice = row.model_id === 'kokoro' ? 'af_heart' : 'default';
      const voice = !p.voice || standardVoices.has(p.voice.toLowerCase()) ? defaultVoice : p.voice;
      const r = await mediaFetch(`${FREEAI_BASE_URL}/v1/tts/`, 'freeai', 'audio', {
        method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', ...bearerAuthHeader(key) },
        body: JSON.stringify({ model: row.model_id, text: p.input, voice }),
      });
      const body: unknown = await boundedMediaJson(r, MAX_MEDIA_JOB_JSON_BYTES);
      if (body && typeof body === 'object' && 'queued' in body && body.queued === true) {
        // The website uses session-based polling for queued jobs; its
        // API status endpoint did not expose our tested job. Never follow an
        // arbitrary poll_url or submit the same generation again automatically.
        throw new MediaError('Free.ai queued this speech job; audio is not yet available. Check the Free.ai account history before retrying.', 502, 'upstream_queued');
      }
      const url = freeAiAudioUrl(body);
      if (!url) throw new MediaError('Free.ai returned a missing or unsafe audio URL', 502);
      // Output is public on the same fixed host. Never forward the credential,
      // follow redirects or download arbitrary URLs supplied by an upstream.
      const output = await mediaFetch(url, 'freeai', 'audio', { method: 'GET', redirect: 'error' });
      const maxBytes = 20 * 1024 * 1024;
      if (Number(output.headers.get('content-length')) > maxBytes || !output.body) {
        await output.body?.cancel();
        throw new MediaError('Free.ai speech output is missing or too large', 502);
      }
      const reader = output.body.getReader(), chunks: Buffer[] = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > maxBytes) {
            await reader.cancel();
            throw new MediaError('Free.ai speech output is too large', 502);
          }
          chunks.push(Buffer.from(value));
        }
      } finally { reader.releaseLock(); }
      const audio = Buffer.concat(chunks);
      if (audio.length <= 44 || audio.toString('ascii', 0, 4) !== 'RIFF' || audio.toString('ascii', 8, 12) !== 'WAVE') {
        throw new MediaError('Free.ai returned no recognized WAV audio', 502);
      }
      return { audio, contentType: 'audio/wav' };
    }
    case 'ovh': {
      const config: Record<string, [string, string]> = {
        'nvr-tts-en-us': ['en-US', 'English-US.Male-1'],
        'nvr-tts-de-de': ['de-DE', 'German-DE-Male-1'],
        'nvr-tts-es-es': ['es-ES', 'Spanish-ES-Female-1'],
        'nvr-tts-it-it': ['it-IT', 'Italian-IT-Female-1'],
      };
      const selected = config[row.model_id];
      if (!selected) throw new MediaError('Unknown OVH speech endpoint', 400);
      if (p.format && p.format !== 'wav') throw new MediaError('OVH speech supports wav output through this adapter', 400);
      const r = await mediaFetch(`https://${row.model_id}.endpoints.kepler.ai.cloud.ovh.net/api/v1/tts/text_to_audio`, 'ovh', 'audio', {
        method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: p.input, language_code: selected[0], voice_name: selected[1], encoding: 1, sample_rate_hz: 16000 }),
      });
      const audio = await boundedMediaBody(r, MAX_SPEECH_BYTES);
      if (audio.length <= 44 || audio.toString('ascii', 0, 4) !== 'RIFF' || audio.toString('ascii', 8, 12) !== 'WAVE') throw new MediaError('OVH returned no recognized WAV audio', 502);
      return { audio, contentType: 'audio/wav' };
    }
    case 'mistral': {
      if (row.model_id !== 'voxtral-mini-tts-3-0') throw new MediaError('Unknown Mistral speech model', 400);
      if (p.format && p.format !== 'mp3') throw new MediaError('Mistral speech supports mp3 output through this adapter', 400);
      const voice = !p.voice || ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'].includes(p.voice) ? 'gb_jane_neutral' : p.voice;
      const r = await mediaFetch('https://api.mistral.ai/v1/audio/speech', 'mistral', 'audio', {
        method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', ...bearerAuthHeader(key) },
        body: JSON.stringify({ model: row.model_id, input: p.input, voice_id: voice, response_format: 'mp3' }),
      });
      const j = await boundedMediaJson(r, MAX_SPEECH_JSON_BYTES) as { audio_data?: unknown } | null;
      const audio = typeof j?.audio_data === 'string' ? Buffer.from(j.audio_data, 'base64') : Buffer.alloc(0);
      if (audio.length < 10 || !(audio.toString('ascii', 0, 3) === 'ID3' || (audio[0] === 255 && (audio[1] & 224) === 224))) throw new MediaError('Mistral returned no recognized MP3 audio', 502);
      return { audio, contentType: 'audio/mpeg' };
    }
    case 'speechify': {
      const fmt = p.format ?? 'mp3';
      // Speechify exposes ogg, not OpenAI's opus name. Do not silently return
      // a different codec for unsupported formats such as pcm or flac.
      if (!['mp3', 'wav', 'ogg', 'aac'].includes(fmt)) {
        throw new MediaError('Speechify supports mp3, wav, ogg and aac audio formats', 400);
      }
      const standardVoices = new Set(['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse', 'marin', 'cedar']);
      const voice = !p.voice || standardVoices.has(p.voice.toLowerCase()) ? 'alec' : p.voice;
      const r = await mediaFetch(`${SPEECHIFY_BASE_URL}/audio/speech`, 'speechify', 'audio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'Speechify-Version': SPEECHIFY_VERSION },
        body: JSON.stringify({ model: row.model_id, input: p.input, voice_id: voice, audio_format: fmt }),
      });
      const j = await boundedMediaJson(r, MAX_SPEECH_JSON_BYTES) as { audio_data?: unknown; audio_format?: unknown };
      const b64 = j.audio_data;
      if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(b64)) {
        throw new MediaError('Speechify returned missing or invalid base64 audio', 502);
      }
      if (j.audio_format !== fmt) throw new MediaError('Speechify returned a different audio format', 502);
      return { audio: Buffer.from(b64, 'base64'), contentType: fmt === 'ogg' ? 'audio/ogg' : contentTypeFor(fmt) };
    }
    case 'electronhub': {
      // Only the container formats exercised by this adapter are supported.
      // Gemini TTS may return WAV even for response_format=mp3. Detect the
      // actual bytes instead of labelling WAV as MP3 or accepting a JSON error.
      const format = p.format ?? 'mp3';
      if (!['mp3', 'wav'].includes(format)) {
        throw new MediaError('ElectronHub speech supports mp3 and wav output through this adapter', 400);
      }
      const defaultVoice = row.model_id === 'humain-tts' ? 'sara'
        : ['fishaudio-s3-pro', 'fishaudio-drama-3', 'fish-audio-s2-pro', 'fish-audio-s2.1-pro'].includes(row.model_id) ? 'adrian'
        : ['minimax-speech-02-turbo', 'minimax-speech-2.6-turbo', 'minimax-speech-2.8-turbo'].includes(row.model_id) ? 'ambitious-woman'
        : row.model_id === 'telnyx-bayan-tts' ? 'amanda'
        : row.model_id === 'telnyx-sukhan-tts' ? 'male-narrator'
        : row.model_id === 'telnyx-ultra-tts' ? 'adrian-explorer'
        : ['resemble-pro', 'resemble-turbo'].includes(row.model_id) ? 'aaron-en-us'
        : row.model_id === 'resemble-urdu' ? 'ayesha'
        : row.model_id === 'soniox-tts-rt-v2' ? 'aarav'
        : row.model_id === 'inworld-tts2' ? 'ashley'
        : row.model_id === 'google-gemini-2.5-flash-lite-preview-tts' ? 'kore'
        : ['inworld-mini', 'inworld-max'].includes(row.model_id) ? 'Ashley'
        : row.model_id === 'xai-tts' ? 'eve'
        : ['google-gemini-3.1-flash-tts-preview', 'google-gemini-2.5-flash-tts', 'google-gemini-2.5-pro-tts'].includes(row.model_id) ? 'Kore'
        : row.model_id === 'aws-polly' ? 'Joanna'
        : row.model_id === 'azure-neural' ? 'en-US-JennyNeural'
        : row.model_id.startsWith('gemini-') ? 'Kore' : 'alloy';
      const voice = !p.voice || p.voice === 'alloy' ? defaultVoice : p.voice;
      const r = await mediaFetch(`${ELECTRONHUB_BASE_URL}/audio/speech`, 'electronhub', 'audio', {
        method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', ...bearerAuthHeader(key) },
        body: JSON.stringify({ model: row.model_id, input: p.input, voice, response_format: format }),
      });
      return mp3OrWav(await boundedMediaBody(r, MAX_SPEECH_BYTES), 'ElectronHub');
    }
    case 'nagaai': {
      if (!row.model_id.endsWith(':free')) throw new MediaError('NagaAI requires an explicit :free model', 400);
      const format = p.format ?? 'mp3';
      if (!['mp3', 'wav'].includes(format)) throw new MediaError('NagaAI speech supports mp3 and wav output through this adapter', 400);
      // Each maker has its own voice names; OpenAI's standard ones mean "any voice".
      const defaultVoice = row.model_id.startsWith('google/') ? 'Arlo' : row.model_id.startsWith('heygen/') ? 'gareth' : 'default';
      const voice = !p.voice || ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'].includes(p.voice) ? defaultVoice : p.voice;
      const r = await mediaFetch(`${NAGAAI_BASE_URL}/audio/speech`, 'nagaai', 'audio', {
        method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', ...bearerAuthHeader(key) },
        body: JSON.stringify({ model: row.model_id, input: p.input, voice, response_format: format }),
      });
      return mp3OrWav(await boundedMediaBody(r, MAX_SPEECH_BYTES), 'NagaAI');
    }
    case 'custom': {
      if (!credential.baseUrl) throw new MediaError('custom audio provider is missing base_url', 500);
      const fmt = p.format ?? 'mp3';
      const body: Record<string, unknown> = { model: row.model_id, input: p.input };
      if (p.voice) body.voice = p.voice;
      if (p.format) body.response_format = p.format;
      const r = await mediaFetch(`${credential.baseUrl}/audio/speech`, 'custom', 'audio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...bearerAuthHeader(key) },
        body: JSON.stringify(body),
      });
      return {
        audio: await boundedMediaBody(r, MAX_SPEECH_BYTES),
        contentType: r.headers.get('content-type') ?? contentTypeFor(fmt),
      };
    }
    case 'cloudflare': {
      const { accountId, token } = parseCfKey(key);
      const aura = /^@cf\/deepgram\/aura(?:-1|-2-en|-2-es)$/.test(row.model_id);
      if (p.format && p.format !== (aura ? 'mp3' : 'wav')) throw new MediaError(`Cloudflare ${aura ? 'Aura supports mp3' : 'MeloTTS supports wav'} output through this adapter`, 400);
      // MeloTTS bills per audio minute: ~150 spoken words (~900 chars) a minute.
      const speechUsage = { characters: p.input.length, audioMinutes: Math.max(1 / 60, p.input.length / 900) };
      const r = await meterCloudflare(`${accountId}:${token}`, row.model_id, speechUsage, () => mediaFetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${row.model_id}`, 'cloudflare', 'audio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        // MeloTTS has a language selector, not a voice selector. In particular,
        // OpenAI's default `alloy` must never be sent as `lang`.
        body: JSON.stringify(aura ? { text: p.input } : { prompt: p.input, lang: 'en' }),
      }), () => speechUsage, capAsMediaError);
      if (aura) {
        const audio = await boundedMediaBody(r, MAX_SPEECH_BYTES);
        if (audio.length < 10 || !(audio.toString('ascii', 0, 3) === 'ID3' || (audio[0] === 255 && (audio[1] & 224) === 224))) throw new MediaError('Cloudflare returned no recognized MP3 audio', 502);
        return { audio, contentType: 'audio/mpeg' };
      }
      const j = (await boundedMediaJson(r, MAX_SPEECH_JSON_BYTES)) as { result?: { audio?: string } };
      const b64 = j.result?.audio;
      if (!b64) throw new MediaError('cloudflare returned no audio', 502);
      return { audio: Buffer.from(b64, 'base64'), contentType: 'audio/wav' };
    }
    case 'siliconflow': {
      const fmt = p.format ?? 'mp3';
      const r = await mediaFetch('https://api.siliconflow.com/v1/audio/speech', 'siliconflow', 'audio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: row.model_id,
          input: p.input,
          voice: siliconFlowVoice(row.model_id, p.voice),
          response_format: fmt,
        }),
      });
      return { audio: await boundedMediaBody(r, MAX_SPEECH_BYTES), contentType: contentTypeFor(fmt) };
    }
    case 'pollinations': {
      // OpenAI-shaped chat-completions with the audio modality returns b64 audio.
      // The anonymous tier needs no key; only send one when it's a real sk_ token.
      const realKey = key && key.startsWith('sk_') ? key : null;
      const r = await mediaFetch('https://gen.pollinations.ai/v1/chat/completions', 'pollinations', 'audio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(realKey ? { Authorization: `Bearer ${realKey}` } : {}) },
        body: JSON.stringify({
          model: row.model_id,
          modalities: ['text', 'audio'],
          audio: { voice: pollinationsVoice(p.voice), format: p.format ?? 'mp3' },
          messages: [{ role: 'user', content: p.input }],
        }),
      });
      const j = (await boundedMediaJson(r, MAX_SPEECH_JSON_BYTES)) as { choices?: { message?: { audio?: { data?: string } } }[] };
      const b64 = j.choices?.[0]?.message?.audio?.data;
      if (!b64) throw new MediaError('pollinations returned no audio', 502);
      return { audio: Buffer.from(b64, 'base64'), contentType: contentTypeFor(p.format ?? 'mp3') };
    }
    case 'google': {
      // Defense in depth: runSpeech already filters these out of the chain,
      // but the adapter must never send a Live-only model to generateContent
      // even if a future caller reaches it directly (#2674).
      if (isGoogleLiveOnlySpeechModel(row)) throw googleLiveSpeechError(row.model_id);
      // Older Gemini TTS returns PCM; newer models return an entire WAV file.
      // Preserve WAV bytes instead of wrapping the container a second time.
      const r = await mediaFetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${row.model_id}:generateContent`,
        'google',
        'audio',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key ?? '' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: p.input }] }],
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: geminiVoice(p.voice) } } },
            },
          }),
        },
      );
      const j = (await boundedMediaJson(r, MAX_SPEECH_JSON_BYTES)) as {
        candidates?: { content?: { parts?: { inlineData?: { data?: string; mimeType?: string } }[] } }[];
      };
      const part = j.candidates?.[0]?.content?.parts?.find(pt => pt.inlineData?.data);
      const b64 = part?.inlineData?.data;
      if (!b64) throw new MediaError('gemini returned no audio', 502);
      const audio = Buffer.from(b64, 'base64');
      const isWav = audio.length >= 44 && audio.subarray(0, 4).toString() === 'RIFF' && audio.subarray(8, 12).toString() === 'WAVE';
      if (isWav) return { audio, contentType: 'audio/wav' };
      if (/^audio\/(?:x-)?wav(?:;|$)/i.test(part?.inlineData?.mimeType ?? '')) {
        throw new MediaError('gemini returned malformed WAV audio', 502);
      }
      const rate = parseRate(part?.inlineData?.mimeType) ?? 24000;
      return { audio: wrapPcmAsWav(audio, rate), contentType: 'audio/wav' };
    }
    default:
      throw new MediaError(`no speech adapter for platform '${row.platform}'`, 500);
  }
}

/** Google Live models (e.g. gemini-3.8-live, #2674) only serve real-time
 *  bidirectional streaming over WebSocket; they have no generateContent
 *  speech path, so cataloguing one as an audio row makes every ordinary
 *  /v1/audio/speech attempt fail upstream with HTTP 400. Match on name
 *  segments rather than exact IDs so a future Live row reintroduced by a
 *  catalog publish is excluded too, while the google-only scope, segment
 *  boundaries ('alive' does not match) and the 'tts' exclusion keep
 *  legitimate Gemini TTS models (gemini-*-tts) and other platforms
 *  unaffected. Transcription has its own Live routing and is not touched. */
function isGoogleLiveOnlySpeechModel(row: Pick<MediaModelRow, 'platform' | 'model_id'>): boolean {
  if (row.platform !== 'google') return false;
  const segments = row.model_id.toLowerCase().split(/[^a-z0-9]+/);
  return segments.includes('live') && !segments.includes('tts');
}

function googleLiveSpeechError(modelId: string): MediaError {
  return new MediaError(
    `Model '${modelId}' is a Google Live model: it only supports real-time bidirectional streaming via WebSocket and is not available via /v1/audio/speech. Use a Gemini TTS model or 'auto'.`,
    400,
  );
}

/** Map the request's `model` to a candidate chain within one modality:
 *  'auto'/empty → every enabled provider for the modality (failover order),
 *  a provider model id → just that row. */
function resolveMediaChain(model: string | undefined, modality: MediaModality): MediaModelRow[] {
  const rows = listMediaModels(modality);
  if (rows.length === 0) {
    throw new MediaError(`No enabled ${modality} providers configured.`, 503);
  }
  if (!model || model === 'auto') return rows;
  const matches = rows.filter(r => r.model_id === model);
  if (matches.length === 0) {
    throw new MediaError(`Unknown ${modality} model '${model}'. Use 'auto' or a provider model id.`, 400);
  }
  return matches;
}

function logMedia(row: Pick<MediaModelRow, 'id' | 'platform' | 'model_id' | 'modality'>, keyId: number | null, status: 'success' | 'error', latencyMs: number, error: string | null): void {
  try {
    const client = getClientContext();
    getDb()
      .prepare(`INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, latency_ms, error, request_type, client_ip, client_user_agent, client_agent, media_model_db_id)
                VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.platform, row.model_id, keyId, status, latencyMs, error, row.modality, client.ip, client.userAgent, client.agent, row.id);
    // A served media request is evidence the key works, the same as a served
    // chat request (#1493) or a served search (#1612): stamp last_healthy_at
    // and lift an 'unknown'/'error' key out of the pool's cold corner.
    if (status === 'success' && keyId != null) markKeyHealthyFromRequest(keyId);
    // Soft budget alert (#1158 follow-on), same hook as the chat path.
    if (status === 'success' && keyId != null) noteBudgetAlerts(keyId);
  } catch (e) {
    console.error('Failed to log media request:', e);
  }
}

function chainError(modality: MediaModality, lastError: MediaError | null, hints: RetryHintTracker): MediaError {
  // Only statuses the CALLER can act on are passed through. 400 (bad prompt,
  // duration the model does not accept) and 413 (upload too large) describe
  // the caller's own request, and 429 is the long-standing rate-limit signal.
  // An upstream 401 is deliberately NOT among them: it means the operator's
  // provider key was rejected, and forwarding it would tell an OpenAI client
  // its own gateway key is bad — which sends SDKs into a credential error
  // instead of the retryable upstream failure this actually is.
  const status = lastError && [400, 413, 429].includes(lastError.status)
    ? lastError.status
    : 502;
  return new MediaError(
    `All ${modality} providers failed${lastError ? ` (last: ${lastError.message.slice(0, 160)})` : ' (no usable keys)'}.`,
    status,
    lastError?.code,
    // A 429 from one provider is failed over, so its Retry-After is only the
    // client's business when EVERY provider was rate limited with a stated
    // delay — then the soonest one (same rule as the chat exhaustion path).
    status === 429 ? hints.retryAfterMs() : undefined,
  );
}

const MAX_IMAGE_DOWNLOAD_BYTES = 16 * 1024 * 1024;

/** MIME type of encoded image bytes from their magic number, or null. */
export function sniffImageMime(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp' && /^avi[fs]$/.test(bytes.toString('ascii', 8, 12))) return 'image/avif';
  return null;
}

/** Base64 image as a `data:` URL; the MIME type comes from the bytes. */
function imageDataUrl(b64: string): string {
  // The first 24 base64 characters decode to 18 bytes: enough for every magic number above.
  const mime = sniffImageMime(Buffer.from(b64.slice(0, 24), 'base64')) ?? 'application/octet-stream';
  return `data:${mime};base64,${b64}`;
}

/** Bytes of a provider image URL as base64. A `data:` URL is decoded in place;
 *  an http(s) URL goes through downloadCheckedMedia (URL guard on every hop,
 *  outbound proxy, size cap, timeout, no credentials). */
async function imageUrlToBase64(rawUrl: string, platform: string, clientSignal?: AbortSignal): Promise<string> {
  const inline = /^data:[^,]*;base64,(.*)$/s.exec(rawUrl);
  let bytes: Buffer;
  if (inline) {
    bytes = Buffer.from(inline[1], 'base64');
    if (bytes.length > MAX_IMAGE_DOWNLOAD_BYTES) throw new MediaError(`${platform} image output is too large`, 502);
  } else {
    const deadline = Date.now() + FETCH_TIMEOUT_MS;
    const remaining = () => {
      const left = deadline - Date.now();
      if (left <= 0) throw new MediaError(`${platform} image download timed out`, 504);
      return left;
    };
    try {
      bytes = (await downloadCheckedMedia(rawUrl, platform, 'image', MAX_IMAGE_DOWNLOAD_BYTES, remaining, clientSignal)).body;
    } catch (err: any) {
      // A failed result download says nothing about the key: report it as an
      // upstream failure so it does not cool the key down or retry on another.
      if (err instanceof MediaError && err.status === 504) throw err;
      throw new MediaError(err instanceof MediaError ? err.message : `${platform} image download failed`, 502);
    }
  }
  if (!sniffImageMime(bytes)) throw new MediaError(`${platform} image URL did not return a recognized image`, 502);
  return bytes.toString('base64');
}

/**
 * Give every image the field the client asked for, without removing what the
 * adapter returned (clients written against earlier releases read those):
 * - `b64_json`: an image that came back only as a URL is downloaded.
 * - `url`: an image that came back only as base64 also gets a `data:` URL.
 * - absent: the adapter's output unchanged. The HTTP route passes `url` when
 *   the client sent no response_format, since that is OpenAI's default.
 */
async function applyImageResponseFormat(
  images: Array<{ b64_json?: string; url?: string }>,
  format: ImageResponseFormat | undefined,
  platform: string,
  clientSignal?: AbortSignal,
): Promise<Array<{ b64_json?: string; url?: string }>> {
  if (!format) return images;
  const shaped: Array<{ b64_json?: string; url?: string }> = [];
  for (const image of images) {
    if (format === 'b64_json') {
      shaped.push(!image.b64_json && image.url
        ? { ...image, b64_json: await imageUrlToBase64(image.url, platform, clientSignal) }
        : image);
    } else {
      shaped.push(image.b64_json && !image.url ? { ...image, url: imageDataUrl(image.b64_json) } : image);
    }
  }
  return shaped;
}

/** Generate image(s), failing over across providers serving the modality.
 *  `responseFormat` is the client's `response_format`; see applyImageResponseFormat. */
export async function runImageGeneration(
  model: string | undefined,
  params: ImageParams,
  clientSignal?: AbortSignal,
  responseFormat?: ImageResponseFormat,
  localOwner = false,
): Promise<ImageResult> {
  const personal = model === 'toshiv-v1';
  if (personal && !localOwner) throw new MediaError('Toshiv requires direct localhost access with your unified key', 403);
  const stackbilt = model?.startsWith('stackbilt/') === true;
  const all = resolveMediaChain(model, 'image').filter(row =>
    (row.platform === 'toshiv') === personal && (row.platform === 'stackbilt') === stackbilt);
  if (!all.length) throw new MediaError('No eligible image models. Toshiv requires explicit local selection.', 503);
  // Editing requests only reach adapters that accept source images; the rest
  // would 400 one by one anyway, so the chain is trimmed up front.
  let chain = all;
  if (params.mask && !params.image?.length) {
    throw new MediaError('`mask` requires a source `image`', 400);
  }
  if (params.image?.length) {
    chain = all.filter(params.mask ? canMaskImageRow : canEditImageRow);
    if (!chain.length) {
      throw model && model !== 'auto'
        ? new MediaError(`Image model '${model}' cannot ${params.mask ? 'edit images with a mask' : 'edit images'}`, 400)
        : new MediaError(`No image providers that can ${params.mask ? 'edit images with a mask' : 'edit a source image'} are configured.`, 503);
    }
    params.inputImages = await resolveImageInputs(params.image, clientSignal);
    if (params.mask) {
      params.inputMask = (await resolveImageInputs([params.mask], clientSignal, 'mask input'))[0];
    }
  }
  let lastError: MediaError | null = null;
  // Only a chain rate limited end to end earns a Retry-After (the soonest).
  const hints = new RetryHintTracker();
  for (const row of chain) {
    throwIfClientGone(clientSignal);
    const tried = new Set<number>();
    let hordeAnonymousRetry = false;
    do {
      // Use a configured AI Horde key for its normal queue priority. Always
      // query by platform (never by a foreign bound key); keep the existing
      // anonymous path when no eligible key is available.
      const horde = row.platform === 'aihorde' && !hordeAnonymousRetry
        ? reserveProviderCredential({ ...row, key_id: null }, 0, id => isOnCooldown('aihorde', row.model_id, id))
        : null;
      const { credential, budgetBlocked, cooldownBlocked, cooldownRetryAfterMs } = horde?.credential ? horde : KEYLESS_CAPABLE.has(row.platform)
        ? { credential: { id: null, key: null, baseUrl: null, release: () => {} }, budgetBlocked: false, cooldownBlocked: false, cooldownRetryAfterMs: undefined }
        // An Apify 429 is an Actor's monthly allowance: honor the cooldown, as the video chain does.
        : reserveProviderCredential(row, 0, keyId => tried.has(keyId) || ((row.platform === 'apify' || row.platform === 'clod') && isOnCooldown(row.platform, row.model_id, keyId)));
      if (!credential) {
        if (budgetBlocked) {
          lastError = new MediaError('Monthly key budget exhausted', 429, 'quota_exceeded');
          hints.record(429, secondsUntilNextMonth() * 1000);
        }
        if (cooldownBlocked) {
          lastError ??= new MediaError('Provider keys are cooling down', 429);
          hints.record(429, cooldownRetryAfterMs);
        }
        break;
      }
      if (credential.id != null) tried.add(credential.id);
      const started = Date.now();
      try {
        const raw = await callImageProvider(row, credential, params, model === row.model_id, clientSignal);
        if (!raw.length || raw.every(i => !i.b64_json && !i.url)) {
          throw new MediaError('upstream returned no image', 502);
        }
        // Inside the try: a result that cannot be delivered in the requested
        // format counts as this provider failing, so the chain moves on.
        const images = await applyImageResponseFormat(raw, responseFormat, row.platform, clientSignal);
        logMedia(row, credential.id, 'success', Date.now() - started, null);
        return { platform: row.platform, modelId: row.model_id, images };
      } catch (err: any) {
        throwIfClientGone(clientSignal);
        const e = err instanceof MediaError ? err : new MediaError(String(err?.message ?? err), 502);
        logMedia(row, credential.id, 'error', Date.now() - started, e.message.slice(0, 300));
        if ((row.platform === 'custom' || row.platform === 'apify' || row.platform === 'clod') && e.status === 429 && credential.id != null) {
          setCooldown(row.platform, row.model_id, credential.id, e.retryAfterMs);
        }
        lastError = e;
        hints.record(e.status, e.retryAfterMs);
        // Another Horde model would join the same queue again, at the end.
        if (params.mask && e.status === 504) throw chainError('image', lastError, hints);
        if (row.platform === 'aihorde') {
          if (e.status !== 401 || credential.id == null || hordeAnonymousRetry) break;
          hordeAnonymousRetry = true;
        } else if (![401, 402, 403, 429].includes(e.status)) break;
      } finally {
        credential.release();
      }
    } while (row.platform === 'custom' || hordeAnonymousRetry);
  }
  if (params.image?.length && !lastError) {
    throw new MediaError('No image provider that can edit a source image (Cloudflare FLUX.2 or AI Horde) has a usable key.', 503);
  }
  throw chainError('image', lastError, hints);
}

/** Generate a video, failing over across catalogued text-to-video providers.
 *  `clientSignal` is the API caller's connection: when it aborts, the in-flight
 *  upstream request is dropped and no further provider is tried. */
export async function runVideoGeneration(
  model: string | undefined,
  params: VideoParams,
  clientSignal?: AbortSignal,
): Promise<VideoResult> {
  const chain = resolveMediaChain(model, 'video');
  let lastError: MediaError | null = null;
  // Only a chain rate limited end to end earns a Retry-After (the soonest).
  const hints = new RetryHintTracker();
  for (const row of chain) {
    throwIfClientGone(clientSignal);
    const { credential, budgetBlocked } = reserveProviderCredential(row, 0,
      keyId => isOnCooldown(row.platform, row.model_id, keyId));
    if (!credential) {
      if (budgetBlocked) {
        lastError = new MediaError('Monthly key budget exhausted', 429, 'quota_exceeded');
        hints.record(429, secondsUntilNextMonth() * 1000);
      }
      continue;
    }
    const started = Date.now();
    try {
      const out = await callVideoProvider(row, credential, params, clientSignal);
      if (!out.video.length) throw new MediaError('upstream returned no video', 502);
      logMedia(row, credential.id, 'success', Date.now() - started, null);
      return { platform: row.platform, modelId: row.model_id, ...out };
    } catch (err: any) {
      const e = err instanceof MediaError ? err : new MediaError(String(err?.message ?? err), 502);
      logMedia(row, credential.id, 'error', Date.now() - started, e.message.slice(0, 300));
      if (e.status === 429 && credential.id != null) setCooldown(row.platform, row.model_id, credential.id);
      lastError = e;
      hints.record(e.status, e.retryAfterMs);
      // A caller that hung up gets no second generation charged to its account.
      throwIfClientGone(clientSignal);
    } finally {
      credential.release();
    }
  }
  throw chainError('video', lastError, hints);
}

// ---------------------------------------------------------------------------
// Speech-to-text (/v1/audio/transcriptions)
//
// STT models live in media_models with modality='transcription', maintained
// by the published catalog's `transcriptionModels` array (see catalog-sync)
// — never hardcoded here, never seeded by migrations. A user can also
// register their own OpenAI-compatible STT endpoint (platform 'custom') from
// the Keys page; those rows are keyed to an api_keys row and are never touched
// by catalog-sync. The per-platform
// adapters below are pure transport; everything model-specific (native
// subtitle support, upload ceiling, request flavor) rides on the catalog
// entry and lands in the row's meta_json. On an install that has never
// synced a catalog listing transcription models, the endpoint returns an
// OpenAI-shaped 503 with code 'no_transcription_models' until the first
// sync lands. Key selection, failover, cooldowns, and request logging reuse
// the exact same machinery as the other media modalities above.

/** Per-model adapter metadata carried on the catalog entry (meta_json). */
export interface TranscriptionMeta {
  /** Subtitle formats the provider returns natively (e.g. ['vtt']). Formats
   *  not produced natively by the chain are refused with 400 at the route. */
  subtitleFormats?: string[];
  /** Provider upload ceiling in bytes; absent = MAX_TRANSCRIPTION_BYTES. */
  maxBytes?: number | null;
  /** Adapter request flavor where one platform hosts more than one deployment
   *  style. Cloudflare: 'json' = JSON body with base64 audio (large-v3-turbo),
   *  'binary' = raw bytes (plain whisper, the default). */
  requestStyle?: string | null;
}

/** Global upload ceiling enforced by the route (multer) so it can reject
 *  early with a clean OpenAI-shaped 413 instead of buffering an upload no
 *  provider can accept. Per-model catalog `maxBytes` may only lower this. */
export const MAX_TRANSCRIPTION_BYTES = 25 * 1024 * 1024;

/** A transcription candidate: a media_models row with its meta decoded. */
interface SttCandidate {
  id: number;
  platform: string;
  modelId: string;
  /** The api_keys row this model is bound to, or null to pick any healthy key
   *  for the platform. Custom endpoints ALWAYS carry one: reserveProviderCredential
   *  refuses to guess a key for platform 'custom', so dropping this here would
   *  silently skip every custom STT row. */
  keyId: number | null;
  nativeSubtitles: Set<string>;
  maxBytes: number;
  requestStyle: string | null;
}

function parseTranscriptionMeta(raw: string | null): TranscriptionMeta {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as TranscriptionMeta;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function toSttCandidate(row: MediaModelRow): SttCandidate {
  const meta = parseTranscriptionMeta(row.meta_json);
  const maxBytes =
    typeof meta.maxBytes === 'number' && meta.maxBytes > 0
      ? Math.min(meta.maxBytes, MAX_TRANSCRIPTION_BYTES)
      : MAX_TRANSCRIPTION_BYTES;
  return {
    id: row.id,
    platform: row.platform,
    modelId: row.model_id,
    keyId: row.key_id,
    nativeSubtitles: new Set(Array.isArray(meta.subtitleFormats) ? meta.subtitleFormats : []),
    maxBytes,
    requestStyle: typeof meta.requestStyle === 'string' ? meta.requestStyle : null,
  };
}

/** Model ids that mean "let the router decide". `whisper-1` is what stock
 *  OpenAI clients send by default, so it must route rather than 400. */
const TRANSCRIPTION_AUTO_IDS = new Set(['auto', 'whisper-1']);

export interface TranscriptionParams {
  file: Buffer;
  filename: string;
  mimeType?: string;
  language?: string;
  prompt?: string;
  temperature?: number;
  /** 'json' | 'text' | 'verbose_json' | 'vtt' (srt is rejected at the route). */
  responseFormat: string;
}

// Blob and fetch accept ArrayBuffer-backed views. Reuse the exact byte range
// of ordinary (possibly pooled) Buffers and copy shared memory at this boundary.
function transcriptionBytes(file: Buffer): Uint8Array<ArrayBuffer> {
  const { buffer, byteOffset, byteLength } = file;
  return buffer instanceof ArrayBuffer
    ? new Uint8Array(buffer, byteOffset, byteLength)
    : new Uint8Array(file);
}

function transcriptionBlob(p: TranscriptionParams): Blob {
  return new Blob([transcriptionBytes(p.file)], { type: p.mimeType || 'application/octet-stream' });
}

export interface TranscriptionResult {
  platform: string;
  modelId: string;
  text: string;
  language?: string;
  duration?: number;
  segments?: unknown[];
  vtt?: string;
}

function resolveTranscriptionChain(model: string | undefined, responseFormat: string): SttCandidate[] {
  let chain = listMediaModels('transcription').map(toSttCandidate);
  if (chain.length === 0) {
    // Never-synced install (or the catalog retired every STT model): the
    // registry only ever arrives via catalog-sync, so tell the caller to wait
    // for / trigger a sync rather than pretending the model id is wrong.
    throw new MediaError(
      'No transcription models are configured yet. The registry arrives via catalog sync; ' +
      'wait for the next sync (or trigger one from the dashboard) and retry, ' +
      'or register your own OpenAI-compatible endpoint from the Keys page.',
      503,
      'no_transcription_models',
    );
  }
  if (model && !TRANSCRIPTION_AUTO_IDS.has(model.toLowerCase())) {
    chain = chain.filter(m => m.modelId === model);
    if (chain.length === 0) {
      throw new MediaError(
        `Unknown transcription model '${model}'. Use 'auto', 'whisper-1', or a provider model id.`,
        400,
      );
    }
  }
  if (responseFormat === 'vtt') {
    chain = chain.filter(m => m.nativeSubtitles.has('vtt'));
    if (chain.length === 0) {
      throw new MediaError(
        "response_format 'vtt' is only served by providers that produce it natively; " +
        'the requested model does not.',
        400,
      );
    }
  }
  return chain;
}

// This is one async ASR service, not a separate model for every language.
async function speechFlowTranscription(model: string, key: string | null, p: TranscriptionParams) {
  const headers = speechFlowCredentials(key ?? '');
  if (!headers) throw new MediaError('SpeechFlow requires keyId:keySecret', 401);
  if (model !== 'speechflow-asr' || !['text', 'json', 'verbose_json'].includes(p.responseFormat) || p.prompt || (p.temperature ?? 0) !== 0)
    throw new MediaError('Unsupported SpeechFlow model or transcription options', 400);
  const lang = (p.language ?? 'en').toLowerCase();
  if (!/^[a-z]{2}$/.test(lang)) throw new MediaError('SpeechFlow requires a two-letter language code', 400);
  const base = 'https://api.speechflow.io/asr/file/v1/';
  const form = new FormData();
  form.set('file', transcriptionBlob(p),
    p.filename.replace(/[^a-z0-9._-]/gi, '_').slice(-128) || 'audio.wav');
  const deadline = Date.now() + 120_000;
  async function request(path: string, init: RequestInit) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new MediaError('SpeechFlow transcription timed out', 504);
    const r = await mediaFetch(base + path, 'speechflow', 'transcription', { ...init, headers: headers!, redirect: 'error' }, Math.min(remaining, 30_000));
    return await boundedMediaJson(r, 4 * 1024 * 1024) as { code?: number; taskId?: unknown; result?: unknown } | null;
  }
  const job = await request('create?lang=' + lang, { method: 'POST', body: form });
  if (job?.code !== 10000 || typeof job.taskId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(job.taskId))
    throw new MediaError('SpeechFlow did not accept the transcription job', 502);
  const query = 'query?' + new URLSearchParams({ taskId: job.taskId, resultType: '4' });
  for (;;) {
    const state = await request(query, { method: 'GET' });
    if (state?.code === 11000 && typeof state.result === 'string') return { text: state.result, language: lang };
    if (state?.code !== 11001) throw new MediaError('SpeechFlow returned an unsuccessful or malformed transcription', 502);
    await new Promise(resolve => setTimeout(resolve, 3000));
  }
}

// A provider may silently substitute another model even on HTTP 200.
async function nativeFileTranscript(platform: 'sttai' | 'puter', model: string, key: string | null, p: TranscriptionParams): Promise<{ text: string }> {
  if (!['text', 'json', 'verbose_json'].includes(p.responseFormat) || p.prompt || (p.temperature ?? 0) !== 0)
    throw new MediaError('Unsupported file transcription options', 400);
  const headers = bearerAuthHeader(key);
  let url: string, body: FormData | string;
  if (platform === 'sttai') {
    if (!['large-v3-turbo', 'medium', 'small'].includes(model)) throw new MediaError('Unknown STT.ai transcription model', 400);
    url = 'https://api.stt.ai/v1/transcribe';
    body = new FormData();
    body.set('file', transcriptionBlob(p), p.filename.replace(/[^a-z0-9._-]/gi, '_').slice(0, 128) || 'audio.wav');
    body.set('model', model);
    if (p.language) body.set('language', p.language);
  } else {
    const driver = model === 'gpt-transcribe' ? 'openai' : model === 'gemini-3.5-transcribe' ? 'gemini' : null;
    if (!driver) throw new MediaError('Unknown Puter transcription model', 400);
    if (!headers.Authorization) throw new MediaError('Puter credential required', 401);
    if (p.file.length > (driver === 'gemini' ? 10 : 25) * 1024 * 1024) throw new MediaError('Audio exceeds model upload limit', 413);
    url = 'https://api.puter.com/drivers/call';
    headers['Content-Type'] = 'application/json';
    const mime = /^[\w.+-]+\/[\w.+-]+$/.test(p.mimeType ?? '') ? p.mimeType : 'application/octet-stream';
    body = JSON.stringify({ interface: 'puter-speech2txt', driver: 'ai-speech2txt', method: 'transcribe', args: {
      provider: driver, model, file: 'data:' + mime + ';base64,' + p.file.toString('base64'),
      ...(p.language ? { language: p.language } : {}), response_format: 'json', test_mode: false,
    } });
  }
  const response = await mediaFetch(url, platform, 'transcription', { method: 'POST', headers, body, redirect: 'error' });
  type Payload = { model_used?: unknown; model?: unknown; text?: unknown; transcript?: unknown; error?: unknown };
  const envelope = await boundedMediaJson(response, MAX_TRANSCRIPTION_JSON_BYTES) as (Payload & { result?: Payload; success?: boolean }) | null;
  const result = envelope?.result ?? envelope;
  const ids = [result?.model_used, result?.model, envelope?.model].filter(id => id != null);
  const text = result?.text ?? result?.transcript;
  if (!result || envelope?.success === false || envelope?.error || result.error || typeof text !== 'string' || !text.trim()
      || ids.some(id => id !== model) || (!ids.length && !(platform === 'puter' && model === 'gpt-transcribe')))
    throw new MediaError('Invalid or substituted transcription response', 502);
  return { text };
}

async function callTranscriptionProvider(
  m: SttCandidate,
  credential: ProviderCredential,
  p: TranscriptionParams,
): Promise<Omit<TranscriptionResult, 'platform' | 'modelId'>> {
  const key = credential.key;
  switch (m.platform) {
    case 'sttai': case 'puter': return nativeFileTranscript(m.platform, m.modelId, key, p);
    case 'gradium': return nativeMediaResult(gradiumTranscription(m.modelId, key, p));
    case '60db': return sixtyDbTranscription(m.modelId, key, p);
    case 'speechflow': return speechFlowTranscription(m.modelId, key, p);
    case 'silvr': {
      if (!key) throw new MediaError('SilvR API key required', 401);
      if (!['whisper-large-v3-turbo', 'whisper-large-v3'].includes(m.modelId)) throw new MediaError('Unknown SilvR transcription model', 400);
      if (!['json', 'text', 'verbose_json'].includes(p.responseFormat)) throw new MediaError('SilvR transcription does not support subtitles through this adapter', 400);
      const form = new FormData();
      form.append('model', m.modelId); form.append('response_format', 'json');
      if (p.language) form.append('language', p.language);
      if (p.prompt) form.append('prompt', p.prompt);
      if (p.temperature !== undefined) form.append('temperature', String(p.temperature));
      form.append('file', transcriptionBlob(p), p.filename.replace(/[^a-z0-9._-]/gi, '_').slice(0, 128) || 'audio.wav');
      const r = await mediaFetch(`${SILVR_BASE_URL}/audio/transcriptions`, 'silvr', 'transcription', {
        method: 'POST', redirect: 'error', headers: bearerAuthHeader(key), body: form,
      });
      const body = await boundedMediaJson(r, 1024 * 1024) as { model?: unknown; text?: unknown; language?: unknown; duration?: unknown; error?: unknown } | null;
      if (!body || body.error || typeof body.text !== 'string' || body.model !== undefined && body.model !== m.modelId ||
          body.language !== undefined && typeof body.language !== 'string' || body.duration !== undefined && (typeof body.duration !== 'number' || !Number.isFinite(body.duration) || body.duration < 0)) {
        throw new MediaError('SilvR returned an invalid or substituted transcription response', 502);
      }
      return { text: body.text, ...(typeof body.language === 'string' ? { language: body.language } : {}), ...(typeof body.duration === 'number' ? { duration: body.duration } : {}) };
    }
    case 'rime':
      return nativeMediaResult(rimeTranscription(m.modelId, key, p));
    case 'cartesia':
      return nativeMediaResult(cartesiaTranscription(m.modelId, key, p));
    case 'google': {
      if (m.modelId === 'gemini-3.5-transcribe-live') return nativeMediaResult(googleLiveTranscription(key, p));
      if (m.modelId !== 'gemini-3.5-transcribe') throw new MediaError('Unknown Google transcription model', 400);
      const r = await mediaFetch('https://generativelanguage.googleapis.com/v1beta/interactions', 'google', 'transcription', {
        method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key ?? '' },
        body: JSON.stringify({ model: m.modelId, store: false, input: [{ type: 'audio', data: p.file.toString('base64'), mime_type: p.mimeType || 'audio/wav' }] }),
      });
      const j = await boundedMediaJson(r, MAX_TRANSCRIPTION_JSON_BYTES) as { status?: string; model?: string; steps?: { type?: string; content?: { type?: string; text?: unknown }[] }[] } | null;
      if (j?.status !== 'completed' || (j.model && j.model !== m.modelId)) throw new MediaError('Google returned an incomplete or substituted transcription', 502);
      const parts = j.steps?.filter(s => s.type === 'model_output').flatMap(s => s.content ?? []).filter(c => c.type === 'text' && typeof c.text === 'string');
      if (!parts?.length) throw new MediaError('Google returned no transcription text', 502);
      return { text: parts.map(c => c.text).join('') };
    }
    case 'freeai':
    case 'cohere':
    case 'electronhub':
    case 'ovh': {
      if (m.platform === 'ovh' && m.modelId === 'solaria-3') return nativeMediaResult(solariaTranscription(p));
      if (m.platform === 'electronhub' && ![
        'voxtral-mini-2602', 'deepgram-nova-3', 'whisper-large-v3-turbo', 'distil-whisper-large-v2',
        'nvidia-parakeet-v3', 'grok-stt', 'assemblyai-universal-3-6-pro', 'deepgram-nova-2',
        'speechmatics-standard', 'soniox-stt-rt-v4', 'google-latest-long', 'azure-fast',
      ].includes(m.modelId)) throw new MediaError('Unknown ElectronHub transcription model', 400);
      if (m.platform === 'freeai' && m.modelId !== 'whisper') throw new MediaError('Unknown Free.ai transcription model', 400);
      if (m.platform === 'ovh' && !['whisper-large-v3', 'whisper-large-v3-turbo'].includes(m.modelId)) throw new MediaError('Unknown OVH transcription model', 400);
      const url = m.platform === 'freeai' ? `${FREEAI_BASE_URL}/v1/stt/transcribe/`
        : m.platform === 'cohere' ? 'https://api.cohere.com/v2/audio/transcriptions'
          : m.platform === 'electronhub' ? `${ELECTRONHUB_BASE_URL}/audio/transcriptions`
          : 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/audio/transcriptions';
      const form = new FormData();
      // Cohere parses metadata before the upload; it requires a language.
      form.append('model', m.modelId);
      if (m.platform === 'electronhub') {
        form.append('response_format', 'json');
        if (p.prompt) form.append('prompt', p.prompt);
        if (p.temperature !== undefined) form.append('temperature', String(p.temperature));
      }
      if (m.platform === 'cohere' || (m.platform === 'electronhub' && m.modelId === 'assemblyai-universal-3-6-pro') || p.language) form.append('language', p.language || 'en');
      form.append('file', transcriptionBlob(p), p.filename);
      const r = await mediaFetch(url, m.platform, 'transcription', {
        method: 'POST', redirect: 'error', headers: m.platform === 'ovh' ? {} : bearerAuthHeader(key), body: form,
      });
      const j = await boundedMediaJson(r, MAX_TRANSCRIPTION_JSON_BYTES) as { model?: unknown; text?: unknown; language?: unknown; duration?: unknown; segments?: unknown; error?: unknown } | null;
      if (m.platform === 'electronhub' && j?.model !== undefined && j.model !== m.modelId) throw new MediaError('ElectronHub returned a substituted transcription model', 502);
      if (j?.error || typeof j?.text !== 'string') throw new MediaError(`${m.platform} returned no transcription text`, 502);
      return { text: j.text, language: typeof j.language === 'string' ? j.language : undefined,
        duration: typeof j.duration === 'number' ? j.duration : undefined, segments: Array.isArray(j.segments) ? j.segments : undefined };
    }
    case 'mistral': {
      // Voxtral accepts multipart file/model, language and temperature, not
      // Whisper's prompt or response_format. Normalize JSON/text locally.
      const form = new FormData();
      form.append('file', transcriptionBlob(p), p.filename);
      form.append('model', m.modelId);
      if (p.language) form.append('language', p.language);
      if (p.temperature !== undefined) form.append('temperature', String(p.temperature));
      const r = await mediaFetch('https://api.mistral.ai/v1/audio/transcriptions', 'mistral', 'transcription', {
        method: 'POST', redirect: 'error', headers: { ...bearerAuthHeader(key) }, body: form,
      });
      const j = await boundedMediaJson(r, MAX_TRANSCRIPTION_JSON_BYTES) as { text?: unknown; language?: unknown; segments?: unknown; error?: unknown } | null;
      if (j?.error || typeof j?.text !== 'string') throw new MediaError('mistral returned no transcription text', 502);
      return { text: j.text, language: typeof j.language === 'string' ? j.language : undefined,
        segments: Array.isArray(j.segments) ? j.segments : undefined };
    }
    case 'typhoon': {
      // The tested API accepts file + model and returns {text, usage}.
      // Do not forward Whisper-only options or claim native subtitle support.
      // The route derives text/JSON response formats from this normalized result.
      const form = new FormData();
      form.append('file', transcriptionBlob(p), p.filename);
      form.append('model', m.modelId);
      const r = await mediaFetch(`${TYPHOON_BASE_URL}/audio/transcriptions`, 'typhoon', 'transcription', {
        method: 'POST',
        headers: { ...bearerAuthHeader(key) },
        body: form,
      });
      const j = (await boundedMediaJson(r, MAX_TRANSCRIPTION_JSON_BYTES)) as { text?: unknown } | null;
      if (!j || typeof j.text !== 'string') throw new MediaError('typhoon returned no transcription text', 502);
      return { text: j.text };
    }
    case 'custom': {
      // Any OpenAI-compatible STT server (faster-whisper-server, LocalAI,
      // whisper.cpp's server, vLLM…). Same multipart shape as groq below;
      // only the base URL and the optional key differ.
      if (!credential.baseUrl) throw new MediaError('custom transcription provider is missing base_url', 500);
      const form = new FormData();
      form.append('file', transcriptionBlob(p), p.filename);
      form.append('model', m.modelId);
      if (p.language) form.append('language', p.language);
      if (p.prompt) form.append('prompt', p.prompt);
      if (p.temperature !== undefined) form.append('temperature', String(p.temperature));
      // 'text' is derived locally from the json shape so failover output stays
      // uniform; 'vtt' never reaches here (no native subtitle support is
      // declared for custom rows, so resolveTranscriptionChain filters them).
      form.append('response_format', p.responseFormat === 'verbose_json' ? 'verbose_json' : 'json');
      // Never set Content-Type by hand — FormData supplies the boundary.
      const r = await mediaFetch(`${credential.baseUrl}/audio/transcriptions`, 'custom', 'transcription', {
        method: 'POST',
        headers: { ...bearerAuthHeader(key) },
        body: form,
      });
      const j = (await boundedMediaJson(r, MAX_TRANSCRIPTION_JSON_BYTES)) as { text?: string; language?: string; duration?: number; segments?: unknown[] };
      if (typeof j.text !== 'string') throw new MediaError('custom endpoint returned no transcription text', 502);
      return { text: j.text, language: j.language, duration: j.duration, segments: j.segments };
    }
    case 'groq': {
      // Groq's OpenAI-compatible audio endpoint takes multipart form data.
      // Never set Content-Type by hand — FormData supplies the boundary.
      const form = new FormData();
      form.append('file', transcriptionBlob(p), p.filename);
      form.append('model', m.modelId);
      if (p.language) form.append('language', p.language);
      if (p.prompt) form.append('prompt', p.prompt);
      if (p.temperature !== undefined) form.append('temperature', String(p.temperature));
      // Groq supports json/verbose_json/text natively; text is derived locally
      // from the json shape so failover output stays uniform.
      form.append('response_format', p.responseFormat === 'verbose_json' ? 'verbose_json' : 'json');
      const r = await mediaFetch('https://api.groq.com/openai/v1/audio/transcriptions', 'groq', 'transcription', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}` },
        body: form,
      });
      const j = (await boundedMediaJson(r, MAX_TRANSCRIPTION_JSON_BYTES)) as { text?: string; language?: string; duration?: number; segments?: unknown[] };
      if (typeof j.text !== 'string') throw new MediaError('groq returned no transcription text', 502);
      return { text: j.text, language: j.language, duration: j.duration, segments: j.segments };
    }
    case 'cloudflare': {
      const { accountId, token } = parseCfKey(key);
      const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${m.modelId}`;
      const init: RequestInit = m.requestStyle === 'json'
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({
              audio: p.file.toString('base64'),
              ...(p.language ? { language: p.language } : {}),
              ...(p.prompt ? { initial_prompt: p.prompt } : {}),
            }),
          }
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${token}` },
            body: transcriptionBytes(p.file),
          };
      // Billed per audio minute; ~1 MB a minute is a generous guess for the
      // compressed formats clients send (an uncompressed WAV overestimates).
      const audioUsage = { audioMinutes: Math.max(1 / 60, p.file.length / 1_000_000) };
      const r = await meterCloudflare(`${accountId}:${token}`, m.modelId, audioUsage,
        () => mediaFetch(url, 'cloudflare', 'transcription', init), () => audioUsage, capAsMediaError);
      const j = (await boundedMediaJson(r, MAX_TRANSCRIPTION_JSON_BYTES)) as {
        result?: {
          text?: string;
          vtt?: string;
          segments?: unknown[];
          transcription_info?: { language?: string; duration?: number };
          results?: { channels?: { alternatives?: { transcript?: string }[] }[] };
        };
      };
      const result = j.result;
      const text = result?.text ?? result?.results?.channels?.[0]?.alternatives?.[0]?.transcript;
      if (!result || typeof text !== 'string') {
        throw new MediaError('cloudflare returned no transcription text', 502);
      }
      return {
        text,
        language: result.transcription_info?.language,
        duration: result.transcription_info?.duration,
        segments: result.segments,
        vtt: typeof result.vtt === 'string' ? result.vtt : undefined,
      };
    }
    default:
      throw new MediaError(`no transcription adapter for platform '${m.platform}'`, 500);
  }
}

/** Transcribe audio, failing over across STT providers. 429s bench the
 *  (platform, model, key) triple through the standard cooldown machinery so a
 *  rate-limited key is skipped on subsequent requests, exactly like chat. */
export async function runTranscription(model: string | undefined, p: TranscriptionParams): Promise<TranscriptionResult> {
  const chain = resolveTranscriptionChain(model, p.responseFormat);
  const usable = chain.filter(m => p.file.length <= m.maxBytes);
  if (usable.length === 0) {
    const maxMb = Math.max(...chain.map(m => m.maxBytes)) / (1024 * 1024);
    throw new MediaError(`Audio file exceeds the ${maxMb} MB provider upload limit.`, 413);
  }
  let lastError: MediaError | null = null;
  // Only a chain rate limited end to end earns a Retry-After (the soonest).
  const hints = new RetryHintTracker();
  for (const m of usable) {
    const tried = new Set<number>();
    do {
      const { credential, budgetBlocked, cooldownBlocked, cooldownRetryAfterMs } = m.platform === 'ovh'
        ? { credential: { id: null, key: null, baseUrl: null, release: () => {} }, budgetBlocked: false, cooldownBlocked: false, cooldownRetryAfterMs: undefined }
        : reserveProviderCredential({ platform: m.platform, key_id: m.keyId, model_id: m.modelId }, 0,
        keyId => tried.has(keyId) || (m.platform !== 'custom' && isOnCooldown(m.platform, m.modelId, keyId)));
      if (!credential) {
        if (budgetBlocked) {
          lastError = new MediaError('Monthly key budget exhausted', 429, 'quota_exceeded');
          hints.record(429, secondsUntilNextMonth() * 1000);
        }
        if (cooldownBlocked) {
          lastError ??= new MediaError('Provider keys are cooling down', 429);
          hints.record(429, cooldownRetryAfterMs);
        }
        break;
      }
      if (credential.id != null) tried.add(credential.id);
      const logRow = { id: m.id, platform: m.platform, model_id: m.modelId, modality: 'transcription' as const };
      const started = Date.now();
      try {
        const out = await callTranscriptionProvider(m, credential, p);
        if (p.responseFormat === 'vtt' && !out.vtt) {
          throw new MediaError('upstream returned no vtt subtitles', 502);
        }
        logMedia(logRow, credential.id, 'success', Date.now() - started, null);
        return { platform: m.platform, modelId: m.modelId, ...out };
      } catch (err: any) {
        const e = err instanceof MediaError ? err : new MediaError(String(err?.message ?? err), 502);
        logMedia(logRow, credential.id, 'error', Date.now() - started, e.message.slice(0, 300));
        if (e.status === 429 && credential.id != null) {
          setCooldown(m.platform, m.modelId, credential.id, e.retryAfterMs);
        }
        lastError = e;
        hints.record(e.status, e.retryAfterMs);
        if (![401, 402, 403, 429].includes(e.status)) break;
      } finally {
        credential.release();
      }
    } while (m.platform === 'custom');
  }
  throw chainError('transcription', lastError, hints);
}

/** Synthesize speech, failing over across providers serving the modality. */
export async function runSpeech(model: string | undefined, params: SpeechParams, localOwner = false): Promise<SpeechResult> {
  const personal = model === REPLICAVOX_SIGNATURE;
  if (personal && !localOwner) throw new MediaError('Replicavox requires direct localhost access with your unified key', 403);
  const requested = resolveMediaChain(model, 'audio').filter(row => (row.platform === 'replicavox') === personal);
  // Google Live rows can never serve ordinary speech (#2674): skip them in
  // the auto/fallback chain so they burn no hop, and answer an explicit
  // request for one locally instead of relaying an upstream HTTP 400.
  const chain = requested.filter(row => !isGoogleLiveOnlySpeechModel(row));
  if (!chain.length) {
    // requested non-empty here means every requested row was a Live row the
    // filter above removed — say so instead of blaming Replicavox selection.
    if (requested.length) {
      throw model && model !== 'auto' ? googleLiveSpeechError(model)
        : new MediaError('Every model eligible for this request is a Google Live model, which cannot serve /v1/audio/speech. Enable a TTS model.', 503);
    }
    throw new MediaError('No eligible speech models. Replicavox requires explicit local selection.', 503);
  }
  let lastError: MediaError | null = null;
  // Only a chain rate limited end to end earns a Retry-After (the soonest).
  const hints = new RetryHintTracker();
  for (const row of chain) {
    const tried = new Set<number>();
    do {
      const { credential, budgetBlocked, cooldownBlocked, cooldownRetryAfterMs } = KEYLESS_CAPABLE.has(row.platform) || row.platform === 'ovh'
        ? { credential: { id: null, key: null, baseUrl: null, release: () => {} }, budgetBlocked: false, cooldownBlocked: false, cooldownRetryAfterMs: undefined }
        : reserveProviderCredential(row, 0, keyId => tried.has(keyId));
      if (!credential) {
        if (budgetBlocked) {
          lastError = new MediaError('Monthly key budget exhausted', 429, 'quota_exceeded');
          hints.record(429, secondsUntilNextMonth() * 1000);
        }
        if (cooldownBlocked) {
          lastError ??= new MediaError('Provider keys are cooling down', 429);
          hints.record(429, cooldownRetryAfterMs);
        }
        break;
      }
      if (credential.id != null) tried.add(credential.id);
      const started = Date.now();
      try {
        const out = await callSpeechProvider(row, credential, params);
        if (!out.audio.length) throw new MediaError('upstream returned no audio', 502);
        logMedia(row, credential.id, 'success', Date.now() - started, null);
        return { platform: row.platform, modelId: row.model_id, audio: out.audio, contentType: out.contentType };
      } catch (err: any) {
        const e = err instanceof MediaError ? err : new MediaError(String(err?.message ?? err), 502);
        logMedia(row, credential.id, 'error', Date.now() - started, e.message.slice(0, 300));
        if (['custom', 'freetts', 'replicavox', 'typecast', 'cartesia'].includes(row.platform) && e.status === 429 && credential.id != null) {
          setCooldown(row.platform, row.model_id, credential.id, e.retryAfterMs);
        }
        lastError = e;
        hints.record(e.status, e.retryAfterMs);
        if (![401, 402, 403, 429].includes(e.status)) break;
      } finally {
        credential.release();
      }
    } while (row.platform === 'custom');
  }
  throw chainError('audio', lastError, hints);
}
