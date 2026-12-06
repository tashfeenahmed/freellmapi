// Health webhooks: `key.exhausted` and `provider.down`.
//
// Operators want to hear about two things without watching the dashboard: a key
// that has run out of quota, and a provider host that stopped answering. Both
// are visible in the fallback loop (it classifies every failed attempt), and
// both are noisy by construction — a dead host fails every request for as long
// as it is down, so a naive hook would POST hundreds of times a minute.
//
// Therefore:
//   - classification reuses the existing helpers (isHostConnectionError,
//     isKeyScopedFailure) instead of inventing a second opinion about errors;
//   - one webhook per (kind, subject) per HEALTH_EVENT_DEDUPE_MS, recorded
//     synchronously so a burst of failures schedules exactly one delivery;
//   - the delivery itself is deferred to the next tick, because emitting reads
//     the endpoint table from SQLite and the failure path is the hottest code
//     in the proxy;
//   - alerting can never fail a request: the deferred call swallows errors.
import { isHostConnectionError, isKeyScopedFailure } from '../lib/error-classify.js';
import { emitWebhookEvent, type WebhookEventType } from './webhooks.js';

/** How long one subject stays quiet after a delivery. Long enough that a
 *  provider outage is one page instead of a flood, short enough that a key
 *  refilled by a human is reported again if it drains the same afternoon. */
export const HEALTH_EVENT_DEDUPE_MS = 10 * 60_000;

// Bound on the dedupe table. Entries older than the window are useless, so the
// oldest key is dropped once the map outgrows it — no timer, no leak.
const MAX_TRACKED = 500;

export interface AttemptFailureSignal {
  platform: string;
  keyId: number;
  modelId: string;
  /** classifyAttemptError(err) — the same class the dashboard shows. */
  errorClass: string;
  /** Short human-readable reason, e.g. 'could not connect (ECONNREFUSED)'. */
  detail?: string;
}

const lastEmitted = new Map<string, number>();

type Sink = (type: WebhookEventType, data: Record<string, unknown>) => void;
let sink: Sink = (type, data) => { emitWebhookEvent(type, data); };

/** Test seam: capture deliveries without a socket. Pass null to restore. */
export function __setHealthEventSinkForTests(next: Sink | null): void {
  sink = next ?? ((type, data) => { emitWebhookEvent(type, data); });
}

function shouldEmit(key: string, now: number): boolean {
  const last = lastEmitted.get(key);
  if (last != null && now - last < HEALTH_EVENT_DEDUPE_MS) return false;
  // Re-insert so the map's iteration order stays oldest-first for the prune.
  lastEmitted.delete(key);
  lastEmitted.set(key, now);
  while (lastEmitted.size > MAX_TRACKED) {
    const oldest = lastEmitted.keys().next();
    if (oldest.done) break;
    lastEmitted.delete(oldest.value);
  }
  return true;
}

/**
 * Classify one failed attempt and queue at most one webhook for it. Returns the
 * kinds whose delivery was scheduled (empty for an ordinary failure), which is
 * also what the tests assert on.
 *
 * `err` is `any` on purpose: it goes straight into the shared classifiers,
 * which already accept arbitrary thrown values.
 */
export function noteAttemptFailure(sig: AttemptFailureSignal, err: any, now = Date.now()): WebhookEventType[] {
  const scheduled: WebhookEventType[] = [];
  const queue = (kind: WebhookEventType, subject: string, extra: Record<string, unknown> = {}): void => {
    if (!shouldEmit(`${kind}:${subject}`, now)) return;
    scheduled.push(kind);
    const payload: Record<string, unknown> = {
      platform: sig.platform,
      model: sig.modelId,
      keyId: sig.keyId,
      errorClass: sig.errorClass,
      ...(sig.detail ? { detail: sig.detail } : {}),
      ...extra,
    };
    setImmediate(() => {
      try {
        sink(kind, payload);
      } catch {
        // Alerting must never turn a failed request into a crashed one.
      }
    });
  };
  // A host that refuses, resets or fails to resolve is a provider outage, and
  // every model of the platform sits behind it — hence the platform as subject.
  // 429s, slow answers and 5xx model errors deliberately do NOT qualify: those
  // are the provider's bad minute, and paging on them would cry wolf for the
  // whole free-tier experience.
  if (sig.platform !== 'custom' && isHostConnectionError(err)) {
    queue('provider.down', sig.platform);
    return scheduled;
  }
  // Key-scoped: an empty wallet, a spent daily quota, a revoked key. That key is
  // out of rotation until a human acts, which is worth an interruption; sibling
  // keys are unaffected, so the subject is the key id, not the platform.
  if (isKeyScopedFailure(err)) {
    queue('key.exhausted', String(sig.keyId));
  }
  return scheduled;
}

/** Test-only: forget every dedupe window. */
export function __resetHealthEventsForTests(): void {
  lastEmitted.clear();
}
