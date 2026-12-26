import { isToolcallDecision } from '../lib/specialist-ids.js';
import type {
  ChatMessage,
  ChatCompletionResponse,
  ChatCompletionChunk,
  ChatToolCall,
  Platform,
} from '@freellmapi/shared/types.js';
import { BaseProvider, providerHttpError, readErrorBody, type CompletionOptions, type KeyValidationResult } from './base.js';
import { extendedBodyParams, resolveMaxTokens } from '../lib/sampling-params.js';
import { recordObservedReasoningEffort } from '../lib/attempt-trace.js';
import { rescueInlineToolCalls } from '../lib/tool-call-rescue.js';
import { extractThinkFromMessage } from '../lib/think-tags.js';
import { repairToolArguments, toolSchemaMap } from '../lib/tool-args.js';
import { invalidToolCallReasons, isToolArgumentValidationEnabled } from '../lib/tool-validate.js';
import { recordQuotaObservation, recordQuotaObservationsFromResponse, type QuotaObservationContext } from '../services/provider-quota.js';
import type { QuotaMetric } from '@freellmapi/shared/types.js';
import { providerTimeoutMs } from '../lib/provider-timeout.js';
import { isAbortLikeError } from '../lib/error-classify.js';
import { contentToString } from '../lib/content.js';
import { bearerAuthHeader, isAnonymousCredential } from '../lib/credential.js';
import { createHash } from 'node:crypto';

// Shared with the media/embeddings custom-endpoint paths; re-exported so
// existing imports keep working (#1331).
export { isAnonymousCredential } from '../lib/credential.js';

/** Hosts that ARE Moonshot's OpenAI-compatible API (api.moonshot.ai,
 * api.moonshot.cn, api.kimi.com and their subdomains). */
const MOONSHOT_HOST_SUFFIXES = ['moonshot.ai', 'moonshot.cn', 'kimi.com'];

/**
 * Whether a base URL points at Moonshot's own API. Moonshot documents an
 * assistant-message `partial: true` prefill flag that no other OpenAI-compatible
 * upstream understands, and there is no built-in moonshot platform — Kimi
 * models are otherwise served by Groq, Cloudflare, OpenRouter, Hugging Face,
 * Ollama, ... — so the flag is gated on the endpoint host, never on the model
 * id. Returns false for anything that does not parse as a URL. (#1038)
 */
export function isMoonshotEndpoint(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return MOONSHOT_HOST_SUFFIXES.some((d) => host === d || host.endsWith(`.${d}`));
}

/** Hosts that ARE OpenCode's Zen gateway (opencode.ai and subdomains — the Go
 * tier serves `https://opencode.ai/zen/go/v1`). */
const OPENCODE_HOST_SUFFIXES = ['opencode.ai'];

/**
 * Whether a base URL points at OpenCode's gateway. Since 2026-09-05 OpenCode Go
 * rejects every chat request that lacks `x-opencode-session` with a 400, while
 * `GET /models` answers without it — so a key passes the health check and then
 * silently fails over on every completion (#1639). Gated on the endpoint host,
 * the same way isMoonshotEndpoint gates the `partial` flag.
 */
export function isOpencodeEndpoint(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return OPENCODE_HOST_SUFFIXES.some((d) => host === d || host.endsWith(`.${d}`));
}

/** Hosts that ARE Nous Research's inference API (inference-api.nousresearch.com). */
const NOUS_HOST_SUFFIXES = ['nousresearch.com'];

/**
 * Whether a base URL points at Nous Research's inference API. Nous rejects every
 * chat completion that does not carry a `tags` array holding one `user=<tag>`
 * entry — no `tags` answers 400 "Additional info: missing tags", `[]` and
 * `["free"]` answer 400 "missing user tag", and an object answers 500 — and the
 * requirement is absent from its published OpenAPI spec. There is no `nous`
 * platform (it is reached as a `custom` endpoint, like every other
 * OpenAI-compatible host), so the field is gated on the endpoint host, the same
 * way isMoonshotEndpoint gates the `partial` flag. (#2598)
 */
export function isNousEndpoint(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return NOUS_HOST_SUFFIXES.some((d) => host === d || host.endsWith(`.${d}`));
}

/** Hosts that ARE Anthropic's own API. */
const ANTHROPIC_HOSTS = ['api.anthropic.com'];

/** The API version Anthropic's native routes require on every request. */
export const ANTHROPIC_API_VERSION = '2023-06-01';

/** Anthropic's `GET /v1/models` answers 20 models per page unless asked for
 *  more; 1000 is the documented maximum, far above its catalog size. */
export const ANTHROPIC_MODELS_PAGE_LIMIT = 1000;

/**
 * Whether a base URL points at Anthropic's own API. Anthropic serves an
 * OpenAI-compatible `/v1/chat/completions`, so a custom endpoint at
 * `https://api.anthropic.com/v1` chats fine, but `GET /v1/models` is a native
 * route that answers 400 "anthropic-version: header is required" without that
 * header. Health checks, model discovery and the scheduled custom-model sync
 * all read that route, so all three failed. Gated on the host, the same way
 * isOpencodeEndpoint gates its session header.
 */
export function isAnthropicEndpoint(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return ANTHROPIC_HOSTS.includes(host);
}

/**
 * A stable UUID derived from the credential: OpenCode asks for "any stable
 * UUID per conversation" on `x-opencode-session` and uses it to route, so the
 * header must not change between calls. The adapter never sees conversation
 * boundaries, so the key is the stablest identity available — one session id
 * per credential, deterministic across restarts, never persisted anywhere.
 */
function stableSessionUuid(apiKey: string): string {
  const hex = createHash('sha256').update(apiKey).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Some free-tier upstreams (notably Pollinations) answer HTTP 200 but put an
 * out-of-credits / top-up notice in the assistant message instead of returning
 * a 402. That reads as a successful completion, so the fallback loop never
 * rotates off the dead key (#pollinations-inband). Detect the notice so callers
 * can throw a payment-required error and fail over. Kept deliberately tight —
 * requires the credits phrase AND a top-up/quest/Pollinations marker — so a
 * genuine reply that merely discusses credits does not trip it.
 */
export function inBandCreditsError(text: string | null | undefined): string | null {
  if (!text) return null;
  const t = text.toLowerCase();
  const mentionsCredits = t.includes('enough credits') || t.includes('insufficient credit');
  if (!mentionsCredits) return null;
  const topUpMarker =
    t.includes('top up') || t.includes('top-up') ||
    t.includes('complete a quest') || t.includes('pollinations');
  if (!topUpMarker) return null;
  return text.trim().slice(0, 200);
}

/**
 * The retry options for a custom endpoint that answered 400 to a tool_choice
 * pinning one function. Some local servers (LM Studio 0.4.26) reject
 * {"type":"function","function":{"name":...}} but accept "required", and
 * "required" with the tool list narrowed to the pinned function asks for the
 * same call. Returns null when the request does not pin a function present in
 * tools, so a retry never changes what the client asked for. (#1548)
 */
function pinnedToolChoiceRetry(options?: CompletionOptions): CompletionOptions | null {
  const choice = options?.tool_choice;
  if (!choice || typeof choice === 'string') return null;
  const tools = options?.tools?.filter(t => t.function.name === choice.function.name);
  if (!tools?.length) return null;
  return { ...options, tools, tool_choice: 'required' };
}

/**
 * OpenAI reasoning model families (`gpt-5*`, `o1*`, `o3*`, `o4*`) reject
 * `max_tokens` on Chat Completions and require `max_completion_tokens` instead.
 * Inspects the final path segment so namespaced ids like `openai/gpt-5`,
 * `azure:openai/gpt-5.4-mini`, or `openai/o3-mini` match while non-reasoning
 * models (`gpt-4o`, `gpt-4.1`, `openai/gpt-oss-120b`, `olmo-2`) do not. (#2056)
 */
const MAX_COMPLETION_TOKENS_MODEL_RE = /^(?:gpt-5|o[134])(?:$|[-._:@])/;

export function usesMaxCompletionTokens(modelId: string): boolean {
  const leaf = modelId.trim().toLowerCase().split('/').pop() ?? '';
  return MAX_COMPLETION_TOKENS_MODEL_RE.test(leaf);
}

/**
 * Detect a 400 response where the upstream explicitly rejects `max_tokens` in
 * favour of `max_completion_tokens` (e.g. OpenAI / Azure gateways serving
 * reasoning models under a relabeled or deployment-specific model id). (#2056)
 */
export function isMaxTokensUnsupportedError(
  status: number,
  errBody: unknown,
  fallbackText = '',
): boolean {
  if (status !== 400) return false;
  const e = (errBody as { error?: { code?: unknown; param?: unknown; message?: unknown }; detail?: unknown; title?: unknown } | null)?.error;
  const code = typeof e?.code === 'string' ? e.code.toLowerCase() : '';
  const param = typeof e?.param === 'string' ? e.param.toLowerCase() : '';
  if (code === 'unsupported_parameter' && param === 'max_tokens') return true;
  const rawText = [
    typeof e?.message === 'string' ? e.message : '',
    typeof (errBody as { detail?: unknown } | null)?.detail === 'string' ? (errBody as { detail: string }).detail : '',
    typeof (errBody as { title?: unknown } | null)?.title === 'string' ? (errBody as { title: string }).title : '',
    fallbackText,
  ].join(' ').toLowerCase();
  return rawText.includes('max_tokens') && rawText.includes('max_completion_tokens');
}

/**
 * Detect a 400 where the upstream rejects a replayed assistant
 * `reasoning_content` as an unknown field. Groq answers `property
 * 'reasoning_content' is unsupported` (also when reached through a relay such
 * as SilvR, #2394), Cerebras the same with a `messages.N.assistant.` prefix,
 * and 1min.ai `Unrecognized key: "reasoning_content"` (#2315). A message that
 * asks for the field (DeepSeek-style "required") does not match.
 */
export function isReasoningReplayUnsupportedError(
  status: number,
  errBody: unknown,
  fallbackText = '',
): boolean {
  if (status !== 400) return false;
  const e = (errBody as { error?: { message?: unknown } } | null)?.error;
  const rawText = [typeof e?.message === 'string' ? e.message : '', fallbackText].join(' ').toLowerCase();
  return /reasoning_content'? is unsupported|unrecognized key:? "?reasoning_content/.test(rawText);
}

/** The messages with every assistant `reasoning_content` removed, or null when
 * none carries one (so a retry can never repeat). Does not mutate the input. */
function withoutReasoningReplay(messages: ChatMessage[]): ChatMessage[] | null {
  if (!messages.some(m => m.role === 'assistant' && m.reasoning_content !== undefined)) return null;
  return messages.map((m) => {
    if (m.role !== 'assistant' || m.reasoning_content === undefined) return m;
    const { reasoning_content: _reasoning, ...rest } = m;
    return rest;
  });
}

/**
 * Generic provider for platforms that use an OpenAI-compatible API.
 * Covers: Groq, Cerebras, NVIDIA NIM, Mistral, OpenRouter,
 * GitHub Models, Fireworks AI.
 */
/** A provider's key-info/quota endpoint (#1403): the GET URL and the JSON
 * field names carrying the limit and the remaining balance. Fields are looked
 * up first under a `data` wrapper (OpenRouter style), then at the top level.
 * `credits` are in the provider's own currency (OpenRouter USD, SiliconFlow
 * CNY); `notes` names it. Only a reading with a limit feeds routing headroom. */
export interface QuotaProbeSpec {
  url: string;
  metric: QuotaMetric;
  limitFields: string[];
  remainingFields: string[];
  notes?: string;
}

export class OpenAICompatProvider extends BaseProvider {
  readonly platform: Platform;
  readonly name: string;
  private readonly baseUrl: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly validateUrl?: string;
  /** Per-provider HTTP timeout override. OpenAI-compatible gateways often buffer
   * non-streaming responses until generation completes, and reasoning models can
   * take >15s before first byte. Default 60000. */
  private readonly timeoutMs: number;
  /** NVIDIA NIM models reject any request that permits parallel tool calls with
   * `400 This model only supports single tool-calls at once!`. When set, pin
   * parallel_tool_calls to false whenever tools are in play. See issue #255. */
  private readonly forceSingleToolCall: boolean;
  /** True only for a custom endpoint whose host is Moonshot's own API; see
   * isMoonshotEndpoint(). Gates the assistant `partial` prefill flag (#1038). */
  private readonly forwardsPartial: boolean;
  private readonly strictCustomMessages: boolean;
  /** Optional provider-reported quota endpoint (#1403). */
  private readonly quotaProbe?: QuotaProbeSpec;

  constructor(opts: {
    platform: Platform;
    name: string;
    baseUrl: string;
    extraHeaders?: Record<string, string>;
    validateUrl?: string;
    timeoutMs?: number;
    keyless?: boolean;
    forceSingleToolCall?: boolean;
    quotaProbe?: QuotaProbeSpec;
  }) {
    super();
    this.platform = opts.platform;
    this.name = opts.name;
    this.baseUrl = opts.baseUrl;
    this.extraHeaders = opts.extraHeaders ?? {};
    this.validateUrl = opts.validateUrl;
    // PROVIDER_TIMEOUT_<PLATFORM> wins over the registration default (#547).
    this.timeoutMs = providerTimeoutMs(opts.platform, opts.timeoutMs ?? 60_000);
    this.keyless = opts.keyless ?? false;
    this.forceSingleToolCall = opts.forceSingleToolCall ?? false;
    this.forwardsPartial = opts.platform === 'custom' && isMoonshotEndpoint(opts.baseUrl);
    // #2315: 1min.ai rejects replay fields. Other custom hosts (including
    // OpenCode Zen and DeepSeek) can require them on a tool follow-up.
    let host: string | undefined;
    try { host = new URL(opts.baseUrl).hostname; } catch { /* Invalid endpoints fail at dispatch. */ }
    this.strictCustomMessages = opts.platform === 'custom' && (host === '1min.ai' || host === 'api.1min.ai');
    this.quotaProbe = opts.quotaProbe;
  }

  override get apiBaseUrl(): string {
    return this.baseUrl;
  }

  /** Resolve the parallel_tool_calls flag to send upstream. For providers that
   * only accept single tool calls (NVIDIA NIM), force `false` whenever tools are
   * present so the model never tries to emit two at once and 400s; otherwise pass
   * the caller's value through unchanged. See issue #255. */
  private resolveParallelToolCalls(options?: CompletionOptions): boolean | undefined {
    if (this.forceSingleToolCall && options?.tools && options.tools.length > 0) return false;
    return options?.parallel_tool_calls;
  }

  /** Headers a catalog route needs beyond the bearer. Anthropic's native
   * `GET /models` rejects a request without `anthropic-version`, and its
   * documented auth header is `x-api-key`, so the same key goes there too.
   * Empty for every other endpoint. */
  private catalogHeaders(apiKey: string): Record<string, string> {
    if (!isAnthropicEndpoint(this.baseUrl)) return {};
    const headers: Record<string, string> = { 'anthropic-version': ANTHROPIC_API_VERSION };
    if (!isAnonymousCredential(apiKey)) headers['x-api-key'] = apiKey.trim();
    return headers;
  }

  /** Headers the endpoint requires beyond auth. OpenCode's gateway rejects chat
   * requests without `x-opencode-session` (#1639) — a stable UUID per
   * credential, since the adapter has no conversation boundary to key one on.
   * Empty for every other endpoint. */
  private sessionHeaders(apiKey: string): Record<string, string> {
    if (!isOpencodeEndpoint(this.baseUrl)) return {};
    return { 'x-opencode-session': stableSessionUuid(apiKey) };
  }

  /** Some providers (Groq especially) reject a model's tool call with a 400
   * `tool_use_failed` when the model emitted it as inline DIALECT TEXT
   * (`<function=NAME{...}</function>`, Hermes/Qwen XML, etc.) that the provider's
   * own parser couldn't convert — but they hand back the raw text in
   * `error.failed_generation`. Weaker tool models (e.g. groq llama-3.3-70b) hit
   * this constantly, dead-ending an agent's whole turn even though the call is
   * perfectly recoverable. Reuse the same inline-dialect rescue the proxy already
   * applies to streamed text: parse `failed_generation` into structured
   * tool_calls so the turn succeeds instead of failing over (or exhausting the
   * chain when every enabled tool model behaves the same way). See issue #264. */
  private rescueFailedGeneration(errBody: unknown, options?: CompletionOptions): ChatToolCall[] | null {
    const failed = (errBody as { error?: { failed_generation?: unknown } })?.error?.failed_generation;
    if (typeof failed !== 'string' || failed.length === 0) return null;
    const toolNames = new Set((options?.tools ?? []).map(t => t.function.name));
    if (toolNames.size === 0) return null;
    const rescue = rescueInlineToolCalls(failed, toolNames);
    if (!rescue.detected || !rescue.calls?.length) return null;
    const schemas = toolSchemaMap(options?.tools);
    const rescued = rescue.calls.map((c, i) => ({
      id: `call_rescued_${i + 1}`,
      type: 'function' as const,
      function: { name: c.name, arguments: repairToolArguments(c.arguments, schemas.get(c.name)) },
    }));
    // Opt-in schema verdict. A rescue that produces schema-invalid arguments
    // has turned the provider's 400 into a "success" the client cannot use, so
    // decline it instead: the original upstream error propagates and the loop
    // fails over exactly as it did before the rescue existed. Declining is the
    // right shape here rather than throwing our own error — we are inside the
    // provider's error path already.
    if (isToolArgumentValidationEnabled() && invalidToolCallReasons(rescued, schemas).length > 0) {
      return null;
    }
    return rescued;
  }

  /** Options for one retry of a custom endpoint's 400 to a pinned tool_choice,
   * or null when no retry applies. The retried request uses "required", so it
   * can never qualify for a second retry. See pinnedToolChoiceRetry (#1548). */
  private pinnedToolChoiceRetryFor(status: number, options?: CompletionOptions): CompletionOptions | null {
    if (this.platform !== 'custom' || status !== 400) return null;
    const retry = pinnedToolChoiceRetry(options);
    if (retry) console.log(`[${this.name}] 400 on a pinned tool_choice; retrying with "required" over the pinned tool (#1548)`);
    return retry;
  }

  /** Extract the useful text from an upstream error body. Most providers put it
   * at error.message, but NVIDIA NIM answers RFC7807-style ({"title": ...,
   * "detail": "Function id '...': DEGRADED function cannot be invoked"}) — the
   * old error.message-only read collapsed that to "Bad Request", so neither the
   * logs nor the error classifier could ever see the DEGRADED marker (#522).
   *
   * Nous answers at neither place: it puts the reason at the body's top level
   * ({"status":400,"message":"... Additional info: missing tags"}), so a body
   * that is not OpenAI-shaped still has to be read. Without it the whole class
   * of Nous request-shape rejections reached the operator as
   * "Nous API error 400: Bad Request" — the one string that says what to fix
   * was the one dropped (#2598). */
  private upstreamErrorText(errBody: unknown, res: Response): string {
    const e = errBody as { error?: { message?: unknown }; detail?: unknown; title?: unknown; message?: unknown; msg?: unknown };
    if (typeof e?.error?.message === 'string' && e.error.message) return e.error.message;
    if (typeof e?.detail === 'string' && e.detail) return e.detail;
    if (typeof e?.title === 'string' && e.title) return e.title;
    if (typeof e?.message === 'string' && e.message) return e.message;
    if (typeof e?.msg === 'string' && e.msg) return e.msg;
    return res.statusText;
  }

  /** Anonymous access sends NO Authorization header: keyless providers
   * (Kilo's anonymous free tier) holding the stored `no-key` sentinel, and
   * custom endpoints whose stored credential is the same sentinel with auth
   * off. Sending `Bearer no-key` upstream is never right — upstreams read it
   * as an invalid key. A REAL key saved on a keyless platform is used instead
   * of the anonymous path, and a real key on a custom endpoint still gets its
   * bearer (#1331): the presence of a credential decides at request time —
   * Kilo, OVH and AI Horde all accept both modes per their docs. */
  private authHeader(apiKey: string): Record<string, string> {
    return bearerAuthHeader(apiKey);
  }

  /** Body fields the endpoint requires for request attribution. Nous rejects any
   * chat completion without a `user=<tag>` entry in `tags` (#2598), so its free
   * models were a guaranteed 400 through this adapter. The tag is harmless where
   * the upstream ignores it. Empty for every other endpoint.
   *
   * Typed `unknown` rather than `string`: `tags` is an array, and `stop`/`tools`
   * in the same body are arrays too. */
  protected requestIdentity(_options?: CompletionOptions): Record<string, unknown> {
    if (!isNousEndpoint(this.baseUrl)) return {};
    return { tags: [`user=${process.env.NOUS_USER_TAG?.trim() || 'freellmapi'}`] };
  }

  /** Requesty's Leanstral route rejects greedy sampling when temperature=0.
   * Omitting that value and supplying a neutral top_p keeps the caller's intent
   * deterministic enough while using the provider's supported sampling path. */
  protected samplingForModel(modelId: string, options?: CompletionOptions): {
    temperature: number | undefined;
    topP: number | undefined;
  } {
    if (
      this.platform === 'requesty' &&
      modelId === 'mistral/leanstral-1-5' &&
      options?.temperature === 0
    ) {
      return { temperature: undefined, topP: options.top_p ?? 1 };
    }
    return { temperature: options?.temperature, topP: options?.top_p };
  }

  /**
   * OpenAI-compatible endpoints that are strict about unknown nested fields:
   * Mistral returns 422 for provider-private replay fields, Groq rejects
   * assistant `reasoning_content` with 400 (verified in production, #1070),
   * and Cerebras rejects it too — `property 'messages.N.assistant.
   * reasoning_content' is unsupported` (confirmed via vercel/ai#15042 and
   * opencode#26762, and by Cerebras' own docs, which use a `reasoning` field
   * instead). Other gateways ignore the fields, so keep the OpenAI wire
   * shape but strip our internal reasoning / thought-signature extensions
   * before sending to these platforms.
   */
  private static readonly STRICT_PLATFORMS = new Set(['mistral', 'groq', 'cerebras']);
  private messagesForPlatform(messages: ChatMessage[], modelId: string): ChatMessage[] {
    if (this.strictCustomMessages || OpenAICompatProvider.STRICT_PLATFORMS.has(this.platform)) {
      // Rebuild every message from a whitelist of keys, so `partial` and the
      // reasoning extensions never reach these platforms.
      return messages.map((m) => {
        if (m.role === 'assistant') {
          return {
            role: m.role,
            content: m.content,
            ...(m.name ? { name: m.name } : {}),
            ...(m.tool_calls && m.tool_calls.length > 0 ? {
              tool_calls: m.tool_calls.map((tc) => ({
                id: tc.id,
                type: tc.type,
                function: {
                  name: tc.function.name,
                  arguments: tc.function.arguments,
                },
              })),
            } : {}),
          };
        }
        if (m.role === 'tool') {
          return {
            role: m.role,
            content: m.content,
            ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
            ...(m.name ? { name: m.name } : {}),
          };
        }
        return {
          role: m.role,
          content: m.content,
          ...(m.name ? { name: m.name } : {}),
        };
      });
    }

    // Moonshot's assistant `partial` prefill flag only survives to the wire
    // when this provider IS Moonshot's own API (a custom endpoint on a
    // Moonshot/Kimi host). Every other OpenAI-compatible gateway — including
    // the ones that serve Kimi models, like Groq, Cloudflare or OpenRouter —
    // gets it stripped, since strict upstreams 400/422 on unknown message keys
    // and the rest would ignore it anyway. (#1038)
    const sanitized = this.forwardsPartial ? messages : messages.map((m) => {
      if (m.role === 'assistant' && m.partial !== undefined) {
        const { partial: _partial, ...rest } = m;
        return rest;
      }
      return m;
    });

    // Qwen3.8-Flash-Next accepts exactly one system message, and only at index
    // zero. Profiles can prepend a gateway system prompt to a client's own
    // system message, so coalesce every system instruction before dispatch
    // instead of letting an otherwise valid request fail upstream.
    if (this.platform === 'radeon' && modelId === 'Qwen3.8-Flash-Next') {
      const systems = sanitized.filter(m => m.role === 'system');
      if (systems.length === 1 && sanitized[0]?.role === 'system') return sanitized;
      const systemText = systems.map(m => contentToString(m.content)).filter(Boolean).join('\n\n');
      const rest = sanitized.filter(m => m.role !== 'system');
      return systemText ? [{ role: 'system', content: systemText }, ...rest] : rest;
    }

    return sanitized;
  }

  /** Build the output-token budget field for Chat Completions. Custom endpoints
   *  targeting OpenAI reasoning models (`gpt-5*`, `o1*`, `o3*`, `o4*`) send
   *  `max_completion_tokens` proactively, and any endpoint can flip to it on a
   *  reactive retry when the upstream rejects `max_tokens` (#2056). */
  private maxTokensFieldFor(
    modelId: string,
    options?: CompletionOptions,
    forceMaxCompletionTokens = false,
  ): { max_tokens: number } | { max_completion_tokens: number } | Record<string, never> {
    const maxTokens = resolveMaxTokens(this.platform, options?.max_tokens, options?.contextBudget);
    if (maxTokens === undefined) return {};
    if (this.platform === 'nutrient') return { max_completion_tokens: maxTokens };
    if (forceMaxCompletionTokens || (this.platform === 'custom' && usesMaxCompletionTokens(modelId))) {
      return { max_completion_tokens: maxTokens };
    }
    return { max_tokens: maxTokens };
  }

  async chatCompletion(
    apiKey: string,
    messages: ChatMessage[],
    modelId: string,
    options?: CompletionOptions,
    quotaContext?: QuotaObservationContext,
  ): Promise<ChatCompletionResponse> {
    if (isToolcallDecision(this.platform,modelId)) throw new Error('Use the decision endpoint for this model');
    return this.chatCompletionInternal(apiKey, messages, modelId, options, quotaContext, false);
  }

  private async chatCompletionInternal(
    apiKey: string,
    messages: ChatMessage[],
    modelId: string,
    options: CompletionOptions | undefined,
    quotaContext: QuotaObservationContext | undefined,
    forceMaxCompletionTokens: boolean,
  ): Promise<ChatCompletionResponse> {
    const sampling = this.samplingForModel(modelId, options);
    const maxTokensField = this.maxTokensFieldFor(modelId, options, forceMaxCompletionTokens);
    const requestBody: Record<string, unknown> = {
      model: modelId,
      messages: this.messagesForPlatform(messages, modelId),
      temperature: sampling.temperature,
      ...maxTokensField,
      top_p: sampling.topP,
      stop: options?.stop,
      tools: options?.tools,
      tool_choice: options?.tool_choice,
      parallel_tool_calls: this.resolveParallelToolCalls(options),
      ...extendedBodyParams(this.platform, options),
      ...this.requestIdentity(options),
      stream: false,
    };
    const requestedEffort = options?.requested_reasoning_effort ?? options?.reasoning_effort;
    const nestedEffort = (requestBody.reasoning as { effort?: unknown } | undefined)?.effort;
    const forwardedEffort = typeof requestBody.reasoning_effort === 'string'
      ? requestBody.reasoning_effort
      : typeof nestedEffort === 'string'
        ? nestedEffort
        : undefined;
    recordObservedReasoningEffort(requestedEffort, forwardedEffort);
    const res = await this.fetchWithTimeout(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        ...this.authHeader(apiKey),
        'Content-Type': 'application/json',
        ...this.sessionHeaders(apiKey),
        ...this.extraHeaders,
      },
      body: JSON.stringify(requestBody),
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
      const err = await readErrorBody(res);
      const rescued = this.rescueFailedGeneration(err, options);
      if (rescued) {
        console.log(`[${this.name}] Rescued ${rescued.length} inline tool call(s) from a ${res.status} tool_use_failed (#264)`);
        const out: ChatCompletionResponse = {
          id: `chatcmpl-rescued-${Date.now()}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: modelId,
          choices: [{ index: 0, message: { role: 'assistant', content: null as unknown as string, tool_calls: rescued }, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        };
        out._routed_via = { platform: this.platform, model: modelId };
        return out;
      }
      const errText = this.upstreamErrorText(err, res);
      if ('max_tokens' in maxTokensField && isMaxTokensUnsupportedError(res.status, err, errText)) {
        console.log(`[${this.name}] 400 on max_tokens; retrying with max_completion_tokens (#2056)`);
        return this.chatCompletionInternal(apiKey, messages, modelId, options, quotaContext, true);
      }
      const withoutReplay = isReasoningReplayUnsupportedError(res.status, err, errText) ? withoutReasoningReplay(messages) : null;
      if (withoutReplay) {
        console.log(`[${this.name}] 400 on replayed reasoning_content; retrying without it (#2394)`);
        return this.chatCompletionInternal(apiKey, withoutReplay, modelId, options, quotaContext, forceMaxCompletionTokens);
      }
      const retry = this.pinnedToolChoiceRetryFor(res.status, options);
      if (retry) return this.chatCompletionInternal(apiKey, messages, modelId, retry, quotaContext, forceMaxCompletionTokens);
      throw providerHttpError(res, `${this.name} API error ${res.status}: ${errText}`, err);
    }

    let data: ChatCompletionResponse;
    let parseErr: unknown;
    try {
      data = await res.json() as ChatCompletionResponse;
    } catch (err) {
      // An aborted body read (per-attempt deadline, client disconnect) is not
      // a malformed body — rethrow so it keeps its abort classification
      // instead of reading as a "non-OpenAI-compatible endpoint" below.
      if (isAbortLikeError(err)) throw err;
      parseErr = err;
      data = undefined as unknown as ChatCompletionResponse;
    }
    if (!data) {
      // A 200 whose body isn't a single JSON document. Two distinct causes:
      //   (1) base URL points at a non-OpenAI-compatible API (Ollama's native
      //       NDJSON /api endpoints, llama.cpp's non-/v1 server, etc., #189).
      //       Typical signals: Content-Type is application/x-ndjson or
      //       text/event-stream; parser sees a SECOND JSON object after the
      //       first one ends ("Unexpected non-whitespace character after JSON
      //       at position <n> (line <n> column <n>)") where <n> sits inside
      //       the whitespace between two valid JSON documents.
      //   (2) the upstream connection was cut short mid-response — most often
      //       Cloudflare's 600-second edge idle keepalive dropping a slow
      //       free-tier queue (Kilo provider, NVIDIA nemotron / Poolside
      //       Laguna models on Cloudflare-fronted upstreams). Signals: body
      //       ends inside a string or mid-token, parser sees
      //       "Unexpected end of JSON input"; Content-Type is application/json
      //       (CF proxies it transparently); latency_ms ≈ 600000.
      // Without this split every Cloudflare-truncated request was logged as
      // "endpoint is not OpenAI-compatible", which sent operators chasing a
      // base-URL config bug that doesn't exist (#430).
      const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
      const contentType = (res.headers?.get?.('content-type') ?? '').toLowerCase();
      const looksLikeNdjson = /ndjson|text\/event-stream|x-ndjson/.test(contentType);
      const looksLikeJson = /application\/json/.test(contentType);
      // Truncation = body parsed cleanly until mid-stream EOF/mid-token garbage.
      // Only attribute it to a CDN keepalive when the upstream claims to be
      // sending JSON (Content-Type: application/json). Without that hint,
      // the parser is more likely choking on NDJSON, native API output, or
      // HTML — all "wrong endpoint" cases. This is the safe default.
      const looksTruncated =
        /Unexpected end of JSON input/.test(msg) ||
        (/Unexpected non-whitespace character after JSON at position/.test(msg) && looksLikeJson && !looksLikeNdjson);
      if (looksTruncated) {
        throw new Error(
          `${this.name} returned 200 but the response body was truncated mid-stream ` +
          `(likely an idle-keepalive timeout at an upstream proxy or CDN, e.g. Cloudflare's ` +
          `600s edge limit). Retry, or switch to a faster model/upstream.`,
        );
      }
      throw new Error(
        `${this.name} returned 200 with a non-JSON body — the endpoint is not OpenAI-compatible. ` +
        `Check the base URL (for Ollama use http://host:11434/v1, for llama.cpp/vLLM/LM Studio the /v1 path).`,
      );
    }
    // A 200 that carries only an OpenAI-style error envelope (no choices) is a
    // failure, not an empty answer. cheapllm.shop does this when its queue is
    // full: it holds the connection, then answers 200 with
    // {"error":{"code":"overloaded"}}. Give it the status it would have had so
    // the fallback loop applies the right cooldown instead of an empty-completion streak.
    const inBodyError = inBandErrorEnvelope(data);
    if (inBodyError) {
      throw Object.assign(
        new Error(`${this.name} API error ${inBodyError.status}: ${inBodyError.message} (upstream returned 200 with an error body)`),
        { status: inBodyError.status, providerRejection: 'upstream' as const },
      );
    }
    normalizeChoices(data);
    // #pollinations-inband: a 200 whose body is really an out-of-credits notice
    // must fail over, not be returned as the answer. The "402 ... insufficient
    // credit" wording makes isPaymentRequiredError classify it as retryable and
    // bench the key with the day-long payment-required cooldown.
    const creditsNotice = inBandCreditsError(
      (data.choices ?? []).map(c => contentToString((c.message as ChatMessage)?.content)).join('\n'),
    );
    if (creditsNotice) {
      throw new Error(`${this.name} API error 402: insufficient credit (upstream returned 200 with an out-of-credits notice): ${creditsNotice}`);
    }
    data._routed_via = { platform: this.platform, model: modelId };
    return data;
  }

  async *streamChatCompletion(
    apiKey: string,
    messages: ChatMessage[],
    modelId: string,
    options?: CompletionOptions,
    quotaContext?: QuotaObservationContext,
  ): AsyncGenerator<ChatCompletionChunk> {
    if (isToolcallDecision(this.platform,modelId)) throw new Error('Use the decision endpoint for this model');
    yield* this.streamChatCompletionInternal(apiKey, messages, modelId, options, quotaContext, false);
  }

  private async *streamChatCompletionInternal(
    apiKey: string,
    messages: ChatMessage[],
    modelId: string,
    options: CompletionOptions | undefined,
    quotaContext: QuotaObservationContext | undefined,
    forceMaxCompletionTokens: boolean,
  ): AsyncGenerator<ChatCompletionChunk> {
    const sampling = this.samplingForModel(modelId, options);
    const maxTokensField = this.maxTokensFieldFor(modelId, options, forceMaxCompletionTokens);
    const requestBody: Record<string, unknown> = {
      model: modelId,
      messages: this.messagesForPlatform(messages, modelId),
      temperature: sampling.temperature,
      ...maxTokensField,
      top_p: sampling.topP,
      stop: options?.stop,
      tools: options?.tools,
      tool_choice: options?.tool_choice,
      parallel_tool_calls: this.resolveParallelToolCalls(options),
      ...extendedBodyParams(this.platform, options),
      ...this.requestIdentity(options),
      stream: true,
      stream_options: options?.stream_options,
    };
    const requestedEffort = options?.requested_reasoning_effort ?? options?.reasoning_effort;
    const nestedEffort = (requestBody.reasoning as { effort?: unknown } | undefined)?.effort;
    const forwardedEffort = typeof requestBody.reasoning_effort === 'string'
      ? requestBody.reasoning_effort
      : typeof nestedEffort === 'string'
        ? nestedEffort
        : undefined;
    recordObservedReasoningEffort(requestedEffort, forwardedEffort);
    const res = await this.fetchWithTimeout(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        ...this.authHeader(apiKey),
        'Content-Type': 'application/json',
        ...this.sessionHeaders(apiKey),
        ...this.extraHeaders,
      },
      body: JSON.stringify(requestBody),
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
      const err = await readErrorBody(res);
      const rescued = this.rescueFailedGeneration(err, options);
      if (rescued) {
        console.log(`[${this.name}] Rescued ${rescued.length} inline tool call(s) from a ${res.status} tool_use_failed (stream, #264)`);
        const base = { id: `chatcmpl-rescued-${Date.now()}`, object: 'chat.completion.chunk' as const, created: Math.floor(Date.now() / 1000), model: modelId };
        yield { ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] };
        yield { ...base, choices: [{ index: 0, delta: { tool_calls: rescued.map((c, i) => ({ index: i, ...c })) as unknown as ChatToolCall[] }, finish_reason: null }] };
        yield { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] };
        return;
      }
      const errText = this.upstreamErrorText(err, res);
      if ('max_tokens' in maxTokensField && isMaxTokensUnsupportedError(res.status, err, errText)) {
        console.log(`[${this.name}] 400 on max_tokens; retrying with max_completion_tokens (stream, #2056)`);
        yield* this.streamChatCompletionInternal(apiKey, messages, modelId, options, quotaContext, true);
        return;
      }
      const withoutReplay = isReasoningReplayUnsupportedError(res.status, err, errText) ? withoutReasoningReplay(messages) : null;
      if (withoutReplay) {
        console.log(`[${this.name}] 400 on replayed reasoning_content; retrying without it (stream, #2394)`);
        yield* this.streamChatCompletionInternal(apiKey, withoutReplay, modelId, options, quotaContext, forceMaxCompletionTokens);
        return;
      }
      const retry = this.pinnedToolChoiceRetryFor(res.status, options);
      if (retry) {
        yield* this.streamChatCompletionInternal(apiKey, messages, modelId, retry, quotaContext, forceMaxCompletionTokens);
        return;
      }
      throw providerHttpError(res, `${this.name} API error ${res.status}: ${errText}`, err);
    }

    // First-byte grace (#584): the same chat timeout that bounded the headers
    // also budgets the first stream read — NIM-style providers send SSE
    // headers instantly, then prefill long prompts for minutes.
    yield* this.guardInBandCreditsError(
      this.readSseStream(res, { firstByteTimeoutMs: options?.timeoutMs ?? this.timeoutMs }),
    );
  }

  /**
   * #pollinations-inband: wrap a chat stream so an in-band out-of-credits notice
   * (a 200 that streams the top-up message as content) fails over instead of
   * being shown as the answer. Only the FIRST content-bearing chunk is inspected
   * — a Pollinations credits notice arrives as a single canned message — so the
   * stream is otherwise byte-for-byte unchanged: reasoning/role chunks pass
   * straight through (first-token ttfb intact) and every chunk after the first
   * content one is untouched. Throwing on that first content chunk happens before
   * it reaches the proxy's commit point, so the fallback loop can still rotate.
   */
  private async *guardInBandCreditsError(
    src: AsyncGenerator<ChatCompletionChunk>,
  ): AsyncGenerator<ChatCompletionChunk> {
    let sawContent = false;
    for await (const chunk of src) {
      if (!sawContent) {
        const content = (chunk.choices ?? [])
          .map(c => (c.delta as { content?: unknown } | undefined)?.content)
          .filter((c): c is string => typeof c === 'string')
          .join('');
        if (content) {
          sawContent = true;
          const notice = inBandCreditsError(content);
          if (notice) {
            throw new Error(`${this.name} API error 402: insufficient credit (upstream streamed an out-of-credits notice): ${notice}`);
          }
        }
      }
      yield chunk;
    }
  }

  /** This provider's OpenAI-style model catalog URL. */
  get modelsUrl(): string {
    return `${this.baseUrl}/models`;
  }

  /**
   * GET a catalog-style endpoint with this provider's auth header, extra
   * headers, proxy routing, timeout policy and quota bookkeeping. Shared by
   * validateKey (which only reads the status) and custom-endpoint model
   * discovery (#488), which also reads the body — one place owns how we talk
   * to a provider's /models route.
   *
   * Note: transport errors (DNS / timeout / TLS) propagate to the caller.
   * health.ts catches them and marks status='error' WITHOUT incrementing the
   * consecutive-failure counter — only confirmed 401/403 disables a key.
   */
  protected fetchCatalogEndpoint(url: string, apiKey: string, quotaContext?: QuotaObservationContext): Promise<Response> {
    // 30s (not 10s): some upstreams return a large /v1/models catalog that
    // takes >10s from high-latency regions (e.g. NVIDIA NIM measured ~11.2s
    // from India). A 10s cap aborted those calls and health.ts marked a
    // perfectly good key status='error'. 30s aligns with chatCompletion's
    // own slow-upstream allowance and costs nothing for fast providers.
    return this.fetchWithTimeout(url, {
      method: 'GET',
      headers: {
        ...this.authHeader(apiKey),
        ...this.catalogHeaders(apiKey),
        ...this.extraHeaders,
      },
      // 'request' bounds: a catalog body that hangs mid-transfer must not
      // stall the health cycle past the deadline.
    }, 30000, { timeoutBounds: 'request' }).then(res => {
      recordQuotaObservationsFromResponse(res, {
        platform: this.platform,
        keyId: quotaContext?.keyId,
        providerAccountId: quotaContext?.providerAccountId,
        quotaPoolKey: quotaContext?.quotaPoolKey,
        endpoint: 'models',
      });
      return res;
    });
  }

  /** The raw `${baseUrl}/models` response, body unread. Used by custom-endpoint
   *  model discovery (#488); unlike validateKey it always hits /models, never a
   *  provider-specific validateUrl, because the caller wants the catalog. */
  fetchModelCatalog(apiKey: string, quotaContext?: QuotaObservationContext): Promise<Response> {
    // Anthropic pages its catalog; ask for one page that holds all of it.
    // modelsUrl itself stays bare, since callers strip `/models` off it.
    const url = isAnthropicEndpoint(this.baseUrl)
      ? `${this.modelsUrl}?limit=${ANTHROPIC_MODELS_PAGE_LIMIT}`
      : this.modelsUrl;
    return this.fetchCatalogEndpoint(url, apiKey, quotaContext);
  }

  async validateKey(apiKey: string, quotaContext?: QuotaObservationContext): Promise<KeyValidationResult> {
    const res = await this.fetchCatalogEndpoint(this.validateUrl ?? this.modelsUrl, apiKey, quotaContext);
    // An OpenAI-compatible /models answers JSON. A 200 with anything else is a
    // shut-down or parked service, not a working key: retired GitHub Models
    // answered every path with 200 "OK" in plain text and every key looked
    // healthy (#1557). Thrown, so health records an error without counting it
    // toward auto-disable. Provider-specific validate URLs keep their own shape.
    if (res.ok && !this.validateUrl && typeof res.text === 'function') {
      const text = await res.text().catch(() => '');
      try {
        JSON.parse(text);
      } catch {
        throw providerHttpError(res, `${this.name} /models did not answer JSON (got ${JSON.stringify(text.trim().slice(0, 40))}); the service may be retired or down`);
      }
      return true;
    }
    return this.validationResult(res);
  }

  /**
   * Provider-reported balance via the registered quotaProbe endpoint (#1403).
   * GETs the key-info URL (e.g. OpenRouter's `GET /api/v1/key`), pulls the
   * limit/remaining numbers out of the JSON (checking the `data` wrapper and
   * the top level), and records them as a `source: 'quota_api'` observation.
   * Never throws: a quota probe that fails says nothing about the key, and
   * the caller's health verdict must stay about the key.
   */
  get hasQuotaProbe(): boolean {
    return this.quotaProbe !== undefined;
  }

  async fetchQuota(apiKey: string, quotaContext?: QuotaObservationContext): Promise<boolean> {
    const spec = this.quotaProbe;
    if (!spec) return false;
    try {
      const res = await this.fetchWithTimeout(spec.url, {
        method: 'GET',
        headers: {
          ...this.authHeader(apiKey),
          ...this.extraHeaders,
        },
      }, 10_000, { timeoutBounds: 'request' });
      if (!res.ok) return false;
      const body: any = await res.json().catch(() => null);
      const scope = (body && typeof body === 'object' && body.data && typeof body.data === 'object')
        ? [body.data, body]
        : [body];
      const pick = (fields: string[]): number | null => {
        for (const obj of scope) {
          if (!obj || typeof obj !== 'object') continue;
          for (const f of fields) {
            const v = (obj as Record<string, unknown>)[f];
            if (typeof v === 'number' && Number.isFinite(v)) return v;
            // Some providers serialize balances as strings ("88.88", SiliconFlow
            // /v1/user/info). Accept a numeric string; "", null and prose never
            // parse to a finite number.
            if (typeof v === 'string' && v.trim() !== '') {
              const n = Number(v);
              if (Number.isFinite(n)) return n;
            }
          }
        }
        return null;
      };
      const limit = pick(spec.limitFields);
      const remaining = pick(spec.remainingFields);
      if (limit === null && remaining === null) return false;
      const record = recordQuotaObservation({
        platform: this.platform,
        keyId: quotaContext?.keyId,
        providerAccountId: quotaContext?.providerAccountId,
        quotaPoolKey: quotaContext?.quotaPoolKey,
        endpoint: 'quota_api',
        metric: spec.metric,
        limit,
        remaining,
        resetStrategy: 'provider_reported',
        source: 'quota_api',
        statusCode: res.status,
        notes: spec.notes ?? null,
      });
      return record !== null;
    } catch {
      // Transport/parse failure: inconclusive, never a key verdict (#1403).
      return false;
    }
  }
}

/**
 * Some providers (Z.ai glm-4.5-flash, Cloudflare DeepSeek-R1-distill, others)
 * return reasoning models' actual answer in `message.reasoning_content` with
 * `message.content === ""`. Fold reasoning_content into content so OpenAI-
 * compatible clients see a non-empty assistant message.
 *
 * Other providers (Mistral magistral-medium) return `message.content` as an
 * array of text segments instead of a string. Flatten to string.
 */
/** An error envelope returned with HTTP 200 and no choices, mapped to the
 *  status the upstream should have sent. Exported for tests. */
export function inBandErrorEnvelope(data: unknown): { status: number; message: string } | null {
  const d = data as { choices?: unknown; error?: { message?: unknown; code?: unknown; type?: unknown } } | null;
  if (!d || typeof d !== 'object') return null;
  if (Array.isArray(d.choices) && d.choices.length > 0) return null;
  const e = d.error;
  if (!e || typeof e !== 'object' || typeof e.message !== 'string' || !e.message) return null;
  const tag = `${String(e.code ?? '')} ${String(e.type ?? '')}`.toLowerCase();
  const status = /overload|busy|capacity|unavailable/.test(tag) ? 503
    : /rate_limit|too_many/.test(tag) ? 429
    : 502;
  return { status, message: e.message };
}

function normalizeChoices(data: ChatCompletionResponse): void {
  for (const choice of data.choices ?? []) {
    const msg = choice.message as ChatMessage & {
      reasoning_content?: string;
      reasoning?: string;
      content: unknown;
    };
    // Flatten array content (Mistral magistral) → join text segments.
    if (Array.isArray(msg.content)) {
      msg.content = (msg.content as Array<{ text?: string; type?: string }>)
        .map(seg => (typeof seg === 'string' ? seg : (seg.text ?? '')))
        .join('');
    }
    // Inline `<think>…</think>` extraction (DeepSeek-style) BEFORE the fold
    // below: a leading think block moves out of content into
    // reasoning_content. Runs before the fold so a think-only message (no
    // answer after the block) still folds back into content and is never
    // returned as an empty assistant message (except when cut off by length).
    extractThinkFromMessage(msg);
    // Fold reasoning into content if content is empty AND there are no
    // tool_calls. With tool_calls present, content=null is the correct OpenAI
    // shape; folding reasoning would confuse clients that branch on content.
    // Field naming varies by provider: Z.ai uses `reasoning_content`, Ollama
    // uses `reasoning`. Prefer `reasoning_content` when both are set.
    // Not on finish_reason 'length': the budget ran out mid-thought, so the
    // reasoning is a cut-off thinking trace, not an answer. Content stays
    // empty and the route fails the turn over to another model (#2519).
    const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
    if (!hasToolCalls && choice.finish_reason !== 'length' && (msg.content === '' || msg.content == null)) {
      const fold = (typeof msg.reasoning_content === 'string' && msg.reasoning_content.length > 0)
        ? msg.reasoning_content
        : (typeof msg.reasoning === 'string' && msg.reasoning.length > 0 ? msg.reasoning : null);
      if (fold !== null) msg.content = fold;
    }
  }
}
