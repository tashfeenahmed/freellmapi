import { apifyClient, fail } from './apify-run.js';

// Pin the actual Actor build, not just its mutable Store name: a different
// embedding space of the same dimension would silently corrupt vector indexes.
const ACTOR = '6uloxyKHk56CFpj3O';
const BUILD = '0.0.13';
const MODEL = 'nomic-embed-text-v1.5';
const CAP = 0.025;

export async function apifyEmbed(model: string, key: string, inputs: string[], dimensions: number, query = false) {
  if (!key || key === 'no-key') return fail('Apify token required', 401);
  if (model !== MODEL || dimensions !== 768) return fail('Unsupported Apify embedding model or dimensions', 400);
  if (!inputs.length || inputs.length > 128) return fail('Apify accepts 1–128 texts per batch', 400);
  const { json, requireFreeCredit, submit } = apifyClient(key, 'embedding', AbortSignal.timeout(130_000));
  await requireFreeCredit(CAP);
  const { data: actor } = await json<{ data?: { id?: string; isPublic?: boolean; actorPermissionLevel?: string;
    pricingInfos?: { pricingModel?: string }[] | null } }>('/v2/acts/' + ACTOR);
  if (actor?.id !== ACTOR || actor.isPublic !== true || actor.actorPermissionLevel !== 'LIMITED_PERMISSIONS' ||
      !(actor.pricingInfos == null || (Array.isArray(actor.pricingInfos) && actor.pricingInfos.every(p => p?.pricingModel === 'FREE'))))
    return fail('Apify embedding Actor is no longer a compute-only, limited-permission route', 403);
  const ids = inputs.map((_, i) => 'input_' + i);
  const { store } = await submit(ACTOR, 100, CAP, {
    jsonData: Object.fromEntries(inputs.map((text, i) => [ids[i], text])), taskType: query ? 'search_query' : 'search_document',
  }, 1024, ACTOR, BUILD);
  const record = await json<Record<string, unknown>>('/v2/key-value-stores/' + store + '/records/embeddings', undefined, 4_000_000);
  const raw = record?.embeddings ?? record;
  if (!raw || typeof raw !== 'object' || Object.keys(raw).length !== ids.length) return fail('Incomplete Apify embedding batch');
  const vectors = ids.map(id => {
    const v = (raw as Record<string, unknown>)[id];
    if (!Array.isArray(v) || v.length !== dimensions || !v.every(Number.isFinite) || !v.some(n => n !== 0))
      return fail('Invalid Apify embedding vector');
    return v as number[];
  });
  return { vectors, inputTokens: null };
}
