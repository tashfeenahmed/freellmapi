import { checkSixtyDbPlan, SIXTY_DB_URL, SixtyDbError } from '../providers/sixtydb.js';
import { nyckelCredentials } from '../providers/cloudinary-nyckel.js';
import { reserveMonthlyCalls } from './specialist-allowance.js';
import { getDb } from '../db/index.js';
import { endpoints, megaRankId, parseMegaRanks } from '../providers/daily-gateways.js';
import { PineconeError, pineconeRerank } from '../providers/pinecone.js';
import { isToolcallDecision } from '../lib/specialist-ids.js';
import { NAGAAI_BASE_URL } from '../providers/nagaai.js';
import { BEATAPI_BASE_URL } from '../providers/beatapi.js';
import { APINEX_BASE_URL } from '../providers/apinex.js';
import { BLOCKRUN_BASE_URL } from '../providers/blockrun.js';
import { ELECTRONHUB_BASE_URL } from '../providers/electronhub.js';
import { SILVR_BASE_URL } from '../providers/silvr.js';
import { tanodLabels, tanodStatus } from '../providers/tanod.js';
import { parseRetryAfterMs, parseStatedRetryMs } from '../providers/base.js';
import { RetryHintTracker } from '../lib/retry-hint.js';
import { getClientContext } from '../lib/client-context.js';
import { proxyFetch } from '../lib/proxy.js';
import { recordMonthlyUsage, secondsUntilNextMonth } from './key-budget.js';
import { noteBudgetAlerts } from './budget-alerts.js';
import { reserveProviderCredential, type ReservedProviderCredential } from './provider-credential.js';
import { meterCloudflare, roughTokens, type CloudflareNeuronCapError } from './cloudflare-neurons.js';
import { isOnCooldown, setCooldown } from './ratelimit.js';
import { markKeyHealthyFromRequest } from './health.js';

// Decision models over the key pool.
//
// A decision model answers typed questions about a piece of state instead of
// generating text: pick one option (choice), yes/no (noul) or a rating on a
// rubric (score), each with probabilities and a confidence. They speak the
// "System One" request shape: { state, questions: { id: { type, instructions,
// criteria } } }.
//
// Decision models are media_models rows with modality = 'decision', maintained
// only by the catalog's `decisionModels` registry (see catalog-sync). They ride
// on keys the user already has for the hosting platform (Cloudflare Workers AI,
// OpenRouter), so there is no separate key to add. They are exposed on
// POST /v1/decisions and are NOT used by the chat router: routing never
// consults them.
//
// Routing within decisions: the requested model, or every enabled decision
// model in priority order for 'auto', then every healthy enabled key of that
// model's platform. A rate-limited or rejected key cools down for that model
// and the chain moves on. Every attempt is logged to decision_requests.

export const DECISION_MODALITY = 'decision';

const FETCH_TIMEOUT_MS = 30_000;
const RATE_LIMIT_COOLDOWN_MS = 60_000;
const BAD_KEY_COOLDOWN_MS = 60 * 60_000;
const NO_CREDIT_COOLDOWN_MS = 12 * 60 * 60_000;
const ESTIMATED_TOKENS = 500;

export const DECISION_QUESTION_TYPES = ['choice', 'noul', 'score'] as const;
export type DecisionQuestionType = (typeof DECISION_QUESTION_TYPES)[number];

export interface DecisionQuestion {
  type: DecisionQuestionType;
  instructions: unknown;
  criteria?: unknown;
}

export interface DecisionRequest {
  state: unknown;
  questions: Record<string, DecisionQuestion>;
}

export interface ExtractionRequest {
  state: string;
  fields: Record<string, { type: 'text' | 'number'; instructions?: string; decimals?: number; unit?: string }>;
  questions?: never;
}

export const CLAIRIC_MODEL = '@cf/cloudflare/clairic';
export const isClairic = (id?: string) => id === CLAIRIC_MODEL || id === CLAIRIC_MODEL + '-flash';

export interface DecisionResponse {
  /** The decision model that answered (its catalog id). */
  model: string;
  provider: string;
  answers: Record<string, unknown>;
  usage: { input_tokens: number; output_tokens: number };
  modelVersion?: string;
  truncated?: boolean;
}

export class DecisionError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
    public retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'DecisionError';
  }
}

export interface DecisionOptions {
  /** A decision model id, or 'auto' / undefined for the first one that works. */
  model?: string;
  /** Pin one row of the decision registry (the dashboard's per-card Test). Two
   *  rows can share a model id — a custom relay next to its catalog entry — and
   *  `model` would try both, so a test could pass on a row nobody clicked. */
  rowId?: number;
  signal?: AbortSignal;
  /** Overrides the request-scoped client agent (tests, internal callers). */
  clientAgent?: string | null;
  /** With 'auto', leave these platforms out of the chain. Decision routing
   *  (#1354) asks once per chat turn, which BeatAPI's free 1 request/minute
   *  cannot keep up with. A pinned model is never skipped. */
  skipPlatforms?: ReadonlySet<string>;
}

interface DecisionModelRow {
  id: number;
  platform: string;
  model_id: string;
  display_name: string;
  priority: number;
  enabled: number;
  quota_label: string;
  meta_json: string | null;
  /** The endpoint key a custom row is bound to; null for catalog rows, which
   *  draw from any healthy key of their platform. */
  key_id: number | null;
  /** Custom rows only: the wire format of the endpoint (#2148). NULL means
   *  'decide', the only format before the column existed. */
  decision_format: string | null;
}

interface DecisionModelMeta {
  contextWindow?: number;
  premiumSince?: string;
}

function parseMeta(raw: string | null): DecisionModelMeta {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as DecisionModelMeta;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function allDecisionRows(): DecisionModelRow[] {
  return getDb()
    .prepare(`SELECT id, platform, model_id, display_name, priority, enabled, quota_label, meta_json, key_id, decision_format
                FROM media_models WHERE modality = ? ORDER BY priority, id`)
    .all(DECISION_MODALITY) as DecisionModelRow[];
}

// ── Adapters ────────────────────────────────────────────────────────────────

interface AdapterResult {
  answers: Record<string, unknown>;
  usage: { input_tokens: number; output_tokens: number };
  modelVersion?: string;
  truncated?: boolean;
}

/** `decisionFormat` is the row's stored format; only the custom adapter reads it. */
type Adapter = (cred: ReservedProviderCredential, modelId: string, body: DecisionRequest, signal?: AbortSignal, decisionFormat?: string | null) => Promise<AdapterResult>;

// ── Custom endpoint formats (#2148) ─────────────────────────────────────────
//
// 'decide'    - POST {base_url}/decide, { model, prompt, choices, context } in,
//               { decision, confidence, reasoning } out, one call per question.
//               The original custom contract (#1777) and the default.
// 'systemone' - POST {base_url}/systemone, { model, state, questions } in,
//               { answers: { <id>: typed answer }, usage } out, all questions
//               in one call. The shape FreeLLMAPI serves on /v1/systemone and
//               llama.cpp, Ollama and LM Studio document for decision models.
export const CUSTOM_DECISION_FORMATS = ['decide', 'systemone'] as const;
export type CustomDecisionFormat = (typeof CUSTOM_DECISION_FORMATS)[number];

/** A stored format; NULL and unknown values read as 'decide'. */
export function customDecisionFormatOf(raw: string | null | undefined): CustomDecisionFormat {
  return raw === 'systemone' ? 'systemone' : 'decide';
}

/** Error code of a custom endpoint that answered, but not in its format. */
export const DECISION_FORMAT_MISMATCH = 'decision_format_mismatch';

const FORMAT_LABEL: Record<CustomDecisionFormat, string> = { decide: '/decide', systemone: 'System One' };

/** What a user can act on when the endpoint answered something that is not a
 *  decision in the configured format. Servers that do not know a route can
 *  still answer HTTP 200 (LM Studio logs "Unexpected endpoint or method ...
 *  Returning 200 anyway"), so a 200 alone proves nothing. */
function formatMismatch(format: CustomDecisionFormat, got: unknown): DecisionError {
  const other: CustomDecisionFormat = format === 'decide' ? 'systemone' : 'decide';
  let sample = '';
  try {
    sample = typeof got === 'string' ? got : JSON.stringify(got) ?? '';
  } catch { /* leave it empty */ }
  sample = sample.trim().slice(0, 120);
  return new DecisionError(
    `custom decision endpoint did not answer in the ${FORMAT_LABEL[format]} format` +
      (sample ? ` (got ${sample})` : '') +
      `. Check the base URL, or set the endpoint's format to ${FORMAT_LABEL[other]}.`,
    502,
    DECISION_FORMAT_MISMATCH,
  );
}

/** upstream() for a custom endpoint: a 404 or 405 means the route is not
 *  there, and a body that is not JSON is not a decision either; both have the
 *  same fix as a wrong body. */
async function customUpstream(format: CustomDecisionFormat, url: string, init: RequestInit, signal?: AbortSignal): Promise<unknown> {
  try {
    return await upstream(url, 'custom', init, signal);
  } catch (e) {
    if (e instanceof DecisionError && (e.status === 404 || e.status === 405)) throw formatMismatch(format, e.message);
    if (e instanceof SyntaxError) throw formatMismatch(format, 'a body that is not JSON');
    throw e;
  }
}

/** A back-off stated inside an error body: JSON first (RetryInfo-shaped), the
 *  raw text as prose otherwise. Mirrors buildUpstreamError in providers/base.ts. */
function statedBodyRetryMs(text: string): number | undefined {
  try {
    return parseStatedRetryMs(JSON.parse(text));
  } catch {
    return parseStatedRetryMs(text);
  }
}

async function upstream(url: string, platform: string, init: RequestInit, signal?: AbortSignal): Promise<unknown> {
  const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const res = await proxyFetch(
    url,
    { ...init, signal: signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal },
    platform,
    'decision',
    FETCH_TIMEOUT_MS,
  );
  if (!res.ok) {
    if (platform === '60db' || platform === 'electronhub') {
      await res.body?.cancel();
      throw new DecisionError(platform + ' decision failed (' + res.status + ')', res.status, undefined, parseRetryAfterMs(res.headers.get('retry-after')));
    }
    if (platform === 'nyckel' || platform === 'apiverve') {
      await res.body?.cancel();
      throw new DecisionError((platform === 'nyckel' ? 'Nyckel' : 'APIVerve') + ' request failed (' + res.status + ')', res.status, undefined, parseRetryAfterMs(res.headers.get('retry-after')));
    }
    if (platform === 'silvr' || platform === 'nutrient') {
      await res.body?.cancel();
      throw new DecisionError(`${platform === 'silvr' ? 'SilvR' : 'Nutrient'} decision request failed (${res.status})`, res.status, undefined, parseRetryAfterMs(res.headers.get('retry-after')));
    }
    const text = await res.text().catch(() => '');
    // Same rule as the chat path (providers/base.ts buildUpstreamError): a
    // header Retry-After wins, then a back-off stated in the error BODY
    // (Gemini RetryInfo, prose "try again in 45 seconds"). Dropping the body
    // hint demotes an exact promise to the 60s heuristic and to no hint.
    throw new DecisionError(
      `${platform} ${res.status}: ${text.slice(0, 200)}`,
      res.status,
      undefined,
      parseRetryAfterMs(res.headers?.get('retry-after') ?? null) ?? statedBodyRetryMs(text),
    );
  }
  return res.json();
}

function capAsDecisionError(e: CloudflareNeuronCapError): DecisionError {
  return new DecisionError(e.message, 429, 'quota_exceeded', e.retryAfterSec * 1000);
}

function usageOf(raw: unknown): AdapterResult['usage'] {
  const u = (raw ?? {}) as { input_tokens?: unknown; output_tokens?: unknown };
  return {
    input_tokens: typeof u.input_tokens === 'number' ? u.input_tokens : 0,
    output_tokens: typeof u.output_tokens === 'number' ? u.output_tokens : 0,
  };
}

function answersOf(raw: unknown, platform: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DecisionError(`${platform} returned no answers`, 502);
  }
  return raw as Record<string, unknown>;
}

/** Cloudflare Workers AI keys are stored as "account_id:api_token". */
function cloudflareKey(key: string): { accountId: string; token: string } {
  const sep = key.indexOf(':');
  if (sep === -1) throw new DecisionError('Cloudflare key must be in format "account_id:api_token"', 401);
  return { accountId: key.slice(0, sep), token: key.slice(sep + 1) };
}

// The provider selects a tool. Never execute it, or invent probabilities that
// the model did not report. Other question shapes belong to System One routes.
function toolcallAdapter(platform: 'kilo' | 'openrouter' | 'nagaai'): Adapter {
  return async (cred, model, body, signal) => {
    const entries = Object.entries(body.questions);
    if (!isToolcallDecision(platform,model) || typeof body.state !== 'string' || entries.length !== 1)
      throw new DecisionError('Toolcall requires text and a single choice question',400);
    const [id,q] = entries[0]!;
    if (q.type !== 'choice' || typeof q.instructions !== 'string' || !q.criteria || typeof q.criteria !== 'object' || Array.isArray(q.criteria))
      throw new DecisionError('Toolcall requires named choice criteria',400);
    const options = Object.entries(q.criteria);
    if (options.length<2 || options.length>32 || options.some(([k,v])=>!k || k.length>128 || (v!=null && typeof v!=='string')))
      throw new DecisionError('Toolcall requires 2–32 named text choices',400);
    const choices=options.map(([label,description],i)=>({label,name:'option_'+i,description:description ? label+': '+description : label}));
    const tools=choices.map(c=>({type:'function',function:{name:c.name,description:c.description,parameters:{type:'object',properties:{},additionalProperties:false}}}));
    const or=platform==='openrouter';
    const endpoint = or ? 'https://openrouter.ai/api/v1' : platform === 'nagaai' ? NAGAAI_BASE_URL : 'https://api.kilo.ai/api/gateway/v1';
    const j=await upstream(endpoint+'/chat/completions',platform,{
      method:'POST',redirect:'error',headers:{'Content-Type':'application/json',...(platform !== 'kilo'?{Authorization:'Bearer '+cred.key}:{})},
      body:JSON.stringify({model,tools,tool_choice:'required',messages:[{role:'user',content:q.instructions+'\n'+body.state}],...(or?{provider:{max_price:{prompt:0,completion:0}}}:{})}),
    },signal) as {model?:string;error?:unknown;choices?:{message?:{tool_calls?:{type?:string;function?:{name?:string;arguments?:string}}[]}}[];usage?:{cost?:number;prompt_tokens?:number;completion_tokens?:number}};
    const calls=j.choices?.[0]?.message?.tool_calls,call=calls?.[0],selected=choices.find(c=>c.name===call?.function?.name);
    if (j.error || ![model,model.replace(/:free$/,'')].includes(j.model??'') || (j.usage?.cost??0)!==0 || calls?.length!==1 || !selected || call?.type!=='function')
      throw new DecisionError('Invalid zero-price tool selection',502);
    return {answers:{[id]:{type:'choice',choice:selected.label}},usage:usageOf({input_tokens:j.usage?.prompt_tokens,output_tokens:j.usage?.completion_tokens})};
  };
}
function sentimentQuestion(body: DecisionRequest, name: string) {
  const entries = Object.entries(body.questions);
  const [id, q] = entries[0] ?? [];
  const labels = ['positive', 'negative', 'neutral'];
  if (typeof body.state !== 'string' || !body.state.trim() ||
      entries.length !== 1 || !id || q?.type !== 'choice' || q.instructions !== 'Classify sentiment' ||
      !q.criteria || typeof q.criteria !== 'object' || Array.isArray(q.criteria) ||
      Object.keys(q.criteria).length !== 3 || !Object.entries(q.criteria).every(([k,v]) => labels.includes(k) && v === null)) {
    throw new DecisionError(name + ' accepts text and one choice: "Classify sentiment" with positive, negative and neutral set to null', 400);
  }
  return { id, labels, text: body.state };
}

const EH_MODERATION = 'omni-moderation-2024-09-26';
const EH_GUARD = 'llama-guard-4-12b';
export function isElectronHubModeration(platform: string, model: string) {
  return platform === 'electronhub' && (model === EH_MODERATION || model === EH_GUARD);
}
const isModeration = (row: DecisionModelRow) => isElectronHubModeration(row.platform, row.model_id);

// Llama Guard uses chat transport, but accepts only a user turn to classify.
// Never turn truncated output, a proxy error or a different model into a verdict.
async function guardDecision(key: string, text: string, id: string, signal?: AbortSignal): Promise<AdapterResult> {
  const result = await upstream(`${ELECTRONHUB_BASE_URL}/chat/completions`, 'electronhub', {
    method: 'POST', redirect: 'error',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: EH_GUARD, stream: false, max_tokens: 48, messages: [{ role: 'user', content: text }] }),
  }, signal) as {
    error?: unknown; model?: string; usage?: { prompt_tokens?: number; completion_tokens?: number };
    choices?: { finish_reason?: string; message?: { content?: unknown } }[];
  };
  const choice = result?.choices?.[0];
  const content = choice?.message?.content;
  const label = typeof content === 'string' ? content.trim() : '';
  if (result?.error || result?.model !== EH_GUARD || !Array.isArray(result.choices) || result.choices.length !== 1 ||
      choice?.finish_reason !== 'stop' || !/^(?:safe|unsafe(?:\s+S\d+(?:,\s*S\d+)*)?)$/i.test(label)) {
    throw new DecisionError('Invalid ElectronHub text safety response', 502);
  }
  return {
    answers: { [id]: { type: 'choice', choice: /^unsafe/i.test(label) ? 'flagged' : 'unflagged' } },
    usage: usageOf({ input_tokens: result.usage?.prompt_tokens, output_tokens: result.usage?.completion_tokens }),
  };
}

const ADAPTERS: Record<string, Adapter> = {
  electronhub: async (cred, model, body, signal) => {
    if (isElectronHubModeration('electronhub', model)) {
      const entries = Object.entries(body.questions);
      const [id, question] = entries[0] ?? [];
      const criteria = question?.criteria;
      if (typeof body.state !== 'string' || !body.state.trim() || !id || entries.length !== 1 ||
          question?.type !== 'choice' || question.instructions !== 'Moderate text' ||
          !criteria || typeof criteria !== 'object' || Array.isArray(criteria) ||
          Object.keys(criteria).length !== 2 || !Object.entries(criteria).every(([k,v]) => ['flagged', 'unflagged'].includes(k) && v === null)) {
        throw new DecisionError('Send text and one "Moderate text" choice with flagged and unflagged set to null', 400);
      }
      if (model === EH_GUARD) return guardDecision(cred.key, body.state, id, signal);
      const result = await upstream(`${ELECTRONHUB_BASE_URL}/moderations`, 'electronhub', {
        method: 'POST', redirect: 'error',
        headers: { Authorization: `Bearer ${cred.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input: body.state }),
      }, signal) as { error?: unknown; model?: string; results?: {flagged?: boolean}[] };
      if (result?.error || result?.model !== model || !Array.isArray(result.results) || result.results.length !== 1 ||
          typeof result.results[0]?.flagged !== 'boolean') throw new DecisionError('Invalid ElectronHub moderation response', 502);
      return { answers: { [id]: { type: 'choice', choice: result.results[0].flagged ? 'flagged' : 'unflagged' } }, usage: usageOf(null) };
    }
    if (model !== 'jev') throw new DecisionError('Unsupported ElectronHub decision model', 400);
    const json = await upstream(`${ELECTRONHUB_BASE_URL}/decisions`, 'electronhub', {
      method: 'POST', redirect: 'error',
      headers: { Authorization: `Bearer ${cred.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, state: body.state, questions: body.questions }),
    }, signal);
    return checkedDecisionResult(json, 'electronhub', model, body);
  },
  '60db': async (cred, modelId, body, signal) => {
    if (modelId !== '60db-judge-model-v1') throw new DecisionError('Unsupported 60db decision model', 400);
    try { await checkSixtyDbPlan(cred.key, signal); }
    catch (e) {
      if (e instanceof SixtyDbError) throw new DecisionError(e.message, e.status);
      throw e;
    }
    const result = await upstream(SIXTY_DB_URL + '/v1/systemone', '60db', {
      method: 'POST', redirect: 'error',
      headers: { Authorization: 'Bearer ' + cred.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId, state: body.state, questions: body.questions }),
    }, signal);
    return checkedDecisionResult(result, '60db', modelId, body);
  },
  apiverve: async (cred, modelId, body, signal) => {
    if (modelId !== 'sentimentanalysis') throw new DecisionError('Unsupported APIVerve decision', 400);
    const { id, text } = sentimentQuestion(body, 'APIVerve');
    const result = await upstream('https://api.apiverve.com/v1/sentimentanalysis', 'apiverve', {
      method: 'POST', redirect: 'error',
      headers: { 'X-API-Key': cred.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    }, signal) as { status?: string; error?: unknown; data?: { sentiment?: number; isNegative?: boolean; isPositive?: boolean } };
    const score = result?.data?.sentiment;
    if (result?.status !== 'ok' || result.error || typeof score !== 'number' || !Number.isFinite(score) ||
        result.data?.isPositive !== (score > 0) || result.data?.isNegative !== (score < 0)) {
      throw new DecisionError('Invalid APIVerve sentiment response', 502);
    }
    // Polarity is not a calibrated probability. Do not invent a confidence.
    const choice = score > 0 ? 'positive' : score < 0 ? 'negative' : 'neutral';
    return { answers: { [id]: { type: 'choice', choice } }, usage: { input_tokens: 0, output_tokens: 0 } };
  },
  nyckel: async (cred, modelId, body, signal) => {
    if (modelId !== 'text-sentiment-analyzer') throw new DecisionError('Unsupported Nyckel decision', 400);
    const { id, labels } = sentimentQuestion(body, 'Nyckel');
    const auth = nyckelCredentials(cred.key);
    if (!auth) throw new DecisionError('Invalid Nyckel credential format', 401);
    const { client_id, client_secret, functionId } = auth;
    const token = await upstream('https://www.nyckel.com/connect/token', 'nyckel', {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id, client_secret, grant_type: 'client_credentials' }).toString(),
    }, signal) as { access_token?: string };
    if (typeof token?.access_token !== 'string' || !token.access_token) throw new DecisionError('Nyckel authentication failed', 401);
    if (!reserveMonthlyCalls('nyckel', client_id, 1)) throw new DecisionError('Nyckel local monthly allowance exhausted', 429);
    const result = await upstream('https://www.nyckel.com/v1/functions/' + functionId + '/invoke?capture=false', 'nyckel', {
      method: 'POST', redirect: 'error',
      headers: { Authorization: 'Bearer ' + token.access_token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: body.state }),
    }, signal) as { labelName?: string; confidence?: number; error?: unknown };
    const choice = typeof result?.labelName === 'string' ? result.labelName.toLowerCase() : '';
    const confidence = result?.confidence;
    if (result?.error || !labels.includes(choice) || typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      throw new DecisionError('Invalid Nyckel sentiment response', 502);
    }
    return { answers: { [id]: { type: 'choice', choice, confidence } }, usage: { input_tokens: 0, output_tokens: 0 } };
  },
  munito: async (cred, model, body, signal) => {
    const entries = Object.entries(body.questions);
    if (model !== 'perplexity-ai/pplx-decider-v1.3' || typeof body.state !== 'string' || entries.length !== 1)
      throw new DecisionError('Munito requires one text choice question', 400);
    const [id, q] = entries[0]!;
    if (q.type !== 'choice' || !q.criteria || Array.isArray(q.criteria) || typeof q.criteria !== 'object')
      throw new DecisionError('Munito requires named text choices', 400);
    const choices = Object.entries(q.criteria).map(([value, description]) => ({value, description}));
    if (choices.length < 2 || choices.some(c => !c.value || (c.description != null && typeof c.description !== 'string')))
      throw new DecisionError('Munito requires at least two text choices', 400);
    const result = await upstream(endpoints.munito + '/decisions', 'munito', {
      method:'POST', redirect:'error', headers:{ Authorization:'Bearer '+cred.key, 'Content-Type':'application/json', 'munito-service-tier':'flex' },
      body: JSON.stringify({ model, input:body.state, questions:[{type:'choice', instructions:q.instructions, choices}] }),
    }, signal) as {model?:string;error?:unknown;answers?:{type?:string;choice?:string}[];usage?:unknown} | null;
    const answer = result?.answers?.[0];
    if (result?.error || result?.model !== model || result.answers?.length !== 1 || answer?.type !== 'choice' ||
        !choices.some(c => c.value === answer.choice)) throw new DecisionError('Munito returned a substituted or invalid decision', 502);
    return {answers:{[id]:{type:'choice',choice:answer.choice}}, usage:usageOf(result.usage)};
  },
  meganova: async (cred, model, body, signal) => {
    const qs=Object.entries(body.questions);
    if(model!==megaRankId || typeof body.state!=='string' || qs.length!==1) throw new DecisionError('This reranker takes one text relevance choice',400);
    const [id,q]=qs[0]!;
    if(q.type!=='choice' || !q.criteria || Array.isArray(q.criteria) || typeof q.criteria !== 'object') throw new DecisionError('Named text choices required',400);
    const choices=Object.entries(q.criteria);
    if(!choices.length || choices.some(([,v])=>v!=null && typeof v!=='string')) throw new DecisionError('Text choices required',400);
    const result=await upstream(endpoints.meganova+'/rerank','meganova',{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+cred.key,'Content-Type':'application/json'},body:JSON.stringify({model,query:[q.instructions,body.state].filter(Boolean).join('\\n'),documents:choices.map(([k,v])=>v?k+': '+v:k),top_n:1})},signal);
    const ranks=parseMegaRanks(result,choices.length);
    if(!ranks) throw new DecisionError('Invalid MegaNova ranking',502);
    return {answers:{[id]:{type:'choice',choice:choices[ranks[0]!.index]![0]}},usage:{input_tokens:0,output_tokens:0}};
  },
  // A reranker picks the choice closest to the text. Explicit only, like the
  // MegaNova one: 500 free requests a month are too few for automatic routing.
  pinecone: async (cred, model, body, signal) => {
    const entries = Object.entries(body.questions);
    if (typeof body.state !== 'string' || entries.length !== 1) throw new DecisionError('This reranker takes one text relevance choice', 400);
    const [id, q] = entries[0]!;
    if (q.type !== 'choice' || !q.criteria || Array.isArray(q.criteria) || typeof q.criteria !== 'object') throw new DecisionError('Named text choices required', 400);
    const choices = Object.entries(q.criteria);
    if (!choices.length || choices.some(([, v]) => v != null && typeof v !== 'string')) throw new DecisionError('Text choices required', 400);
    try {
      const ranks = await pineconeRerank(cred.key, model, [q.instructions, body.state].filter(Boolean).join('\n'),
        choices.map(([k, v]) => v ? k + ': ' + v : k), 1, signal);
      return { answers: { [id]: { type: 'choice', choice: choices[ranks[0]!.index]![0] } }, usage: { input_tokens: 0, output_tokens: 0 } };
    } catch (err) {
      if (err instanceof PineconeError) throw new DecisionError(err.message, err.status, undefined, err.retryAfterMs);
      throw err;
    }
  },
  kilo: toolcallAdapter('kilo'),
  nagaai: toolcallAdapter('nagaai'),
  nutrient: async (cred, modelId, body, signal) => {
    if (!['nutrient-document-decision','nutrient-systemone'].includes(modelId)) throw new DecisionError('Unsupported Nutrient decision model', 400);
    const json = await upstream('https://api.nutrient.io/ai/v1/systemone', 'nutrient', {
      method: 'POST', redirect: 'error', headers: {Authorization: 'Bearer ' + cred.key, 'Content-Type': 'application/json'},
      body: JSON.stringify({model:modelId, state:body.state, questions:body.questions}),
    }, signal);
    return checkedDecisionResult(json, 'nutrient', modelId, body);
  },
  tanod: async (_cred, modelId, body, signal) => {
    const entries = Object.entries(body.questions);
    if (modelId !== 'nli-deberta-v3-xsmall' || typeof body.state !== 'string' || entries.length !== 1) throw new DecisionError('Tanod takes one English choice question about text', 400);
    const [id,q] = entries[0]!;
    if (q.type !== 'choice' || !q.criteria || typeof q.criteria !== 'object' || Array.isArray(q.criteria) || typeof q.instructions !== 'string') throw new DecisionError('Tanod requires named choice criteria', 400);
    const criteria = Object.entries(q.criteria);
    if (criteria.some(([,v]) => v != null && typeof v !== 'string')) throw new DecisionError('Tanod criteria must be text labels', 400);
    const labels=criteria.map(([k,v])=>v ? k+': '+v : k);
    try {
      const scores=await tanodLabels(body.state, labels, q.instructions, signal);
      const ranked=criteria.map(([k],i)=>[k,scores.get(labels[i]!)!] as const).sort((a,b)=>b[1]-a[1]);
      const total=ranked.reduce((sum,[,score])=>sum+score,0);
      if(total<=0) throw new DecisionError('Tanod returned no label evidence',502);
      return {answers:{[id]:{type:'choice', choice:ranked[0]![0], confidence:ranked[0]![1], probabilities:Object.fromEntries(ranked.map(([k,v])=>[k,v/total]))}},usage:{input_tokens:0,output_tokens:0}};
    } catch(e) { throw new DecisionError(e instanceof Error ? e.message : 'Tanod failed', tanodStatus(e)); }
  },
  // The tested SilvR route uses named predicate questions, not System One's
  // state/object schema. Do not silently simulate untested choice/score types.
  silvr: async (cred, modelId, body, signal) => {
    if (modelId !== 'gemini-decision-1') throw new DecisionError('Unsupported SilvR decision model', 400);
    const text = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value) ?? '';
    const questions = Object.entries(body.questions).map(([name, question]) => {
      if (question.type !== 'noul') throw new DecisionError('SilvR decisions currently support noul predicate questions only', 400);
      return { name, type: 'predicate', instructions: text(question.instructions) + (question.criteria === undefined ? '' : `\nCriteria: ${text(question.criteria)}`) };
    });
    const json = await upstream(`${SILVR_BASE_URL}/decisions`, 'silvr', {
      method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${cred.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId, input: text(body.state), questions }),
    }, signal) as { model?: unknown; answers?: unknown; usage?: { input_tokens?: unknown; output_tokens?: unknown }; error?: unknown } | null;
    if (!json || json.error || json.model !== modelId || !Array.isArray(json.answers) || json.answers.length !== questions.length ||
        typeof json.usage?.input_tokens !== 'number' || !Number.isFinite(json.usage.input_tokens) || json.usage.input_tokens < 0 || json.usage.output_tokens !== 0) {
      throw new DecisionError('SilvR returned an invalid or substituted decision response', 502);
    }
    const answers = new Map<string, unknown>();
    for (const raw of json.answers) {
      const a = raw as { name?: unknown; type?: unknown; probability?: unknown } | null;
      if (!a || typeof a.name !== 'string' || !Object.hasOwn(body.questions, a.name) || answers.has(a.name) || a.type !== 'predicate' ||
          typeof a.probability !== 'number' || !Number.isFinite(a.probability) || a.probability < 0 || a.probability > 1) {
        throw new DecisionError('SilvR returned an invalid or duplicate predicate answer', 502);
      }
      answers.set(a.name, { type: 'noul', noul: a.probability });
    }
    return { answers: Object.fromEntries(answers), usage: { input_tokens: json.usage.input_tokens, output_tokens: 0 } };
  },
  // Gemini Decisions uses input (not System One's state) and reports usage
  // under total_input_tokens. It is not a generateContent/chat model.
  google: async (cred, modelId, body, signal) => {
    if (!['gemini-decision-1', 'gemini-decision-2'].includes(modelId)) throw new DecisionError('Unsupported Google decision model', 400);
    const json = await upstream('https://generativelanguage.googleapis.com/v1beta/decisions', 'google', {
      method: 'POST', redirect: 'error',
      headers: { 'x-goog-api-key': cred.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId, input: typeof body.state === 'string' ? body.state : JSON.stringify(body.state), questions: body.questions }),
    }, signal) as { model?: unknown; answers?: unknown; error?: unknown; usage?: { total_input_tokens?: unknown; total_output_tokens?: unknown } } | null;
    if (!json || json.error || (json.model !== undefined && json.model !== modelId) ||
        typeof json.usage?.total_input_tokens !== 'number' || !Number.isFinite(json.usage.total_input_tokens) || json.usage.total_input_tokens < 0 || json.usage.total_output_tokens !== 0) {
      throw new DecisionError('Google returned an invalid decision response', 502);
    }
    // Google's documented response omits model; the pinned endpoint request
    // is the identity here. Reject a conflicting identity if one is supplied.
    const checked = checkedDecisionResult({ ...json, model: modelId, usage: { input_tokens: json.usage.total_input_tokens, output_tokens: 0 } }, 'google', modelId, body);
    for (const answer of Object.values(checked.answers)) {
      const confidence = (answer as { confidence?: unknown }).confidence;
      if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
        throw new DecisionError('Google returned an invalid decision confidence', 502);
      }
    }
    return checked;
  },
  classifierdev: async (_cred, modelId, body, signal) => {
    if (modelId !== 'jev-latest') throw new DecisionError('Unsupported classifier.dev model', 400);
    // Anonymous text only. Never forward workspace keys, paid long-context
    // options, or the upstream's default training-data opt-in.
    const json = await upstream('https://classifier.dev/v1/systemone', 'classifierdev', {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Classifier-Share-Data': 'false' },
      body: JSON.stringify({ model: modelId, state: body.state, questions: body.questions, share_data: false }),
    }, signal);
    const version = 'jev-1.13.0'; // Only this resolved identity is verified for the free route.
    return { ...checkedDecisionResult(json, 'classifierdev', version, body), modelVersion: version };
  },
  // HAL-X uses `question`, not System One's `instructions`.
  halx: async (_cred, modelId, body, signal) => {
    if (modelId !== 'THX-01') throw new DecisionError('Unsupported HAL-X model', 400);
    const questions = Object.fromEntries(Object.entries(body.questions).map(([id, q]) => [id, {
      type: q.type, question: typeof q.instructions === 'string' ? q.instructions : JSON.stringify(q.instructions),
      ...(q.criteria === undefined ? {} : { criteria: q.criteria }),
    }]));
    const json = await upstream('https://api.hal-x.ai/v1/systemone', 'halx', {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId, state: typeof body.state === 'string' ? body.state : JSON.stringify(body.state), questions }),
    }, signal);
    return checkedDecisionResult(json, 'halx', modelId, body);
  },
  // Explicit model selection is essential: omission invokes the rules engine.
  aisense: async (_cred, modelId, body, signal) => {
    if (!['clef', 'nimble', 'tev1'].includes(modelId)) throw new DecisionError('Unsupported AI SENSE model', 400);
    const state = body.state && typeof body.state === 'object' && !Array.isArray(body.state)
      ? body.state : { message: body.state };
    const json = await upstream('https://aisenseapi.com/services/v1/decide', 'aisense', {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId, state, questions: body.questions }),
    }, signal);
    return checkedDecisionResult(json, 'aisense', modelId, body);
  },
  // The modern BlockRun endpoint uses input + named questions, not the
  // System One wire shape. Keep this free decision route out of chat.
  // Contract: https://blockrun.ai/docs/api-reference/decisions
  blockrun: async (cred, modelId, body, signal) => {
    if (modelId !== 'gpt-6-luna') throw new DecisionError('Unsupported BlockRun free decision model', 400);
    const text = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value) ?? '';
    const questions = Object.entries(body.questions).map(([name, question]) => {
      const base = { name, instructions: text(question.instructions) };
      if (question.type === 'noul') {
        return { ...base, type: 'predicate', ...(question.criteria === undefined ? {} :
          { instructions: `${base.instructions}\nCriteria: ${text(question.criteria)}` }) };
      }
      if (question.type === 'choice') {
        if (!question.criteria || typeof question.criteria !== 'object' || Array.isArray(question.criteria)) {
          throw new DecisionError('BlockRun choice requires a criteria map', 400);
        }
        const choices = Object.entries(question.criteria).map(([value, description]) => ({ value, description: description == null ? value : text(description) }));
        if (!choices.length) throw new DecisionError('BlockRun choice requires options', 400);
        return { ...base, type: 'choice', choices };
      }
      if (!Array.isArray(question.criteria) || !question.criteria.length) {
        throw new DecisionError('BlockRun score requires an ordered criteria array', 400);
      }
      return { ...base, type: 'score', levels: question.criteria.map((level, i) => ({ label: String(i), description: text(level) })) };
    });
    const json = await upstream(`${BLOCKRUN_BASE_URL}/decisions`, 'blockrun', {
      method: 'POST', redirect: 'error',
      headers: { Authorization: `Bearer ${cred.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId, input: text(body.state), questions }),
    }, signal) as { model?: unknown; answers?: unknown; usage?: unknown; error?: unknown } | null;
    if (!json || json.error || ![modelId, `openai/${modelId}`].includes(String(json.model)) || !Array.isArray(json.answers)) {
      throw new DecisionError('blockrun returned an error, invalid answers or a different decision model', 502);
    }
    const probability = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
    const answers = new Map<string, unknown>();
    for (const raw of json.answers) {
      if (!raw || typeof raw !== 'object') throw new DecisionError('blockrun returned an invalid answer', 502);
      const a = raw as Record<string, unknown>;
      if (typeof a.name !== 'string' || !Object.hasOwn(body.questions, a.name) || answers.has(a.name)) {
        throw new DecisionError('blockrun returned an unexpected or duplicate answer', 502);
      }
      const q = body.questions[a.name];
      if (q.type === 'noul') {
        if (a.type !== 'predicate' || !probability(a.probability)) throw new DecisionError('blockrun returned an invalid predicate', 502);
        answers.set(a.name, { type: 'noul', noul: a.probability });
        continue;
      }
      if (a.type !== q.type || !probability(a.confidence) || !Array.isArray(a.probabilities)) {
        throw new DecisionError('blockrun returned an invalid typed answer', 502);
      }
      const allowed = q.type === 'choice' ? Object.keys(q.criteria as object) : (q.criteria as unknown[]).map((_, i) => String(i));
      const probabilities = new Map<string, number>();
      for (const p of a.probabilities) {
        if (!p || !['string', 'number'].includes(typeof p.value) || !allowed.includes(String(p.value)) ||
            probabilities.has(String(p.value)) || !probability(p.probability)) {
          throw new DecisionError('blockrun returned invalid answer probabilities', 502);
        }
        probabilities.set(String(p.value), p.probability);
      }
      if (probabilities.size !== allowed.length) throw new DecisionError('blockrun omitted answer probabilities', 502);
      if (q.type === 'choice' ? typeof a.choice !== 'string' || !allowed.includes(a.choice) :
        typeof a.score !== 'number' || !Number.isFinite(a.score) || a.score < 0 || a.score > allowed.length - 1) {
        throw new DecisionError('blockrun returned an out-of-range answer', 502);
      }
      answers.set(a.name, { type: q.type, [q.type]: a[q.type], probabilities: Object.fromEntries(probabilities), confidence: a.confidence });
    }
    if (answers.size !== questions.length) throw new DecisionError('blockrun omitted requested answers', 502);
    return { answers: Object.fromEntries(answers), usage: usageOf(json.usage) };
  },
  apinex: async (cred, modelId, body, signal) => {
    const json = await upstream(`${APINEX_BASE_URL}/decisions`, 'apinex', {
      method: 'POST', redirect: 'error',
      headers: { Authorization: `Bearer ${cred.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId, state: body.state, questions: body.questions }),
    }, signal) as { model?: string; answers?: unknown; usage?: unknown; error?: unknown } | null;
    if (!json || json.error || json.model !== modelId) {
      throw new DecisionError('apinex returned an error or a different decision model', 502);
    }
    const answers = answersOf(json.answers, 'apinex');
    for (const [id, question] of Object.entries(body.questions)) {
      const answer = answers[id] as { type?: unknown; choice?: unknown; noul?: unknown; score?: unknown } | null;
      const value = answer?.[question.type];
      if (!answer || answer.type !== question.type || (question.type === 'choice'
        ? typeof value !== 'string'
        : typeof value !== 'number' || !Number.isFinite(value))) {
        throw new DecisionError('apinex returned a missing or invalid typed answer', 502);
      }
    }
    return { answers, usage: usageOf(json.usage) };
  },
  beatapi: async (cred, modelId, body, signal) => {
    const json = await upstream(`${BEATAPI_BASE_URL}/systemone`, 'beatapi', {
      method: 'POST', redirect: 'error',
      headers: { Authorization: `Bearer ${cred.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId, state: body.state, questions: body.questions }),
    }, signal) as { model?: string; answers?: unknown; usage?: unknown; error?: unknown } | null;
    if (!json || json.error || json.model !== modelId) {
      throw new DecisionError('beatapi returned an error or a different decision model', 502);
    }
    const answers = answersOf(json.answers, 'beatapi');
    for (const [id, question] of Object.entries(body.questions)) {
      const answer = answers[id] as { type?: unknown; choice?: unknown; noul?: unknown; score?: unknown } | null;
      const value = answer?.[question.type];
      if (!answer || answer.type !== question.type || (question.type === 'choice'
        ? typeof value !== 'string'
        : typeof value !== 'number' || !Number.isFinite(value))) {
        throw new DecisionError('beatapi returned a missing or invalid typed answer', 502);
      }
    }
    return { answers, usage: usageOf(json.usage) };
  },
  // Workers AI runs Clef through ai/run, with a short `model` selector
  // ("clef-flash") inside the body. Response: { result: { answers, usage } }.
  cloudflare: async (cred, modelId, body, signal) => {
    const { accountId, token } = cloudflareKey(cred.key);
    const selector = modelId.split('/').pop() ?? modelId;
    const payload = JSON.stringify({ model: selector, state: body.state, questions: body.questions });
    const json = await meterCloudflare(
      cred.key, modelId, { inputTokens: roughTokens(payload) },
      () => upstream(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${modelId}`,
        'cloudflare',
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: payload,
        },
        signal,
      ) as Promise<{ success?: boolean; result?: { answers?: unknown; usage?: unknown }; errors?: Array<{ message?: string }> }>,
      j => (j?.result ? { inputTokens: usageOf(j.result.usage).input_tokens || roughTokens(payload) } : null),
      capAsDecisionError,
    );
    if (json?.success === false || !json?.result) {
      throw new DecisionError(`cloudflare: ${json?.errors?.[0]?.message ?? 'no result'}`, 502);
    }
    return { answers: answersOf(json.result.answers, 'cloudflare'), usage: usageOf(json.result.usage) };
  },
  // OpenRouter serves decision models on its alpha decisions endpoint (not
  // under /api/v1), same System One body with the full model id.
  openrouter: async (cred, modelId, body, signal) => {
    if (isToolcallDecision('openrouter',modelId)) return toolcallAdapter('openrouter')(cred,modelId,body,signal);
    const json = await upstream(
      'https://openrouter.ai/api/alpha/decisions',
      'openrouter',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cred.key}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'http://localhost:3001',
          'X-Title': 'FreeLLMAPI',
        },
        body: JSON.stringify({ model: modelId, state: body.state, questions: body.questions }),
      },
      signal,
    ) as { answers?: unknown; usage?: unknown; error?: { message?: string } };
    if (json?.error) throw new DecisionError(`openrouter: ${json.error.message ?? 'error'}`, 502);
    return { answers: answersOf(json?.answers, 'openrouter'), usage: usageOf(json?.usage) };
  },
  // Custom/local decision endpoint (#1777). Auth mirrors the custom search
  // relay (Bearer key; the stored sentinel for keyless endpoints). SSRF is
  // inherited: upstream() goes through proxyFetch and the url-guard (#440).
  // The row picks the wire format (#2148): /decide (default) or System One.
  custom: async (cred, modelId, body, signal, decisionFormat) => {
    if (!cred.baseUrl) throw new DecisionError('custom decision endpoint has no base URL', 502);
    return customDecisionFormatOf(decisionFormat) === 'systemone'
      ? customSystemOne(cred, modelId, body, signal)
      : customDecide(cred, modelId, body, signal);
  },
};

/** Platforms with a decision adapter. catalog-sync gates decisionModels rows
 *  on this, the way SEARCH_ENGINE_PLATFORMS gates search rows. */
export const DECISION_PLATFORMS = new Set(Object.keys(ADAPTERS));

/** Catalog-only decision platforms. Custom rows are user-registered, not
 *  catalog rows, so catalog-sync must never insert or prune them — the same
 *  exclusion SEARCH_ENGINE_PLATFORMS applies to custom search relays. */
export const CATALOG_DECISION_PLATFORMS = new Set([...DECISION_PLATFORMS].filter(p => p !== 'custom'));

// Proposed generic contract (#1777), not a maintainer-declared standard: the
// endpoint speaks POST {base_url}/decide with { model, prompt, choices,
// context } and answers { decision, confidence, reasoning }. One call per
// question: a single decision value cannot answer several distinct questions.
// Each answer is validated against its question the way the built-in adapters
// validate theirs.
async function customDecide(cred: ReservedProviderCredential, modelId: string, body: DecisionRequest, signal?: AbortSignal): Promise<AdapterResult> {
  const stateText = typeof body.state === 'string' ? body.state : JSON.stringify(body.state) ?? '';
  const answers: Record<string, unknown> = {};
  let inputTokens = 0;
  let outputTokens = 0;
  for (const [id, question] of Object.entries(body.questions)) {
    const choices = customDecisionChoices(id, question);
    const instructions = typeof question.instructions === 'string'
      ? question.instructions
      : JSON.stringify(question.instructions) ?? '';
    const json = await customUpstream('decide', `${cred.baseUrl}/decide`, {
      method: 'POST', redirect: 'error',
      headers: { Authorization: `Bearer ${cred.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modelId,
        prompt: stateText ? `${instructions}\n\nState: ${stateText}` : instructions,
        choices,
        context: body.state,
      }),
    }, signal) as { decision?: unknown; confidence?: unknown; reasoning?: unknown; usage?: unknown; error?: unknown } | null;
    const usage = usageOf(json?.usage);
    inputTokens += usage.input_tokens;
    outputTokens += usage.output_tokens;
    answers[id] = customDecisionAnswer(id, question, json);
  }
  return { answers, usage: { input_tokens: inputTokens, output_tokens: outputTokens } };
}

// System One (#2148): the request FreeLLMAPI itself accepts on /v1/systemone,
// forwarded as is, every question in one call (the format answers a map of
// questions; /decide's one-call-per-question limit does not apply). The answer
// is checked by the rules checkedDecisionResult applies to the built-ins,
// except the model identity: a local server may report its loaded model under
// another name (llama.cpp reports its own model name), and the operator chose
// the server. Only the requested answers are passed on.
async function customSystemOne(cred: ReservedProviderCredential, modelId: string, body: DecisionRequest, signal?: AbortSignal): Promise<AdapterResult> {
  const json = await customUpstream('systemone', `${cred.baseUrl}/systemone`, {
    method: 'POST', redirect: 'error',
    headers: { Authorization: `Bearer ${cred.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: modelId, state: body.state, questions: body.questions }),
  }, signal) as { model?: unknown; answers?: unknown; usage?: unknown; error?: unknown; model_version?: unknown } | null;
  if (!json || typeof json !== 'object' || Array.isArray(json) || json.error !== undefined ||
      !json.answers || typeof json.answers !== 'object' || Array.isArray(json.answers) ||
      (json.model !== undefined && typeof json.model !== 'string')) {
    throw formatMismatch('systemone', json);
  }
  const raw = json.answers as Record<string, unknown>;
  const probability = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
  const answers: Record<string, unknown> = {};
  for (const [id, question] of Object.entries(body.questions)) {
    const answer = raw[id] as Record<string, unknown> | undefined;
    if (!answer || typeof answer !== 'object' || answer.type !== question.type) throw formatMismatch('systemone', json);
    const valid = question.type === 'choice'
      ? typeof answer.choice === 'string' && !!question.criteria && typeof question.criteria === 'object' &&
        Object.hasOwn(question.criteria as object, answer.choice)
      : question.type === 'noul' ? probability(answer.noul)
        : typeof answer.score === 'number' && Number.isFinite(answer.score);
    if (!valid || (answer.confidence !== undefined && !probability(answer.confidence))) {
      throw new DecisionError(`custom decision endpoint returned an invalid ${question.type} answer for '${id}'`, 502);
    }
    answers[id] = answer;
  }
  return { answers, usage: usageOf(json.usage), ...(typeof json.model_version === 'string' ? { modelVersion: json.model_version } : {}) };
}

/** The options a custom decision endpoint chooses from, per question type. */
function customDecisionChoices(id: string, question: DecisionQuestion): string[] {
  if (question.type === 'choice') {
    if (!question.criteria || typeof question.criteria !== 'object' || Array.isArray(question.criteria)) {
      throw new DecisionError(`Custom decision question '${id}' needs a criteria map of options`, 400);
    }
    const choices = Object.keys(question.criteria);
    if (choices.length === 0) throw new DecisionError(`Custom decision question '${id}' needs at least one option`, 400);
    return choices;
  }
  if (question.type === 'noul') return ['yes', 'no'];
  if (!Array.isArray(question.criteria) || question.criteria.length === 0) {
    throw new DecisionError(`Custom decision question '${id}' needs an ordered criteria array of score levels`, 400);
  }
  return question.criteria.map((_, i) => String(i));
}

function customDecisionConfidence(json: { confidence?: unknown }): number {
  if (json.confidence === undefined) return 1;
  if (typeof json.confidence !== 'number' || !Number.isFinite(json.confidence) || json.confidence < 0 || json.confidence > 1) {
    throw new DecisionError('custom decision endpoint returned an invalid confidence', 502);
  }
  return json.confidence;
}

/** Split the leftover probability evenly over the options the endpoint did
 *  not pick. The wire shape carries a single decision + confidence, not a
 *  full distribution, so this is the honest reconstruction of one. */
function spreadProbabilities(options: string[], chosen: string, confidence: number): Record<string, number> {
  if (options.length === 1) return { [chosen]: 1 };
  // Round the split so (1 - 0.9) reads 0.1, not 0.09999999999999998.
  const rest = Math.round(((1 - confidence) / (options.length - 1)) * 1e6) / 1e6;
  return Object.fromEntries(options.map(o => [o, o === chosen ? confidence : rest]));
}

/** Validate one endpoint answer against its question, mirroring
 *  checkedDecisionResult for the built-ins: a decision outside the options,
 *  a wrong type, or a missing decision is a 502, never a fabricated answer. */
function customDecisionAnswer(
  id: string,
  question: DecisionQuestion,
  json: { decision?: unknown; confidence?: unknown; reasoning?: unknown; error?: unknown } | null,
): Record<string, unknown> {
  // No object, an error body, or no `decision` field at all: the endpoint did
  // not speak /decide (LM Studio answers an unknown route with 200 and an
  // error body). A decision that is present but wrong is checked below.
  if (!json || typeof json !== 'object' || Array.isArray(json) || json.error !== undefined || !('decision' in json)) {
    throw formatMismatch('decide', json);
  }
  const decision = typeof json.decision === 'string' ? json.decision
    : typeof json.decision === 'number' && Number.isFinite(json.decision) ? String(json.decision)
    : null;
  if (decision === null || decision.length === 0) {
    throw new DecisionError(`custom decision endpoint returned no decision for '${id}'`, 502);
  }
  const confidence = customDecisionConfidence(json);
  const reasoning = typeof json.reasoning === 'string' && json.reasoning.length > 0 ? { reasoning: json.reasoning } : {};
  if (question.type === 'choice') {
    const choices = customDecisionChoices(id, question);
    if (!choices.includes(decision)) {
      throw new DecisionError(`custom decision endpoint returned '${decision}' for '${id}', which is not one of its options`, 502);
    }
    return { type: 'choice', choice: decision, probabilities: spreadProbabilities(choices, decision, confidence), confidence, ...reasoning };
  }
  if (question.type === 'noul') {
    if (decision !== 'yes' && decision !== 'no') {
      throw new DecisionError(`custom decision endpoint returned '${decision}' for '${id}', expected 'yes' or 'no'`, 502);
    }
    return { type: 'noul', noul: decision === 'yes' ? confidence : 1 - confidence, confidence, ...reasoning };
  }
  const levels = customDecisionChoices(id, question);
  const score = Number(decision);
  if (!Number.isInteger(score) || score < 0 || score >= levels.length) {
    throw new DecisionError(`custom decision endpoint returned '${decision}' for '${id}', expected a level 0–${levels.length - 1}`, 502);
  }
  return { type: 'score', score, probabilities: spreadProbabilities(levels, String(score), confidence), confidence, ...reasoning };
}

function checkedDecisionResult(raw: unknown, platform: string, model: string, body: DecisionRequest): AdapterResult {
  const json = raw as { model?: unknown; error?: unknown; answers?: unknown; usage?: unknown; model_version?: unknown } | null;
  if (!json || json.error || json.model !== model) throw new DecisionError(`${platform} returned a different model or an error`, 502);
  const answers = answersOf(json.answers, platform);
  const probability = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
  for (const [id, question] of Object.entries(body.questions)) {
    const answer = answers[id] as Record<string, unknown> | undefined;
    if (!answer || answer.type !== question.type) throw new DecisionError(`${platform} omitted a typed answer`, 502);
    if (question.type === 'choice' ? typeof answer.choice !== 'string' || !question.criteria ||
        !Object.hasOwn(question.criteria as object, answer.choice) : question.type === 'noul' ? !probability(answer.noul) :
        typeof answer.score !== 'number' || !Number.isFinite(answer.score)) {
      throw new DecisionError(`${platform} returned an invalid answer`, 502);
    }
  }
  return { answers, usage: usageOf(json.usage), ...(typeof json.model_version === 'string' ? { modelVersion: json.model_version } : {}) };
}

/** Clairic extracts typed fields; it cannot answer choice/noul/score questions.
 * Text + numeric fields are the live-tested subset exposed here. */
async function extractClairic(cred: ReservedProviderCredential, model: string, body: ExtractionRequest, signal?: AbortSignal): Promise<AdapterResult> {
  const { accountId, token } = cloudflareKey(cred.key);
  const payload = JSON.stringify({ ...(model === CLAIRIC_MODEL ? { model: 'clairic' } : {}), state: body.state, fields: body.fields });
  const json = await meterCloudflare(
    cred.key, model, { inputTokens: roughTokens(payload) },
    () => upstream(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${model}`, 'cloudflare', {
      method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: payload,
    }, signal) as Promise<{ success?: boolean; result?: { model?: unknown; answers?: unknown; usage?: unknown; truncated?: boolean } } | null>,
    j => (j?.result ? { inputTokens: usageOf(j.result.usage).input_tokens || roughTokens(payload) } : null),
    capAsDecisionError,
  );
  // Cloudflare reports `clairic` with its size: "clairic-27b".
  if (!json?.success || !json.result || String(json.result.model).replace(/-\d+b$/, '') !== model.split('/').at(-1)) throw new DecisionError('cloudflare returned an invalid Clairic result', 502);
  const answers = answersOf(json.result.answers, 'cloudflare');
  for (const [id, field] of Object.entries(body.fields)) {
    const a = answers[id] as { type?: unknown; value?: unknown } | undefined;
    if (!a || a.type !== field.type || !Object.hasOwn(a, 'value') || (a.value !== null &&
        (field.type === 'text' ? typeof a.value !== 'string' : typeof a.value !== 'number' || !Number.isFinite(a.value)))) {
      throw new DecisionError('cloudflare returned an invalid extraction field', 502);
    }
  }
  return { answers, usage: usageOf(json.result.usage), truncated: json.result.truncated === true };
}

// ── Routing ─────────────────────────────────────────────────────────────────

function logDecision(row: DecisionModelRow, keyId: number | null, status: 'ok' | 'error', latencyMs: number, questionCount: number, inputTokens: number, clientAgent: string | null, error: string | null): void {
  try {
    getDb()
      .prepare(`INSERT INTO decision_requests (model_id, platform, key_id, status, latency_ms, question_count, input_tokens, client_agent, error)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.model_id, row.platform, keyId, status, latencyMs, questionCount, inputTokens, clientAgent, error);
  } catch (e) {
    console.error('Failed to log decision request:', e);
  }
  // The per-key monthly caps (#1158) and GET /v1/usage read the
  // key_monthly_usage ledger. Chat, embeddings, media, rerank, moderation and
  // search settle into it through their `requests` rows; decisions log to
  // decision_requests, so a served decision settles its spend directly here.
  // Not a `requests` row: decisions fire every routing turn, and one there
  // would double every chat turn in the dashboard's request analytics.
  if (status === 'ok' && keyId != null) {
    try {
      recordMonthlyUsage(keyId, inputTokens);
      noteBudgetAlerts(keyId);
    } catch (e) {
      console.error('Failed to settle decision spend:', e);
    }
  }
}

function coolDown(row: DecisionModelRow, keyId: number, e: DecisionError): void {
  if (e.status === 401 || e.status === 403) {
    setCooldown(row.platform, row.model_id, keyId, BAD_KEY_COOLDOWN_MS);
  } else if (e.status === 402) {
    setCooldown(row.platform, row.model_id, keyId, NO_CREDIT_COOLDOWN_MS, 'credit');
  } else if (e.status === 429) {
    setCooldown(row.platform, row.model_id, keyId, e.retryAfterMs ?? RATE_LIMIT_COOLDOWN_MS);
  }
}

function hasUsableKey(platform: string): boolean {
  return !!getDb()
    .prepare("SELECT 1 FROM api_keys WHERE platform = ? AND enabled = 1 AND status IN ('healthy', 'unknown') LIMIT 1")
    .get(platform);
}

/** True when at least one enabled decision model has a usable key. A custom
 *  row is bound to its own endpoint key (like search's custom relays), not to
 *  any key of platform 'custom', so it checks that key specifically. */
export function decisionsAvailable(): boolean {
  return allDecisionRows().some(r => {
    if (r.enabled !== 1 || r.platform === 'nagaai' || isModeration(r) || r.platform === 'nyckel' || r.platform === 'apiverve' || r.platform === 'pinecone' || isClairic(r.model_id) || !ADAPTERS[r.platform]) return false;
    if (r.platform === 'custom') {
      if (r.key_id == null) return false;
      return !!getDb()
        .prepare("SELECT 1 FROM api_keys WHERE id = ? AND enabled = 1 AND status IN ('healthy', 'unknown')")
        .get(r.key_id);
    }
    return hasUsableKey(r.platform);
  });
}

// ── Health of custom decision endpoints (#2148) ─────────────────────────────
//
// The key health pass asks GET {base_url}/models, which a server answers
// whether or not it serves decisions in the configured format, so a custom
// decision endpoint looked healthy while every decision failed. For a custom
// key with enabled decision rows, the pass also sends this one-question probe
// in the row's format, and only an answer that parses as a decision in that
// format counts. Not logged to decision_requests and not budgeted: it is a
// health check, like the /models probe it follows.
//
// The probe is real inference, and the health pass runs every ~5 minutes: on
// a local LM Studio or llama.cpp box that keeps a model loaded and busy, and a
// remote endpoint may charge for it. So a configuration (key, base URL, model,
// format) that answered correctly once is remembered as verified and not
// probed again in this process. A decision served in that configuration
// verifies it too. A configuration that FAILED is probed on every pass: those
// calls fail fast, and they are how a fix is noticed. Changing the base URL,
// model or format is a new configuration, so it gets a fresh probe. The memory
// is per process; a restart costs one probe per configuration.
const HEALTH_PROBE: DecisionRequest = {
  state: 'The sky is blue.',
  questions: { probe: { type: 'noul', instructions: 'Is this sentence about the sky?' } },
};

const verifiedDecisionConfigs = new Set<string>();

function decisionConfigKey(keyId: number, baseUrl: string, modelId: string, format: string | null): string {
  return JSON.stringify([keyId, baseUrl.trim().replace(/\/+$/, ''), modelId, customDecisionFormatOf(format)]);
}

/** Test seam: forget every verified configuration, as a restart would. */
export function clearVerifiedDecisionProbes(): void {
  verifiedDecisionConfigs.clear();
}

export type CustomDecisionProbe =
  | { checked: false }
  | { checked: true; error: string | null; decisionOnly: boolean };

/**
 * Probe the decision route of one custom endpoint key. `checked: false` means
 * there was nothing to probe or the result says nothing about the format
 * (no decision rows, a configuration already verified, a transport error,
 * a 429): the
 * caller keeps its /models verdict. `error` is null when the endpoint answered
 * a valid decision. `decisionOnly` says whether the endpoint serves anything
 * but decisions, so the caller can leave a chat endpoint's status alone.
 */
export async function probeCustomDecisionEndpoint(keyId: number, apiKey: string, baseUrl: string | null): Promise<CustomDecisionProbe> {
  const trimmed = baseUrl?.trim();
  if (!trimmed) return { checked: false };
  const db = getDb();
  const row = db.prepare(`
    SELECT mm.model_id, mm.decision_format FROM media_models mm
      JOIN api_keys k ON k.id = mm.key_id
     WHERE mm.platform = 'custom' AND mm.modality = ? AND mm.enabled = 1
       AND k.platform = 'custom' AND (k.id = ? OR k.base_url = ?)
     ORDER BY mm.priority, mm.id LIMIT 1
  `).get(DECISION_MODALITY, keyId, baseUrl) as { model_id: string; decision_format: string | null } | undefined;
  if (!row) return { checked: false };
  const config = decisionConfigKey(keyId, trimmed, row.model_id, row.decision_format);
  if (verifiedDecisionConfigs.has(config)) return { checked: false };

  const others = db.prepare(`
    SELECT (SELECT COUNT(*) FROM models WHERE platform = 'custom' AND key_id = ?)
         + (SELECT COUNT(*) FROM embedding_models WHERE platform = 'custom' AND key_id = ?)
         + (SELECT COUNT(*) FROM media_models WHERE platform = 'custom' AND key_id = ? AND modality <> ?) AS n
  `).get(keyId, keyId, keyId, DECISION_MODALITY) as { n: number };
  const decisionOnly = others.n === 0;

  try {
    await ADAPTERS.custom!({ id: keyId, key: apiKey, baseUrl: trimmed.replace(/\/+$/, ''), release: () => {} },
      row.model_id, HEALTH_PROBE, undefined, row.decision_format);
    verifiedDecisionConfigs.add(config);
    return { checked: true, error: null, decisionOnly };
  } catch (e) {
    // Only an answer from the server says something about the format. A
    // refused connection or a timeout is the network; a 429 is the server
    // asking for less traffic. Both leave the /models verdict standing.
    if (!(e instanceof DecisionError) || e.status === 429) return { checked: false };
    return { checked: true, error: e.message, decisionOnly };
  }
}

function decisionChain(model: string | undefined, skipPlatforms?: ReadonlySet<string>, rowId?: number, extraction = false): DecisionModelRow[] {
  const enabled = allDecisionRows().filter(r => r.enabled === 1 && ADAPTERS[r.platform] && (isClairic(r.model_id)) === extraction);
  if (rowId !== undefined) {
    const pinned = enabled.find(r => r.id === rowId);
    if (!pinned) throw new DecisionError('Decision model is unavailable or turned off', 400);
    return [pinned];
  }
  if (!model || model === 'auto') return enabled.filter(r => r.platform !== 'nagaai' && !isModeration(r) && r.platform !== 'nyckel' && r.platform !== 'apiverve' && r.platform !== 'meganova' && r.platform !== 'pinecone' && !skipPlatforms?.has(r.platform));
  const pinned = enabled.filter(r => r.model_id === model);
  if (pinned.length === 0) {
    const known = allDecisionRows().some(r => r.model_id === model);
    throw new DecisionError(
      known
        ? `Decision model '${model}' is turned off. Turn it on from Models → Decision, or use 'auto'.`
        : `Unknown decision model '${model}'. Use 'auto' or a model id from GET /v1/decisions/models.`,
      400,
    );
  }
  return pinned;
}

export async function runDecision(body: DecisionRequest | ExtractionRequest, opts: DecisionOptions = {}): Promise<DecisionResponse> {
  const extraction = 'fields' in body;
  if (extraction && body.questions !== undefined) throw new DecisionError('Send fields or questions, not both', 400);
  if (!extraction && isClairic(opts.model)) throw new DecisionError('Clairic requires fields, not questions', 400);
  if (extraction && opts.model && opts.model !== 'auto' && !isClairic(opts.model)) throw new DecisionError('This model does not support extraction fields', 400);
  const chain = decisionChain(opts.model, opts.skipPlatforms, opts.rowId, extraction);
  const clientAgent = opts.clientAgent !== undefined ? opts.clientAgent : getClientContext().agent;
  const questionCount = Object.keys(extraction ? body.fields : body.questions).length;

  let lastError: DecisionError | null = null;
  let attempted = 0;
  const hints = new RetryHintTracker();
  for (const row of chain) {
    const tried = new Set<number>();
    for (;;) {
      if (opts.signal?.aborted) throw new DecisionError('decision cancelled by the client', 499);
      // Custom rows are bound to their own endpoint key; catalog rows draw
      // from any healthy key of their platform (key_id null there).
      const { credential, budgetBlocked } = reserveProviderCredential(
        { platform: row.platform, key_id: row.key_id },
        ESTIMATED_TOKENS,
        keyId => tried.has(keyId) || isOnCooldown(row.platform, row.model_id, keyId),
      );
      if (!credential) {
        if (budgetBlocked) {
          lastError = new DecisionError('Monthly key budget exhausted', 429, 'quota_exceeded');
          hints.record(429, secondsUntilNextMonth() * 1000);
        }
        break;
      }
      tried.add(credential.id);
      attempted++;
      const started = Date.now();
      try {
        const out = extraction ? await extractClairic(credential, row.model_id, body, opts.signal)
          : await ADAPTERS[row.platform]!(credential, row.model_id, body, opts.signal, row.decision_format);
        logDecision(row, credential.id, 'ok', Date.now() - started, questionCount, out.usage.input_tokens, clientAgent, null);
        // A served decision is evidence the key works, the same as a served
        // chat request (#1493) or search (#1612). Decision routing fires every
        // turn, so a decision key that serves fine but once got demoted to
        // 'error' by a blip had no way back into the pool.
        markKeyHealthyFromRequest(credential.id);
        // #2148: a served custom decision proves its configuration, so the
        // health pass does not need to spend a probe on it.
        if (row.platform === 'custom' && credential.baseUrl) {
          verifiedDecisionConfigs.add(decisionConfigKey(credential.id, credential.baseUrl, row.model_id, row.decision_format));
        }
        return { model: row.model_id, provider: row.platform, ...out };
      } catch (err: any) {
        const e = err instanceof DecisionError ? err : new DecisionError(String(err?.message ?? err), 502);
        logDecision(row, credential.id, 'error', Date.now() - started, questionCount, 0, clientAgent, e.message.slice(0, 300));
        coolDown(row, credential.id, e);
        // A verified configuration that now answers in the wrong format (the
        // server was swapped or reconfigured) goes back to being probed.
        if (row.platform === 'custom' && credential.baseUrl && e.code === DECISION_FORMAT_MISMATCH) {
          verifiedDecisionConfigs.delete(decisionConfigKey(credential.id, credential.baseUrl, row.model_id, row.decision_format));
        }
        lastError = e;
        hints.record(e.status, e.retryAfterMs);
        if (opts.signal?.aborted) throw new DecisionError('decision cancelled by the client', 499);
        // A malformed request is the caller's problem, not this key's: move to
        // the next model rather than burning every key on it.
        if (e.status === 400 || e.status === 422) break;
      } finally {
        credential.release();
      }
    }
  }

  if (attempted === 0 && !lastError) {
    // #2148: a custom endpoint whose key check failed (for instance it
    // answered in the wrong decision format) has no usable key. Say why,
    // instead of suggesting a Cloudflare or OpenRouter key.
    const failingCustom = chain
      .filter(row => row.platform === 'custom' && row.key_id != null)
      .map(row => getDb()
        .prepare("SELECT last_health_error FROM api_keys WHERE id = ? AND enabled = 1 AND status NOT IN ('healthy', 'unknown')")
        .get(row.key_id) as { last_health_error: string | null } | undefined)
      .find(k => k?.last_health_error);
    if (failingCustom && !chain.some(row => row.platform !== 'custom' && hasUsableKey(row.platform))) {
      throw new DecisionError(
        `The custom decision endpoint failed its key check: ${failingCustom.last_health_error!.slice(0, 300)}`,
        503,
        'no_decision_keys',
      );
    }
    if (chain.some(row => hasUsableKey(row.platform))) {
      throw new DecisionError(
        'Every decision key is cooling down (rate limited or rejected). Try again later.',
        429,
        'decision_keys_cooling_down',
      );
    }
    throw new DecisionError(
      'No decision model is available. Add a Cloudflare or OpenRouter key on the Keys page.',
      503,
      'no_decision_keys',
    );
  }
  // Only statuses the caller can act on pass through: an upstream 401 means
  // OUR provider key failed, not the caller's. A 400 from every model is most
  // likely a malformed request, so it is passed through as one.
  const status = lastError?.status === 429 ? 429 : lastError?.status === 400 || lastError?.status === 422 ? 400 : 502;
  throw new DecisionError(
    `All decision models failed${lastError ? ` (last: ${lastError.message.slice(0, 160)})` : ' (no usable keys)'}.`,
    status,
    lastError?.code,
    status === 429 ? hints.retryAfterMs() : undefined,
  );
}

export function decisionRetryAfterSec(err: DecisionError): number | undefined {
  if (err.retryAfterMs !== undefined) return Math.ceil(err.retryAfterMs / 1000);
  if (err.code === 'quota_exceeded') return secondsUntilNextMonth();
  return undefined;
}

// ── Dashboard ───────────────────────────────────────────────────────────────

export interface DecisionModelView {
  id: number;
  platform: string;
  modelId: string;
  displayName: string;
  priority: number;
  enabled: boolean;
  quotaLabel: string;
  contextWindow: number | null;
  keyCount: number;
  healthyKeyCount: number;
  decisionsThisMonth: number;
  /** Custom rows: the endpoint's wire format (#2148). Null for catalog rows. */
  decisionFormat: CustomDecisionFormat | null;
}

export function listDecisionModels(): DecisionModelView[] {
  const db = getDb();
  const platforms = [...DECISION_PLATFORMS];
  const keyRows = db.prepare(`
    SELECT platform, enabled, status FROM api_keys
     WHERE platform IN (${platforms.map(() => '?').join(', ')})
  `).all(...platforms) as { platform: string; enabled: number; status: string }[];
  const healthy = (k: { enabled: number; status: string }) => k.enabled === 1 && (k.status === 'healthy' || k.status === 'unknown');
  const monthCounts = new Map(
    (db.prepare(`
      SELECT platform, model_id, COUNT(*) AS n FROM decision_requests
       WHERE status = 'ok' AND created_at >= datetime('now', 'start of month')
       GROUP BY platform, model_id
    `).all() as { platform: string; model_id: string; n: number }[]).map(r => [`${r.platform}:${r.model_id}`, r.n]),
  );
  return allDecisionRows().map(row => {
    const meta = parseMeta(row.meta_json);
    const keys = keyRows.filter(k => k.platform === row.platform);
    return {
      id: row.id,
      platform: row.platform,
      modelId: row.model_id,
      displayName: row.display_name,
      priority: row.priority,
      enabled: row.enabled === 1,
      quotaLabel: row.quota_label,
      contextWindow: typeof meta.contextWindow === 'number' ? meta.contextWindow : null,
      keyCount: keys.length,
      healthyKeyCount: keys.filter(healthy).length,
      decisionsThisMonth: monthCounts.get(`${row.platform}:${row.model_id}`) ?? 0,
      decisionFormat: row.platform === 'custom' ? customDecisionFormatOf(row.decision_format) : null,
    };
  });
}

/** Turn a decision model on or off. False when the id is not a decision model. */
export function setDecisionModelEnabled(id: number, enabled: boolean): boolean {
  const info = getDb()
    .prepare('UPDATE media_models SET enabled = ? WHERE id = ? AND modality = ?')
    .run(enabled ? 1 : 0, id, DECISION_MODALITY);
  return info.changes > 0;
}
