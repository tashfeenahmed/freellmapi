import { setTimeout as sleep } from 'node:timers/promises';
import { proxyFetch } from '../lib/proxy.js';
import { APIFY_ORIGIN } from '../providers/apify.js';

export class ApifyRunError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
export const fail = (message: string, status = 502): never => { throw new ApifyRunError(message, status); };
const opaqueId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9]{1,64}$/.test(value);
type Job = { actId?: string; id?: string; status?: string; defaultDatasetId?: string; defaultKeyValueStoreId?: string };

async function bytes(r: Response, cap: number): Promise<Buffer> {
  if (!r.body || Number(r.headers.get('content-length')) > cap) {
    await r.body?.cancel(); return fail('Missing or oversized Apify response');
  }
  const reader = r.body.getReader(), chunks: Buffer[] = []; let length = 0;
  try {
    for (;;) {
      const part = await reader.read(); if (part.done) break;
      length += part.value.length;
      if (length > cap) { await reader.cancel(); return fail('Oversized Apify response'); }
      chunks.push(Buffer.from(part.value));
    }
    return Buffer.concat(chunks, length);
  } finally { reader.releaseLock(); }
}

export function apifyClient(key: string, kind: 'video' | 'image' | 'embedding', signal: AbortSignal) {
  async function call(path: string, body?: object) {
    signal.throwIfAborted();
    const r = await proxyFetch(APIFY_ORIGIN + path, {
      method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal, redirect: 'error',
    }, 'apify', kind, 45_000);
    if (!r.ok) { await r.body?.cancel(); return fail('Apify returned HTTP ' + r.status, r.status); }
    return r;
  }
  async function json<T>(path: string, body?: object, limit = 512 * 1024): Promise<T> {
    return JSON.parse((await bytes(await call(path, body), limit)).toString('utf8')) as T;
  }
  async function requireFreeCredit(chargeCap: number) {
    const [me, limits] = await Promise.all([
      json<{data?: {plan?: string | {id?: string; name?: string}; isPaying?: boolean}}>('/v2/users/me'),
      json<{data?: {limits?: {maxMonthlyUsageUsd?: number}; current?: {monthlyUsageUsd?: number}}}>('/v2/users/me/limits'),
    ]);
    const cap = limits.data?.limits?.maxMonthlyUsageUsd, used = limits.data?.current?.monthlyUsageUsd;
    const plan = me.data?.plan;
    if ((typeof plan === 'string' ? plan : plan?.id ?? plan?.name)?.toUpperCase() !== 'FREE' || me.data?.isPaying !== false ||
        typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0 || cap > 5 ||
        typeof used !== 'number' || !Number.isFinite(used) || used < 0 || cap - used < chargeCap)
      return fail('Apify requires enough included credit on a hard-capped Free account', 429);
  }

  async function submit(actor: string, timeoutSeconds: number, cap: number, input: object, memoryMb?: number, expectedActorId?: string, build?: string) {
    let job = (await json<{data?:Job}>('/v2/acts/' + actor + '/runs?timeout=' + timeoutSeconds +
      (memoryMb ? '&memory=' + memoryMb : '') + (build ? '&build=' + encodeURIComponent(build) : '') +
      '&maxTotalChargeUsd=' + cap + '&permissionLevel=LIMITED_PERMISSIONS', input)).data;
    const runId = job?.id;
    if (!opaqueId(runId) || (expectedActorId && job?.actId !== expectedActorId)) return fail('Invalid Apify run ID');
    while (job?.status === 'RUNNING' || job?.status === 'READY') {
      await sleep(3000, undefined, { signal });
      job = (await json<{data?:Job}>('/v2/actor-runs/' + runId)).data;
      if (job?.id !== runId || (expectedActorId && job.actId !== expectedActorId)) return fail('Mismatched Apify run');
    }
    if (job?.status !== 'SUCCEEDED' || !opaqueId(job.defaultDatasetId) || !opaqueId(job.defaultKeyValueStoreId))
      return fail('Apify ' + kind + ' job did not complete');
    return { store: job.defaultKeyValueStoreId, dataset: job.defaultDatasetId };
  }
  return { json, requireFreeCredit, submit, download: async (path: string, limit: number) => bytes(await call(path), limit) };
}
