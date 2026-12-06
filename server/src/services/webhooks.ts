// Outbound webhook events.
//
// A proxy that runs unattended needs to tell someone when something happens:
// a key ran out of quota, a provider went down, a batch finished. Polling a
// dashboard works for a human at a desk; a webhook wakes whatever already
// handles incidents (Slack, Discord, a workflow engine, a PagerDuty bridge).
//
// Shape: one POST per event, JSON body, `type` + `created` + `data`, which is
// the same envelope OpenAI uses for webhook events so existing handlers can
// read it without a translation layer.
//
// Design choices:
//   - Fire and forget. A webhook receiver being slow or dead must never slow
//     the proxy down or fail a request, so delivery is queued on the next tick
//     with a short timeout and a bounded retry count. Failures are logged, not
//     thrown.
//   - Endpoints are named and stored in settings (webhook_endpoints), so an
//     operator can register several and toggle each. An env var
//     (WEBHOOK_URL) seeds a single default endpoint for container deployments.
//   - Subscriptions per endpoint. An endpoint that only cares about quota does
//     not want a POST per request failure.
//   - No secrets in the payload. The event carries ids and counts, never key
//     material or prompt content.
//
// What is NOT here: inbound webhooks, delivery ordering guarantees, or a
// persistent outbox. This is an alerting channel, not a message bus; the
// events are also in the dashboard's request log if a missed POST matters.

import crypto from 'crypto';
import { getSetting, setSetting } from '../db/index.js';

export const WEBHOOK_ENDPOINTS_SETTING = 'webhook_endpoints';

export const WEBHOOK_EVENT_TYPES = [
  'request.failed',
  'key.exhausted',
  'provider.down',
  'batch.completed',
  'cache.milestone',
] as const;

export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

export interface WebhookEndpoint {
  id: string;
  url: string;
  enabled: boolean;
  /** Empty = every event type. */
  events: WebhookEventType[];
  createdAtMs: number;
}

export interface WebhookEvent {
  id: string;
  type: WebhookEventType;
  created: number;
  data: Record<string, unknown>;
}

function nowMs(): number {
  return Date.now();
}

/** Endpoints from settings, plus the env-seeded default when none is stored. */
export function listWebhookEndpoints(): WebhookEndpoint[] {
  let raw: string | undefined;
  try {
    raw = getSetting(WEBHOOK_ENDPOINTS_SETTING);
  } catch {
    raw = undefined;
  }
  if (raw && raw.trim() !== '') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter(isEndpoint);
    } catch {
      // a corrupt setting must not break alerting delivery entirely
    }
  }
  const envUrl = process.env.WEBHOOK_URL?.trim();
  if (!envUrl) return [];
  return [{ id: 'env', url: envUrl, enabled: true, events: [], createdAtMs: 0 }];
}

function isEndpoint(value: unknown): value is WebhookEndpoint {
  const v = value as WebhookEndpoint;
  return typeof v?.url === 'string' && typeof v?.id === 'string';
}

/** Validate a URL before it is stored: http(s) only, so a typo cannot make the
 *  server attempt file:// or similar on every event. */
export function isDeliverableUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function addWebhookEndpoint(input: { url: string; events?: string[]; enabled?: boolean }): WebhookEndpoint {
  if (!isDeliverableUrl(input.url)) throw new Error('webhook url must be an http(s) URL');
  const events = (input.events ?? []).filter((e): e is WebhookEventType =>
    (WEBHOOK_EVENT_TYPES as readonly string[]).includes(e));
  const endpoint: WebhookEndpoint = {
    id: `wh_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
    url: input.url,
    enabled: input.enabled !== false,
    events,
    createdAtMs: nowMs(),
  };
  const existing = listWebhookEndpoints().filter(e => e.id !== 'env');
  setSetting(WEBHOOK_ENDPOINTS_SETTING, JSON.stringify([...existing, endpoint]));
  return endpoint;
}

export function removeWebhookEndpoint(id: string): boolean {
  const existing = listWebhookEndpoints().filter(e => e.id !== 'env');
  const kept = existing.filter(e => e.id !== id);
  if (kept.length === existing.length) return false;
  setSetting(WEBHOOK_ENDPOINTS_SETTING, JSON.stringify(kept));
  return true;
}

/** Endpoints that asked for this event type (empty subscription = all). */
export function endpointsFor(type: WebhookEventType): WebhookEndpoint[] {
  return listWebhookEndpoints().filter(endpoint =>
    endpoint.enabled && (endpoint.events.length === 0 || endpoint.events.includes(type)));
}

/** Build the envelope. Pure, so the wire shape is testable without a socket. */
export function buildWebhookEvent(type: WebhookEventType, data: Record<string, unknown>, now = nowMs()): WebhookEvent {
  return {
    id: `evt_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
    type,
    created: Math.floor(now / 1000),
    data,
  };
}

// One delivery queue for the process, drained on the next tick. A burst (a
// provider going down fails many requests at once) must not open a socket per
// failure, and must not block the event loop.
const WEBHOOK_TIMEOUT_MS = 5_000;
const MAX_ATTEMPTS = 3;

interface PendingDelivery {
  endpoint: WebhookEndpoint;
  event: WebhookEvent;
  attempt: number;
}

const queue: PendingDelivery[] = [];
let drainScheduled = false;

// In-memory delivery counters, exposed by GET /api/webhooks for a
// 'is my alerting working?' check.
let delivered = 0;
let failed = 0;

export function getWebhookStats(): { delivered: number; failed: number; queued: number } {
  return { delivered, failed, queued: queue.length };
}

function scheduleDrain(): void {
  if (drainScheduled) return;
  drainScheduled = true;
  setImmediate(() => {
    drainScheduled = false;
    void drain();
  });
}

async function drain(): Promise<void> {
  while (queue.length > 0) {
    const job = queue.shift() as PendingDelivery;
    await deliver(job);
  }
}

async function deliver(job: PendingDelivery): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
  timer.unref?.();
  try {
    const res = await fetch(job.endpoint.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'freellmapi-webhook/1' },
      body: JSON.stringify(job.event),
      signal: controller.signal,
    });
    if (res.ok) {
      delivered += 1;
      return;
    }
    retryOrDrop(job, `HTTP ${res.status}`);
  } catch (err) {
    retryOrDrop(job, (err as Error).message);
  } finally {
    clearTimeout(timer);
  }
}

function retryOrDrop(job: PendingDelivery, reason: string): void {
  if (job.attempt + 1 >= MAX_ATTEMPTS) {
    failed += 1;
    console.warn(`[webhook] giving up on ${job.event.type} -> ${job.endpoint.id}: ${reason}`);
    return;
  }
  queue.push({ ...job, attempt: job.attempt + 1 });
}

/**
 * Queue one event for every subscribed endpoint. Returns how many deliveries
 * were scheduled, so a caller (or a test) can assert on fan-out without
 * waiting on the network.
 */
export function emitWebhookEvent(type: WebhookEventType, data: Record<string, unknown> = {}): number {
  const targets = endpointsFor(type);
  if (targets.length === 0) return 0;
  const event = buildWebhookEvent(type, data);
  for (const endpoint of targets) queue.push({ endpoint, event, attempt: 0 });
  scheduleDrain();
  return targets.length;
}

/** Test-only: drop everything (queued deliveries and counters). */
export function __resetWebhooksForTests(): void {
  queue.length = 0;
  delivered = 0;
  failed = 0;
}

/** Test-only: drain the queue inline instead of on the next tick. */
export async function __drainWebhooksForTests(): Promise<void> {
  await drain();
}
