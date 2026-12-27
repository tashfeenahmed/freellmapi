import { randomUUID } from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';
import type { NextFunction, Request, Response } from 'express';
import { classifyClientAgent, type ClientAgent } from './client-classifier.js';
import type { PresetStrategy } from '../services/scoring.js';

export interface ClientContext {
  ip: string | null;
  userAgent: string | null;
  agent: ClientAgent | null;
  /** The preset a decision model picked for this request (#1354), read by the
   *  router while the 'decision' strategy is active. Unset = Balanced. */
  routingStrategy?: PresetStrategy;
  /** The caller's X-Request-Id, or a generated one. Also stamped on every log
   *  line that this request writes (#2601). */
  requestId?: string;
  /** The client profile (#411) the request authenticated as, or null/unset for
   *  the unified key. Set by resolveAuth() once the key is resolved, so every
   *  logRequest() row of the request can name which client sent it. */
  clientProfileId?: number | null;
}

// Request-scoped caller identity, readable from anywhere below the middleware
// without threading parameters through every logRequest() call site (the chat
// proxy, responses, anthropic, fusion, embeddings and media paths all log).
const storage = new AsyncLocalStorage<ClientContext>();

// Resolve the client IP. With Express's `trust proxy` disabled (the default),
// this is the socket peer address and a spoofed X-Forwarded-For from a LAN
// client is ignored. When TRUST_PROXY (#1024) opts into trusting a reverse
// proxy, `req.ip` walks the configured trusted-proxy chain and returns the
// first untrusted address — instead of trusting the leftmost caller-supplied
// X-Forwarded-For value, which would let any direct caller spoof it.
function resolveClientIp(req: Request): string | null {
  const raw = req.ip ?? req.socket.remoteAddress ?? null;
  // Normalize IPv4-mapped IPv6 ("::ffff:192.168.0.5" -> "192.168.0.5").
  return raw?.replace(/^::ffff:/i, '') ?? null;
}

// Privacy opt-out: REQUEST_ANALYTICS_LOG_CLIENT=false stores nulls instead of
// the caller's IP/UA. Read per request (not at module load) so tests and
// embedders can toggle it without re-importing.
function clientLoggingEnabled(): boolean {
  return process.env.REQUEST_ANALYTICS_LOG_CLIENT !== 'false';
}

export function resolveRequestId(req: Request): string {
  const raw = req.headers['x-request-id'];
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  return value || (storage.getStore()?.requestId ?? randomUUID());
}

export function clientContextMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const requestId = resolveRequestId(req);
  if (!clientLoggingEnabled()) {
    storage.run({ ip: null, userAgent: null, agent: null, requestId }, next);
    return;
  }
  const ua = req.headers['user-agent'];
  storage.run({
    ip: resolveClientIp(req),
    userAgent: typeof ua === 'string' ? ua.slice(0, 256) : null,
    agent: classifyClientAgent(req),
    requestId,
  }, next);
}

export function getClientContext(): ClientContext {
  return storage.getStore() ?? { ip: null, userAgent: null, agent: null };
}

/** Record this request's decision-picked preset (#1354). A no-op outside a
 *  request scope (tests, background work), which then routes as Balanced. */
export function setRequestRoutingStrategy(strategy: PresetStrategy | undefined): void {
  const store = storage.getStore();
  if (store) store.routingStrategy = strategy;
}

/** Record which client profile authenticated this request, for the request
 *  log. A no-op outside a request scope (tests, background work). Stored even
 *  when REQUEST_ANALYTICS_LOG_CLIENT=false: it is the operator's own key id,
 *  not caller network data. */
export function setRequestClientProfile(profileId: number | null): void {
  const store = storage.getStore();
  if (store) store.clientProfileId = profileId;
}
