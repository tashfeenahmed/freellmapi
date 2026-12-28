import type {
  ChatMessage,
  ChatCompletionResponse,
  ChatCompletionChunk,
  ChatToolCall,
  ChatToolChoice,
  ChatToolDefinition,
  TokenUsage,
} from '@freellmapi/shared/types.js';
import { BaseProvider, providerHttpError, type CompletionOptions, type KeyValidationResult } from './base.js';
import { contentToString } from '../lib/content.js';
import { proxyFetch } from '../lib/proxy.js';
import { assessProviderUrl } from '../lib/url-guard.js';
import { recordQuotaObservationsFromResponse, type QuotaObservationContext } from '../services/provider-quota.js';
import { providerTimeoutMs } from '../lib/provider-timeout.js';
import { sanitizeForGemini } from '../lib/gemini-wire.js';
import { resolveMaxTokens } from '../lib/sampling-params.js';
import { fitGeminiThinkingBudget } from '../lib/gemini-thinking.js';

export { sanitizeForGemini } from '../lib/gemini-wire.js';

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

/**
 * Validate that an API key contains only printable ASCII characters valid for HTTP headers.
 * Google API keys must be valid ByteString values for the x-goog-api-key header.
 * Returns an error message string if the key contains non-printable ASCII characters (e.g. control characters, DEL, or non-ASCII like ellipsis U+2026),
 * or null if the key is valid printable ASCII.
 */
export function apiKeyAsciiError(apiKey: string): string | null {
  for (let i = 0; i < apiKey.length; i++) {
    const code = apiKey.codePointAt(i)!;
    if (code < 0x20 || code > 0x7e) {
      const kind = code > 0x7f ? 'non-ASCII' : 'control';
      return `Invalid API key: contains ${kind} character at index ${i} (U+${code.toString(16).toUpperCase().padStart(4, '0')}). ` +
        `API keys must contain only printable ASCII characters. This usually indicates a corrupted or truncated key (e.g. UI ellipsis "…" was stored as part of the key).`;
    }
  }
  return null;
}

/**
 * Validate that an API key contains only printable ASCII characters valid for HTTP headers.
 * Google API keys must be valid ByteString values for the x-goog-api-key header.
 * Throws a descriptive error if the key contains non-printable ASCII characters (e.g. control characters, DEL, or non-ASCII like ellipsis U+2026).
 */
function validateApiKeyAscii(apiKey: string): void {
  const err = apiKeyAsciiError(apiKey);
  if (err !== null) {
    throw new Error(err);
  }
}

function googleHttpError(res: Response, body: any) {
  const err = providerHttpError(res, `Google API error ${res.status}: ${body?.error?.message ?? res.statusText}`, body);
  // Gemini's human-readable message can omit the quota window. Keep only the
  // daily signal from QuotaFailure, not the complete upstream payload (#1339).
  const details = body?.error?.details;
  if (res.status === 429 && Array.isArray(details)) {
    err.dailyQuotaExhausted = details.some(detail =>
      detail?.['@type'] === 'type.googleapis.com/google.rpc.QuotaFailure'
      && Array.isArray(detail.violations)
      && detail.violations.some((violation: any) =>
        typeof violation?.quotaId === 'string' && /PerDay/.test(violation.quotaId)),
    );
  }
  return err;
}

// Gemini 3 REQUIRES the `thoughtSignature` that accompanied a function call to
// be echoed back whenever that call appears in conversation history, or it
// rejects the request with 400 "Function call is missing a thought_sig". But
// OpenAI-format clients (the API surface we expose) have no standard field to
// carry a provider-specific signature, so it can be dropped on the round-trip
// and multi-turn tool conversations through Gemini fail. Cache each signature
// we emit keyed by the tool-call id and by a stable name/arguments fingerprint;
// the latter keeps the Anthropic bridge resilient when an agent/client rewrites
// opaque tool ids. Strictly additive: a cache miss yields exactly the previous
// behavior (the request may 400 and fail over, as before). Bounded with a TTL so
// it can't grow unbounded.
const THOUGHT_SIG_TTL_MS = 30 * 60 * 1000; // 30 min — longer than any single tool loop
const THOUGHT_SIG_MAX = 5000;
const thoughtSigCache = new Map<string, { sig: string; exp: number }>();

function canonicalThoughtSigArgs(args: unknown): string {
  if (typeof args === 'string') {
    try { return JSON.stringify(JSON.parse(args)); } catch { return args; }
  }
  return JSON.stringify(args ?? {});
}

function thoughtSigCallKey(name: string | undefined, args: unknown): string | undefined {
  if (!name) return undefined;
  return `call:${name}:${canonicalThoughtSigArgs(args)}`;
}

// Fallback for functionCall parts that have neither a client-preserved nor a
// cached signature (replayed history after a restart, TTL expiry, calls first
// produced by another provider). Gemini 3 strictly validates the field, but
// the signature is an encrypted blob the server checks — a fabricated value
// (e.g. a hash) is NOT accepted. Google documents exactly two sentinel
// strings for calls the API didn't produce; either tells the server to skip
// signature validation (at the cost of some reasoning quality), which is the
// official last resort for signature-less history.
const DUMMY_THOUGHT_SIGNATURE = 'context_engineering_is_the_way_to_go';

// The sentinel is a silent quality trade — Gemini stops validating and loses
// the reasoning thread for that call — so say so once per process. A steady
// stream of these means the cache is missing (restart loop, TTL too short, or
// history minted by another provider) rather than a one-off replay, and
// without a log there is nothing to correlate degraded tool-calling against.
let warnedDummyThoughtSig = false;

function noteDummyThoughtSignature(name: string | undefined): void {
  if (warnedDummyThoughtSig) return;
  warnedDummyThoughtSig = true;
  console.warn(
    `[Google] no thought_signature for a replayed tool call (${name ?? 'unknown'}); ` +
    'falling back to the documented skip-validation sentinel — Gemini will not ' +
    'validate the signature for these turns, at some reasoning-quality cost. ' +
    '(Logged once per process.)',
  );
}

function rememberThoughtSigKey(key: string | undefined, sig: string | undefined): void {
  if (!key || !sig) return;
  // Cheap eviction: when full, drop the oldest insertion (Map preserves order).
  if (thoughtSigCache.size >= THOUGHT_SIG_MAX) {
    const oldest = thoughtSigCache.keys().next().value;
    if (oldest !== undefined) thoughtSigCache.delete(oldest);
  }
  thoughtSigCache.set(key, { sig, exp: Date.now() + THOUGHT_SIG_TTL_MS });
}

function rememberThoughtSig(callId: string | undefined, sig: string | undefined, name?: string, args?: unknown): void {
  rememberThoughtSigKey(callId ? `id:${callId}` : undefined, sig);
  rememberThoughtSigKey(thoughtSigCallKey(name, args), sig);
}

function recallThoughtSigKey(key: string | undefined): string | undefined {
  if (!key) return undefined;
  const hit = thoughtSigCache.get(key);
  if (!hit) return undefined;
  if (hit.exp < Date.now()) {
    thoughtSigCache.delete(key);
    return undefined;
  }
  return hit.sig;
}

function recallThoughtSig(callId: string | undefined, name?: string, args?: unknown): string | undefined {
  return recallThoughtSigKey(callId ? `id:${callId}` : undefined)
    ?? recallThoughtSigKey(thoughtSigCallKey(name, args));
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  inlineData?: {
    mimeType: string;
    data: string;
  };
  thoughtSignature?: string;
  functionCall?: {
    id?: string;
    name?: string;
    args?: unknown;
  };
  functionResponse?: {
    id?: string;
    name?: string;
    response?: unknown;
  };
}

interface GeminiCandidate {
  content?: { parts?: GeminiPart[] };
  finishReason?: string;
}

interface GeminiResponse {
  candidates?: GeminiCandidate[];
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
}

type GeminiContent = { role: 'user' | 'model'; parts: GeminiPart[] };

function isGemmaModel(modelId: string): boolean {
  const normalized = modelId.toLowerCase().replace(/^models\//, '');
  return /(?:^|[/.:])gemma[-_]/.test(normalized);
}

function systemInstructionText(systemInstruction: { parts?: Array<{ text?: string }> } | undefined): string | null {
  const text = systemInstruction?.parts
    ?.map(part => part.text ?? '')
    .join('\n\n')
    .trim();
  return text ? text : null;
}

// Gemma models on the Gemini API historically 400 with "Developer instruction
// is not enabled", so system prompts fold into the first user turn instead of
// riding systemInstruction (#500). Older Gemma 3.x still rejects system
// instructions and users can register those ids, so the fold stays. Tools and
// functionCall/functionResponse history are deliberately NOT touched here
// anymore: Gemma 4 supports native function calling, and stripping them made
// the dashboard supports_tools toggle a no-op (#582).
function contentsForModel(
  modelId: string,
  contents: GeminiContent[],
  systemInstruction: { parts: Array<{ text: string }> } | undefined,
): { contents: GeminiContent[]; systemInstruction?: { parts: Array<{ text: string }> } } {
  if (!isGemmaModel(modelId)) return { contents, systemInstruction };

  const systemText = systemInstructionText(systemInstruction);
  if (!systemText) return { contents };

  return {
    contents: [
      { role: 'user', parts: [{ text: systemText }] },
      ...contents,
    ],
  };
}

function safeParseObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { value: raw };
  }
}

function normalizeGeminiArgs(args: unknown): string {
  if (typeof args === 'string') return args;
  return JSON.stringify(args ?? {});
}

function toGeminiFinishReason(finishReason?: string): string {
  const r = (finishReason ?? '').toUpperCase();
  if (!r) return 'stop';
  if (r === 'MAX_TOKENS') return 'length';
  if (r === 'SAFETY' || r === 'RECITATION' || r === 'BLOCKLIST' || r === 'PROHIBITED_CONTENT' || r === 'SPII') {
    return 'content_filter';
  }
  return 'stop';
}

// Google Gemini accepts only a subset of JSON Schema (~OpenAPI 3.0).
// Strip fields that opencode / other strict-JSON-Schema clients send but
// Google rejects with 400 "Unknown name '<field>'".
// OpenAI clients can't express Gemini's native Google Search grounding, so we
// treat a tool named `google_search` (a few spellings) as the signal to enable
// it. It maps to Gemini's `{ google_search: {} }` tool rather than a function
// declaration, and can ride alongside real function tools in the same array. (#59)
const GROUNDING_TOOL_NAMES = new Set(['google_search', 'googlesearch', 'google_search_retrieval']);

// reasoning_effort → Gemini thinkingBudget (tokens). The low/medium/high
// budgets follow the common gateway convention (OpenRouter's effort mapping);
// 'none'/'minimal' disable thinking outright. Models that can't run at the
// requested budget 400 and fail over like any provider-invalid request.
const EFFORT_THINKING_BUDGET: Record<'low' | 'medium' | 'high', number> = {
  low: 1024,
  medium: 8192,
  high: 24576,
};

/**
 * Extended generationConfig knobs translated from the OpenAI wire: topK,
 * seed, penalties, and structured output. JSON output conflicts with function
 * calling on Gemini ("Function calling with a response mime type:
 * 'application/json' is unsupported"), so response_format is only applied on
 * tool-free requests. Params Gemini has no equivalent for (min_p, logit_bias,
 * logprobs…) are dropped by the platform policy in lib/sampling-params.ts and
 * are ignored here. Exported for tests.
 */
export function toGeminiExtendedConfig(options?: CompletionOptions, modelId?: string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    topK: options?.top_k,
    seed: options?.seed,
    presencePenalty: options?.presence_penalty,
    frequencyPenalty: options?.frequency_penalty,
  };
  const rf = options?.response_format;
  // Count only real function declarations, mirroring hasFunctionDeclarations:
  // grounding pseudo-tools (google_search etc.) are converted to a grounding
  // block by toGeminiTools and never conflict with responseMimeType — raw
  // tools.length was silently dropping structured output for grounding-only
  // requests.
  const hasTools = (options?.tools ?? []).some(t => !GROUNDING_TOOL_NAMES.has(t.function.name.toLowerCase()));
  if (rf && !hasTools) {
    out.responseMimeType = 'application/json';
    const schema = rf.type === 'json_schema' ? rf.json_schema?.schema : undefined;
    if (schema) out.responseSchema = sanitizeForGemini(schema);
  }
  // Request-side reasoning control: reasoning_effort and thinking_budget
  // (`reasoning.max_tokens` on the wire) → thinkingConfig. Only set when the
  // client asked — a request without either knob keeps Gemini's model-default
  // thinking behavior unchanged. An explicit 'none'/'minimal' effort always
  // turns thinking off; otherwise an exact budget beats the effort tier's
  // default. includeThoughts surfaces thought summaries so reasoning_content
  // flows back out (see extractReasoningContent).
  const effort = options?.reasoning_effort;
  // A client-supplied budget is fitted to the model when the model is known
  // (see fitGeminiThinkingBudget): an out-of-range value would 400 upstream.
  const rawBudget = options?.thinking_budget;
  const budget = rawBudget !== undefined && modelId !== undefined
    ? fitGeminiThinkingBudget(modelId, rawBudget)
    : rawBudget;
  if (effort === 'none' || effort === 'minimal' || budget === 0) {
    out.thinkingConfig = { thinkingBudget: 0 };
  } else if (budget !== undefined) {
    out.thinkingConfig = { thinkingBudget: budget, includeThoughts: true };
  } else if (effort) {
    out.thinkingConfig = { thinkingBudget: EFFORT_THINKING_BUDGET[effort], includeThoughts: true };
  }
  return out;
}

function toGeminiTools(tools?: ChatToolDefinition[]): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;

  const functionDeclarations: Array<Record<string, unknown>> = [];
  let grounding = false;
  for (const t of tools) {
    if (GROUNDING_TOOL_NAMES.has(t.function.name.toLowerCase())) {
      grounding = true;
      continue;
    }
    functionDeclarations.push({
      name: t.function.name,
      description: t.function.description,
      parameters: sanitizeForGemini(t.function.parameters),
    });
  }

  const out: Array<Record<string, unknown>> = [];
  if (grounding) out.push({ google_search: {} });
  if (functionDeclarations.length > 0) out.push({ functionDeclarations });
  return out.length > 0 ? out : undefined;
}

function hasFunctionDeclarations(tools?: Array<Record<string, unknown>>): boolean {
  return tools?.some(t => 'functionDeclarations' in t) ?? false;
}

function toGeminiToolConfig(toolChoice?: ChatToolChoice): { functionCallingConfig: Record<string, unknown> } | undefined {
  if (!toolChoice) return undefined;

  if (typeof toolChoice === 'string') {
    const mode =
      toolChoice === 'none'
        ? 'NONE'
        : toolChoice === 'required'
          ? 'ANY'
          : 'AUTO';
    return { functionCallingConfig: { mode } };
  }

  return {
    functionCallingConfig: {
      mode: 'ANY',
      allowedFunctionNames: [toolChoice.function.name],
    },
  };
}

const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB cap on fetched/inlined images

// Pull the URL out of an OpenAI image content block. Accepts both the object
// form `{ image_url: { url } }` and the shorthand `{ image_url: '...' }`.
function extractImageUrl(block: unknown): string | undefined {
  const iu = (block as { image_url?: unknown })?.image_url;
  if (typeof iu === 'string') return iu;
  if (iu && typeof (iu as { url?: unknown }).url === 'string') return (iu as { url: string }).url;
  return undefined;
}

const MAX_IMAGE_REDIRECTS = 3;
const IMAGE_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// Fetch a caller-supplied image URL with the same address policy custom
// providers get (#1881): every hop, the first URL and each redirect target, is
// classified before it is requested, so an image URL (or a public host that
// redirects) cannot reach cloud metadata or link-local addresses, or private
// ones when FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS is set. Redirects are followed
// by hand for that reason, a few hops at most, since image hosts and CDNs often
// redirect. Returns null when blocked or failed.
async function fetchImageChecked(rawUrl: string): Promise<Response | null> {
  let url = rawUrl;
  const signal = AbortSignal.timeout(30_000);
  for (let hop = 0; hop <= MAX_IMAGE_REDIRECTS; hop++) {
    if (!(await assessProviderUrl(url)).allowed) return null;
    // 30s cap so a stalled image host cannot hang the whole request;
    // classified as `image` for triage.
    const res = await proxyFetch(url, { signal, redirect: 'manual' }, 'google', 'image', 30_000);
    if (!IMAGE_REDIRECT_STATUSES.has(res.status)) return res;
    await res.body?.cancel().catch(() => {});
    const location = res.headers.get('location');
    if (!location) return null;
    try {
      url = new URL(location, url).href;
    } catch {
      return null;
    }
  }
  return null;
}

// Convert an image URL to a Gemini inlineData part. Handles base64 `data:` URLs
// directly; for `http(s)` URLs we fetch and inline because the Gemini API does
// not fetch external URLs itself. The fetch goes through fetchImageChecked
// above, and the size is capped. Returns null (part skipped) on any failure.
async function imageUrlToInlineData(url: string): Promise<{ mimeType: string; data: string } | null> {
  const dataMatch = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
  if (dataMatch) {
    const mimeType = dataMatch[1] || 'application/octet-stream';
    const isBase64 = Boolean(dataMatch[2]);
    const payload = dataMatch[3] ?? '';
    const data = isBase64
      ? payload
      : Buffer.from(decodeURIComponent(payload)).toString('base64');
    return { mimeType, data };
  }
  if (/^https?:\/\//i.test(url)) {
    try {
      const res = await fetchImageChecked(url);
      if (!res || !res.ok || !res.body) {
        await res?.body?.cancel().catch(() => {});
        return null;
      }
      const declared = Number(res.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
        await res.body.cancel().catch(() => {});
        return null;
      }
      // Count while reading: a chunked response has no content-length, and
      // must not be buffered whole before the cap applies (#2270).
      const reader = res.body.getReader();
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > MAX_IMAGE_BYTES) {
            await reader.cancel().catch(() => {});
            return null;
          }
          chunks.push(Buffer.from(value));
        }
      } finally {
        reader.releaseLock();
      }
      const buf = Buffer.concat(chunks);
      if (buf.length === 0) return null;
      const mimeType = res.headers.get('content-type')?.split(';')[0]?.trim() || 'image/jpeg';
      return { mimeType, data: buf.toString('base64') };
    } catch {
      return null;
    }
  }
  return null;
}

// Build Gemini parts for a user message: joined text first, then any images as
// inlineData. Non-array content (string/null) collapses to a single text part.
async function userContentToParts(content: ChatMessage['content']): Promise<GeminiPart[]> {
  const parts: GeminiPart[] = [];
  const text = contentToString(content);
  if (text.length > 0) parts.push({ text });

  if (Array.isArray(content)) {
    for (const block of content) {
      const type = (block as { type?: string })?.type;
      if (type !== 'image_url' && type !== 'image') continue;
      const url = extractImageUrl(block);
      if (!url) continue;
      const inlineData = await imageUrlToInlineData(url);
      if (inlineData) parts.push({ inlineData });
    }
  }

  // Gemini rejects empty `parts`; keep at least one (possibly empty) text part.
  if (parts.length === 0) parts.push({ text: '' });
  return parts;
}

// Translate OpenAI messages to Gemini format. Content may arrive as a string,
// null, or the OpenAI multimodal array envelope. System/assistant/tool messages
// flatten to text; user messages additionally carry images as inlineData parts.
async function toGeminiContents(messages: ChatMessage[]): Promise<{
  contents: GeminiContent[];
  systemInstruction?: { parts: Array<{ text: string }> };
}> {
  const systemMessages = messages
    .filter(m => m.role === 'system')
    .map(m => contentToString(m.content))
    .filter(s => s.length > 0);

  const toolNameByCallId = new Map<string, string>();
  // Tool results that answer a call of the latest assistant turn with calls,
  // once each. Ids are matched per turn: some clients reuse them every round.
  const answers = new Set<ChatMessage>();
  let openCallIds = new Set<string>();
  for (const m of messages) {
    for (const tc of m.tool_calls ?? []) {
      toolNameByCallId.set(tc.id, tc.function.name);
    }
    if (m.tool_calls?.length) openCallIds = new Set(m.tool_calls.map(tc => tc.id));
    else if (m.role === 'tool' && m.tool_call_id && openCallIds.delete(m.tool_call_id)) answers.add(m);
  }

  const rawContents = (await Promise.all(messages
    .filter(m => m.role !== 'system')
    .map(async (m): Promise<{ role: 'user' | 'model'; parts: GeminiPart[]; isAnswer?: boolean } | null> => {
      if (m.role === 'assistant') {
        const parts: GeminiPart[] = [];

        const assistantText = contentToString(m.content);
        if (assistantText.length > 0) {
          parts.push({ text: assistantText });
        }

        for (const call of m.tool_calls ?? []) {
          // Prefer a signature the client preserved; otherwise recover the one
          // we cached when this call was first produced (OpenAI-format clients
          // drop the field, so this is the common path for Gemini multi-turn).
          // If neither is available, fall back to Google's documented dummy
          // sentinel so a signature-less replay still passes the strict 400
          // check (parallel calls get it on every part — harmless, since the
          // sentinel means "skip validation").
          const known = call.thought_signature ?? recallThoughtSig(call.id, call.function.name, call.function.arguments);
          if (!known) noteDummyThoughtSignature(call.function.name);
          const sig = known ?? DUMMY_THOUGHT_SIGNATURE;
          parts.push({
            thoughtSignature: sig,
            functionCall: {
              id: call.id,
              name: call.function.name,
              args: safeParseObject(call.function.arguments),
            },
          });
        }

        if (parts.length === 0) return null;
        return {
          role: 'model',
          parts,
        };
      }

      if (m.role === 'tool') {
        const toolCallId = m.tool_call_id;
        if (!toolCallId) return null;

        const toolName = m.name ?? toolNameByCallId.get(toolCallId) ?? 'tool';
        const response = safeParseObject(contentToString(m.content));

        return {
          role: 'user',
          isAnswer: answers.has(m),
          parts: [{
            functionResponse: {
              id: toolCallId,
              name: toolName,
              response,
            },
          }],
        };
      }

      return {
        role: 'user',
        parts: await userContentToParts(m.content),
      };
    })))
    .filter((entry): entry is { role: 'user' | 'model'; parts: GeminiPart[]; isAnswer?: boolean } => entry !== null);

  // Gemini wants the results of parallel calls together in one user turn. A
  // result that answers no call of that turn stays on its own: Gemini counts
  // responses against calls, so adding it would break a turn that was right.
  const contents: GeminiContent[] = [];
  let lastWasAnswer = false;
  for (const { role, parts, isAnswer = false } of rawContents) {
    if (isAnswer && lastWasAnswer) contents[contents.length - 1].parts.push(...parts);
    else contents.push({ role, parts });
    lastWasAnswer = isAnswer;
  }

  return {
    contents,
    systemInstruction: systemMessages.length > 0
      ? { parts: [{ text: systemMessages.join('\n\n') }] }
      : undefined,
  };
}

function extractToolCalls(parts: GeminiPart[] | undefined, firstIndex = 0): ChatToolCall[] {
  const calls: ChatToolCall[] = [];
  if (!parts) return calls;

  let fallbackIndex = firstIndex;
  for (const part of parts) {
    if (!part.functionCall?.name) continue;

    const id = part.functionCall.id ?? `call_${Date.now()}_${fallbackIndex++}`;
    const args = normalizeGeminiArgs(part.functionCall.args);
    // Cache the signature keyed by the id we hand the client, so when the client
    // echoes this call back (without the signature, as OpenAI format requires)
    // we can re-attach it and Gemini accepts the history.
    rememberThoughtSig(id, part.thoughtSignature, part.functionCall.name, args);
    calls.push({
      id,
      type: 'function',
      function: {
        name: part.functionCall.name,
        arguments: args,
      },
      thought_signature: part.thoughtSignature,
    });
  }

  return calls;
}

function extractText(parts: GeminiPart[] | undefined): string | null {
  if (!parts) return null;
  const text = parts
    .filter(p => p.thought !== true)
    .map(p => p.text ?? '')
    .join('');
  return text.length > 0 ? text : null;
}

function extractReasoningContent(parts: GeminiPart[] | undefined): string | null {
  if (!parts) return null;
  const text = parts
    .filter(p => p.thought === true)
    .map(p => p.text ?? '')
    .join('');
  return text.length > 0 ? text : null;
}

function toGeminiStopSequences(stop: CompletionOptions['stop']): string[] | undefined {
  if (!stop) return undefined;
  return Array.isArray(stop) ? stop : [stop];
}

export interface GoogleProviderOptions {
  /** Per-provider HTTP timeout override. Some Gemini models (notably
   *  Gemma reasoning variants) take 20-60s on cold start; the OpenAI-compat
   *  default of 15s false-flags them as broken. Mirrors OpenAICompatProvider. */
  timeoutMs?: number;
}

export class GoogleProvider extends BaseProvider {
  readonly platform = 'google' as const;
  readonly name = 'Google AI Studio';
  override get apiBaseUrl(): string { return API_BASE; }
  private readonly timeoutMs: number;

  constructor(opts: GoogleProviderOptions = {}) {
    super();
    // PROVIDER_TIMEOUT_GOOGLE wins over the registration default (#547).
    this.timeoutMs = providerTimeoutMs('google', opts.timeoutMs ?? 15000);
  }

  async chatCompletion(
    apiKey: string,
    messages: ChatMessage[],
    modelId: string,
    options?: CompletionOptions,
    quotaContext?: QuotaObservationContext,
  ): Promise<ChatCompletionResponse> {
    validateApiKeyAscii(apiKey);
    const translated = await toGeminiContents(messages);
    const request = contentsForModel(modelId, translated.contents, translated.systemInstruction);

    const tools = toGeminiTools(options?.tools);
    const body: Record<string, unknown> = {
      contents: request.contents,
      generationConfig: {
        temperature: options?.temperature,
        maxOutputTokens: resolveMaxTokens(this.platform, options?.max_tokens, options?.contextBudget),
        topP: options?.top_p,
        stopSequences: toGeminiStopSequences(options?.stop),
        ...toGeminiExtendedConfig(options, modelId),
      },
      tools,
      // functionCallingConfig is only valid when real function tools are present;
      // a grounding-only request (just google_search) must omit it. (#59)
      toolConfig: hasFunctionDeclarations(tools) ? toGeminiToolConfig(options?.tool_choice) : undefined,
    };
    if (request.systemInstruction) body.systemInstruction = request.systemInstruction;

    const url = `${API_BASE}/models/${modelId}:generateContent`;
    const res = await this.fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
      // 'request' bounds: the deadline covers the body read too, so a 200
      // whose body hangs aborts instead of stalling res.json() forever.
    }, options?.timeoutMs ?? this.timeoutMs, { signal: options?.signal, timeoutBounds: 'request' });

    recordQuotaObservationsFromResponse(res, {
      platform: this.platform,
      keyId: quotaContext?.keyId,
      providerAccountId: quotaContext?.providerAccountId,
      modelId,
      quotaPoolKey: quotaContext?.quotaPoolKey,
      endpoint: 'chat/completions',
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw googleHttpError(res, err);
    }

    const data = await res.json() as GeminiResponse;
    const candidate = data.candidates?.[0];
    const parts = candidate?.content?.parts;
    const toolCalls = extractToolCalls(parts);
    const text = extractText(parts);
    const reasoningContent = extractReasoningContent(parts);

    const usage: TokenUsage = {
      prompt_tokens: data.usageMetadata?.promptTokenCount ?? 0,
      completion_tokens: data.usageMetadata?.candidatesTokenCount ?? 0,
      total_tokens: data.usageMetadata?.totalTokenCount ?? 0,
    };

    return {
      id: this.makeId(),
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: modelId,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: text,
          ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: toolCalls.length > 0 ? 'tool_calls' : toGeminiFinishReason(candidate?.finishReason),
      }],
      usage,
      _routed_via: { platform: 'google', model: modelId },
    };
  }

  async *streamChatCompletion(
    apiKey: string,
    messages: ChatMessage[],
    modelId: string,
    options?: CompletionOptions,
    quotaContext?: QuotaObservationContext,
  ): AsyncGenerator<ChatCompletionChunk> {
    validateApiKeyAscii(apiKey);
    const translated = await toGeminiContents(messages);
    const request = contentsForModel(modelId, translated.contents, translated.systemInstruction);

    const tools = toGeminiTools(options?.tools);
    const body: Record<string, unknown> = {
      contents: request.contents,
      generationConfig: {
        temperature: options?.temperature,
        maxOutputTokens: resolveMaxTokens(this.platform, options?.max_tokens, options?.contextBudget),
        topP: options?.top_p,
        stopSequences: toGeminiStopSequences(options?.stop),
        ...toGeminiExtendedConfig(options, modelId),
      },
      tools,
      toolConfig: hasFunctionDeclarations(tools) ? toGeminiToolConfig(options?.tool_choice) : undefined,
    };
    if (request.systemInstruction) body.systemInstruction = request.systemInstruction;

    const url = `${API_BASE}/models/${modelId}:streamGenerateContent?alt=sse`;
    const res = await this.fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
      // Default 'headers' bounds: the deadline dies at response headers, and
      // the client signal + stall watchdog own the stream from there.
    }, options?.timeoutMs ?? this.timeoutMs, { signal: options?.signal });

    recordQuotaObservationsFromResponse(res, {
      platform: this.platform,
      keyId: quotaContext?.keyId,
      providerAccountId: quotaContext?.providerAccountId,
      modelId,
      quotaPoolKey: quotaContext?.quotaPoolKey,
      endpoint: 'chat/completions',
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw googleHttpError(res, err);
    }

    const reader = res.body?.getReader();
    if (!reader) throw new Error('No response body');

    const decoder = new TextDecoder();
    const id = this.makeId();
    let buffer = '';
    let emittedFinish = false;
    let sawToolCalls = false;

    const seenToolCallKeys = new Set<string>();
    // Stream position of the next tool call. Routes assemble streamed calls by
    // `index`, so every call needs its own, including parallel calls that
    // arrive in one chunk.
    let nextToolIndex = 0;

    // Same mid-stream inactivity watchdog as readSseStream (#553): this adapter
    // parses Gemini's own frame format, so it reads the body itself and used to
    // have no bound at all on a stalled read. Same first-byte grace as
    // readSseStream too (#584): the chat timeout that bounded the headers also
    // budgets the first read, floored at the stall budget.
    // Fallback silent-window cap (#1960), same contract as readSseStream.
    const read = this.watchedStreamRead(reader, options?.timeoutMs ?? this.timeoutMs);

    try {
      while (true) {
        const { done, value } = await read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          // `data:` with or without the space, same as BaseProvider (#1087).
          if (!trimmed || !trimmed.startsWith('data:')) continue;
          const raw = trimmed.slice(5).replace(/^ /, '');
          if (raw === '[DONE]') {
            if (!emittedFinish) {
              emittedFinish = true;
              yield {
                id,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: modelId,
                choices: [{
                  index: 0,
                  delta: {},
                  finish_reason: sawToolCalls ? 'tool_calls' : 'stop',
                }],
              };
            }
            return;
          }

          // Skip malformed SSE frames instead of aborting the whole stream.
          // Matches the defensive parse in openai-compat / cohere / cloudflare:
          // a single corrupt chunk shouldn't take down the rest of the response.
          let chunk: GeminiResponse;
          try {
            chunk = JSON.parse(raw) as GeminiResponse;
          } catch {
            continue;
          }
          const candidate = chunk.candidates?.[0];
          const parts = candidate?.content?.parts ?? [];

          const text = extractText(parts);
          const reasoningContent = extractReasoningContent(parts);
          const toolCalls = extractToolCalls(parts, nextToolIndex).filter(call => {
            const key = `${call.id}:${call.function.name}:${call.function.arguments}`;
            if (seenToolCallKeys.has(key)) return false;
            seenToolCallKeys.add(key);
            return true;
          }).map(call => ({ ...call, index: nextToolIndex++ }));

          if ((text && text.length > 0) || (reasoningContent && reasoningContent.length > 0) || toolCalls.length > 0) {
            sawToolCalls = sawToolCalls || toolCalls.length > 0;
            yield {
              id,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: modelId,
              choices: [{
                index: 0,
                delta: {
                  ...(text ? { content: text } : {}),
                  ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
                  ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
                },
                finish_reason: null,
              }],
            };
          }

          if (candidate?.finishReason && !emittedFinish) {
            emittedFinish = true;
            yield {
              id,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: modelId,
              choices: [{
                index: 0,
                delta: {},
                finish_reason: sawToolCalls ? 'tool_calls' : toGeminiFinishReason(candidate.finishReason),
              }],
            };
            return;
          }
        }
      }
    } finally {
      // Runs on normal completion, on the early returns above, AND when the
      // consumer abandons the generator mid-stream (a client disconnect breaks
      // the route pump's for-await, which calls gen.return() at the yield
      // point). Without it the Gemini generation kept running upstream —
      // quota burning with nobody reading — because this adapter reads the
      // body itself instead of going through readSseStream's shared cleanup.
      reader.cancel().catch(() => { /* upstream already gone */ });
    }

    // Reaching here means the body ended with neither `[DONE]` nor any
    // `finishReason` — both legitimate terminators `return` from inside the
    // loop above, so the only way out to this point is the `if (done) break`
    // on an abrupt EOF (an h2 END_STREAM from an edge, or the backend cutting
    // the generation mid-answer).
    //
    // This used to synthesize `finish_reason: 'stop'`, which told the client a
    // half-written answer had completed normally: no failover, the request row
    // logged 'success', and the route never benched. base.ts:392-397 states the
    // opposite contract for every adapter that goes through readSseStream —
    // "a stream that ends without [DONE] AND without any finish_reason is a
    // truncated generation, not a completion" — and throws (base.ts:471). This
    // adapter parses Gemini's own frame format and reads the body itself, so it
    // never inherited that. Throw the same message: isStreamTruncatedError
    // (lib/error-classify.ts:685) matches on it, and the fallback loop already
    // fails over and bench-counts the streak (lib/fallback-loop.ts:485).
    if (!emittedFinish) {
      throw new Error(`${this.name} stream ended unexpectedly (no [DONE], no finish_reason) — connection reset or truncated upstream`);
    }
  }

  async validateKey(apiKey: string, quotaContext?: QuotaObservationContext): Promise<KeyValidationResult> {
    const asciiErr = apiKeyAsciiError(apiKey);
    if (asciiErr !== null) {
      return { valid: false, error: asciiErr };
    }
    // Transport errors propagate — health.ts marks status='error' without
    // counting toward auto-disable.
    const res = await this.fetchWithTimeout(
      `${API_BASE}/models`,
      { method: 'GET', headers: { 'x-goog-api-key': apiKey } },
      10000,
      { timeoutBounds: 'request' },
    );
    recordQuotaObservationsFromResponse(res, {
      platform: this.platform,
      keyId: quotaContext?.keyId,
      providerAccountId: quotaContext?.providerAccountId,
      modelId: quotaContext?.modelId,
      quotaPoolKey: quotaContext?.quotaPoolKey,
      endpoint: 'models',
    });
    if (res.ok) return true;

    // Google's error taxonomy is NOT the usual 401/403-means-bad-key (#268):
    //   - bad/expired key            → HTTP 400 INVALID_ARGUMENT / reason API_KEY_INVALID
    //   - API not enabled on project → HTTP 403 PERMISSION_DENIED / reason SERVICE_DISABLED
    //   - IP / referrer / API-key restriction, or empty key → HTTP 403 PERMISSION_DENIED
    //   - unsupported region         → HTTP 400 FAILED_PRECONDITION ("User location is not supported")
    // The old check (`status !== 401 && status !== 403`) had this exactly
    // backwards: it marked a genuinely-bad 400 key as HEALTHY, and auto-disabled
    // a perfectly good key that merely hit a permission/region/restriction 403 on
    // the host running the proxy (the key still works for generateContent from
    // another network). So only a CONFIRMED bad credential returns false (which
    // counts toward auto-disable); every other non-2xx is inconclusive and throws
    // so health.ts records status='error' WITHOUT disabling a usable key.
    type GoogleErrorBody = { error?: { message?: unknown; status?: unknown; details?: unknown } };
    let body: GoogleErrorBody | null = null;
    try { body = (await res.json()) as GoogleErrorBody; } catch { /* non-JSON error body */ }
    const err = body?.error;
    const details = Array.isArray(err?.details) ? err!.details as Array<{ reason?: unknown }> : [];
    const reason = details.find(d => typeof d?.reason === 'string')?.reason as string | undefined;
    const message = typeof err?.message === 'string' ? err.message : '';
    const gStatus = typeof err?.status === 'string' ? err.status : undefined;

    const badCredentials =
      res.status === 401 ||
      reason === 'API_KEY_INVALID' ||
      /API key not valid|API key expired|API_KEY_INVALID/i.test(message);
    if (badCredentials) {
      console.warn(`[Google] validateKey: key rejected as invalid (HTTP ${res.status}${reason ? ` ${reason}` : ''})`);
      return {
        valid: false,
        error: `Google key validation failed (HTTP ${res.status}${reason ? ` ${reason}` : ''})${message ? `: ${message}` : ''}`,
      };
    }

    console.warn(
      `[Google] validateKey: inconclusive HTTP ${res.status} (${gStatus ?? 'UNKNOWN'}${reason ? `/${reason}` : ''}): ${message.slice(0, 200)} ` +
      `— treating as 'error', not auto-disabling (the key may be valid but blocked by region/permission/restriction on this host).`,
    );
    throw new Error(
      `Google key validation inconclusive (HTTP ${res.status}${gStatus ? ` ${gStatus}` : ''}${reason ? ` ${reason}` : ''})` +
      `${message ? `: ${message}` : ''}`,
    );
  }
}
