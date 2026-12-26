import { getDb } from '../db/index.js';
import { endpoints, megaRankId, parseMegaRanks } from '../providers/daily-gateways.js';
import { PINECONE_RERANKERS, PineconeError, pineconeRerank } from '../providers/pinecone.js';
import { decrypt } from '../lib/crypto.js';
import { parseRetryAfterMs } from '../providers/base.js';
import { parseModelScope, scopeAllows } from '../lib/model-scope.js';
import { checkMonthlyBudget, reserveMonthlyBudget, secondsUntilNextMonth } from './key-budget.js';
import { noteBudgetAlerts } from './budget-alerts.js';
import { markKeyHealthyFromRequest } from './health.js';
import { getClientContext } from '../lib/client-context.js';
import { proxyFetch } from '../lib/proxy.js';

// Default reranking uses Cohere and operator-provided Jina-compatible endpoints.
// MegaNova and Pinecone are separate: their named rankers must be enabled in the
// user's catalog.

export interface RerankResult {
  platform: string;
  modelId: string;
  results: { index: number; relevanceScore: number; document: string }[];
}

export class RerankError extends Error {
  status: number;
  code?: string;
  retryAfterMs?: number;
  constructor(message: string, status: number, code?: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

interface RerankCandidate {
  id: number;
  platform: string;
  key: string;
  baseUrl: string | null;
  /** Parsed api_keys.model_scope_json (#657) — null = unscoped, serves any rerank model. */
  scope: Set<string> | null;
}

/** The model a candidate actually calls for a requested model (same resolution
 *  as callProvider), so the scope gate checks the id the key really serves. */
function effectiveModel(cand: Pick<RerankCandidate, 'platform'>, model?: string): string {
  return model || (cand.platform === 'cohere' ? 'rerank-v3.5' : 'rerank');
}

const FETCH_TIMEOUT_MS = 30_000;
const MAX_DOCUMENTS = 100;

function candidates(model?: string): RerankCandidate[] {
  // MegaNova is explicit-only and must be present in this client's signed catalog.
  const predicate = model === megaRankId
    ? "platform = 'meganova' AND EXISTS (SELECT 1 FROM media_models WHERE platform='meganova' AND model_id=? AND modality='decision' AND enabled=1 AND source='catalog')"
    : model && PINECONE_RERANKERS.has(model)
      // A custom relay may serve the same id, so the default pool stays in the chain.
      ? "(platform IN ('cohere', 'custom') OR platform = 'pinecone' AND EXISTS (SELECT 1 FROM media_models WHERE platform='pinecone' AND model_id=? AND modality='decision' AND enabled=1 AND source='catalog'))"
      : "platform IN ('cohere', 'custom')";
  const rows = getDb().prepare(
    "SELECT id, platform, base_url, priority, created_at, encrypted_key, iv, auth_tag, model_scope_json FROM api_keys WHERE enabled = 1 AND status IN ('healthy', 'unknown') AND " + predicate + " ORDER BY platform, created_at, id",
  ).all(...(predicate.includes('?') ? [model] : [])) as { id: number; platform: string; base_url: string | null; priority: number | null; created_at: string; encrypted_key: string; iv: string; auth_tag: string; model_scope_json: string | null }[];
  // Group by platform (and normalized endpoint for custom) so priority only
  // reorders credentials inside their own endpoint without altering the
  // existing precedence between unrelated endpoints.
  const grouped = new Map<string, typeof rows>();
  for (const row of rows) {
    if (row.platform === 'custom' && !row.base_url) continue;
    const poolKey = row.platform === 'custom'
      ? `custom::${row.base_url!.trim().replace(/\/+$/, '')}`
      : row.platform;
    const bucket = grouped.get(poolKey);
    if (bucket) bucket.push(row);
    else grouped.set(poolKey, [row]);
  }
  const orderedRows: typeof rows = [];
  for (const bucket of grouped.values()) {
    bucket.sort((a, b) => {
      const ap = a.priority && a.priority > 0 ? a.priority : Number.MAX_SAFE_INTEGER;
      const bp = b.priority && b.priority > 0 ? b.priority : Number.MAX_SAFE_INTEGER;
      return ap - bp;
    });
    orderedRows.push(...bucket);
  }
  const out: RerankCandidate[] = [];
  for (const row of orderedRows) {
    try {
      out.push({ id: row.id, platform: row.platform, key: decrypt(row.encrypted_key, row.iv, row.auth_tag), baseUrl: row.base_url, scope: parseModelScope(row.model_scope_json) });
    } catch { /* undecryptable row is not a candidate */ }
  }
  // Custom endpoints (the operator's explicit rerank relays) go first, then a
  // Pinecone key for its own models, then the rest.
  const order = (c: RerankCandidate) => c.platform === 'custom' ? 0 : c.platform === 'pinecone' ? 1 : 2;
  return out.sort((a, b) => order(a) - order(b));
}

async function upstreamError(r: Response): Promise<RerankError> {
  const retryAfterMs = parseRetryAfterMs(r.headers?.get('retry-after') ?? null);
  return new RerankError(`upstream ${r.status}: ${(await r.text()).slice(0, 200)}`, r.status, undefined, retryAfterMs);
}

// Every other inference surface writes its attempts to `requests` (chat via
// logRequest, embeddings/media/decisions via their own loggers), which is
// where the dashboard history and retention sweeper read from. Rerank was the
// only one that served traffic without a row: invisible in analytics, outside
// retention, and with no key attribution when debugging a bad upstream.
// request_type='rerank' follows the media precedent of tagging non-chat
// traffic; the analytics type-count endpoint ignores types it doesn't map.
function logRerankRequest(cand: { platform: string }, keyId: number, modelId: string,
  status: 'success' | 'error', inputTokens: number, latencyMs: number, error: string | null): void {
  try {
    const client = getClientContext();
    getDb().prepare(`
      INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, latency_ms, error, request_type, client_ip, client_user_agent, client_agent)
      VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'rerank', ?, ?, ?)
    `).run(cand.platform, modelId, keyId, status, inputTokens, latencyMs, error, client.ip, client.userAgent, client.agent);
    // Soft budget alert (#1158 follow-on): the ledger trigger fired with this
    // row, so compare the caps once. No-op for uncapped keys.
    if (status === 'success' && keyId != null) noteBudgetAlerts(keyId);
  } catch (e) {
    console.error('Failed to log rerank request:', e);
  }
}

async function callProvider(cand: RerankCandidate, model: string | undefined, query: string,
  documents: string[], topN: number): Promise<{ modelId: string; results: RerankResult['results'] }> {
  if (cand.platform === 'pinecone') {
    try {
      const ranks = await pineconeRerank(cand.key, model!, query, documents, topN);
      return { modelId: model!, results: ranks.map(r => ({ ...r, document: documents[r.index]! })) };
    } catch (err) {
      if (err instanceof PineconeError) throw new RerankError(err.message, err.status, undefined, err.retryAfterMs);
      throw err;
    }
  }
  // Never send a built-in provider credential to a custom base URL.
  const url = cand.platform === 'cohere'
    ? 'https://api.cohere.com/v2/rerank'
    : cand.platform === 'meganova' ? endpoints.meganova + '/rerank' : `${cand.baseUrl!.replace(/\/$/, '')}/rerank`;
  const modelId = model
    || (cand.platform === 'cohere' ? 'rerank-v3.5' : 'rerank');
  // proxyFetch, like every other inference path (#1879): for a custom base URL
  // it re-checks the address on every request and refuses redirects, so a
  // stored base URL cannot send the bearer key to a metadata or internal
  // address. It also applies the configured outbound proxy.
  const res = await proxyFetch(url, {
    method: 'POST', ...(cand.platform === 'meganova' ? {redirect:'error' as const} : {}),
    headers: { Authorization: `Bearer ${cand.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: modelId, query, documents, top_n: topN }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  }, cand.platform, 'unknown', FETCH_TIMEOUT_MS);
  if (cand.platform === 'meganova') {
    if (!res.ok) {await res.body?.cancel(); throw new RerankError('MegaNova rerank HTTP '+res.status,res.status);}
    const ranks=parseMegaRanks(await res.json(),documents.length);
    if (!ranks) throw new RerankError('Invalid MegaNova ranking',502);
    return {modelId, results:ranks.slice(0,topN).map(r=>({...r,document:documents[r.index]!}))};
  }
  if (!res.ok) throw await upstreamError(res);
  const body = await res.json() as { results?: { index?: number; relevance_score?: number; document?: { text?: string } | string }[] };
  if (!Array.isArray(body.results)) throw new RerankError('upstream returned malformed rerank results', 502);
  const results = body.results.map(r => ({
    index: r.index ?? -1,
    relevanceScore: r.relevance_score ?? 0,
    document: typeof r.document === 'string' ? r.document : r.document?.text ?? documents[r.index ?? -1] ?? '',
  })).filter(r => r.index >= 0 && r.index < documents.length);
  // An upstream answer with no in-range hit serves nobody — treat it as a
  // malformed response so the chain moves on to the next provider.
  if (results.length === 0) throw new RerankError('upstream returned no valid rerank hits', 502);
  return { modelId, results };
}

export async function runRerank(requestedModel: string | undefined, query: string, documents: string[],
  topN?: number): Promise<RerankResult> {
  // `auto` means the same as no model, as on every other endpoint.
  const model = requestedModel === 'auto' ? undefined : requestedModel;
  if (documents.length > MAX_DOCUMENTS) {
    throw new RerankError(`Too many documents: ${documents.length} (max ${MAX_DOCUMENTS})`, 400);
  }
  // Per-key model scope (#657), the same wall the chat router and search key
  // pools honour: a relay key scoped to a model group must never be picked to
  // serve a model outside its list. Filter up front so a pool where every key
  // is scoped out reports "no capable key configured" (503) instead of
  // pretending the providers were tried and failed (502).
  const chain = candidates(model).filter(c => scopeAllows(c.scope, effectiveModel(c, model)));
  if (chain.length === 0) {
    throw new RerankError(model === megaRankId ? 'MegaNova reranker is unavailable in this catalog or has no usable key.' : model && PINECONE_RERANKERS.has(model) ? 'No usable key for this reranker, or it is not in your catalog. Add a Pinecone key or a custom rerank endpoint.' : 'No rerank-capable key configured. Add a Cohere key or a custom rerank endpoint.', 503);
  }
  const n = topN ?? documents.length;
  // Rough token estimate (query + documents, ~4 chars/token), the heuristic
  // embeddings log when upstream reports no usage. It sizes both the request
  // row and the monthly-budget admission check: rerank spends real provider
  // quota, so a key at its monthly cap (#1158) must not serve one.
  const estTokens = Math.ceil((query.length + documents.reduce((s, d) => s + d.length, 0)) / 4);

  let budgetBlocked = false;
  let lastError: RerankError | null = null;
  for (const cand of chain) {
    // Check-and-reserve (the search/embeddings semantics): an in-flight rerank
    // holds its estimate so two concurrent reranks can't both pass the gate on
    // a nearly-spent cap. Released the moment the attempt settles.
    const reservation = reserveMonthlyBudget(cand.id, estTokens);
    if (!reservation.allowed) { budgetBlocked = true; continue; }
    const started = Date.now();
    try {
      const out = await callProvider(cand, model, query, documents, n);
      // A served rerank is evidence the key works, the same as a served chat
      // request (#1493) or a served search (#1612). Rerank candidates come
      // from the same 'healthy'/'unknown' pool, so a key that only ever
      // serves reranks had no success signal to lift it out of 'error'.
      markKeyHealthyFromRequest(cand.id);
      logRerankRequest(cand, cand.id, out.modelId, 'success', estTokens, Date.now() - started, null);
      return { platform: cand.platform, modelId: out.modelId, results: out.results };
    } catch (err: any) {
      lastError = err instanceof RerankError ? err : new RerankError(String(err?.message ?? err), 502);
      logRerankRequest(cand, cand.id, model ?? (cand.platform === 'cohere' ? 'rerank-v3.5' : 'rerank'),
        'error', 0, Date.now() - started, lastError.message.slice(0, 300));
    } finally {
      reservation.release();
    }
  }
  if (budgetBlocked && chain.every(c => !checkMonthlyBudget(c.id, estTokens).allowed)) {
    throw new RerankError('All rerank keys are at their monthly budget.', 429, 'quota_exceeded');
  }
  throw new RerankError(
    `All rerank providers failed${lastError ? ` (last: ${lastError.message.slice(0, 160)})` : ''}.`,
    lastError?.status === 429 ? 429 : 502,
    lastError?.code,
    lastError?.status === 429 ? lastError?.retryAfterMs : undefined,
  );
}

/** Whole seconds the client should wait before retrying: the upstream back-off
 *  when the chain was rate limited, else the monthly-budget reset. */
export function rerankRetryAfterSec(err: RerankError): number | undefined {
  if (err.retryAfterMs !== undefined) return Math.ceil(err.retryAfterMs / 1000);
  if (err.code === 'quota_exceeded') return secondsUntilNextMonth();
  return undefined;
}
