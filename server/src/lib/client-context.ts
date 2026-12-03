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
  /** Which gateway API key authenticated this request: 0 = unified key,
   *  n = client_profiles.id, unset = none (yet). Set by resolveAuth and
   *  written to requests.client_api_key_id by logRequest. */
  apiKeyId?: number;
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

export function clientContextMiddleware(req: Request, _res: Response, next: NextFunction): void {
  if (!clientLoggingEnabled()) {
    storage.run({ ip: null, userAgent: null, agent: null }, next);
    return;
  }
  const ua = req.headers['user-agent'];
  storage.run({
    ip: resolveClientIp(req),
    userAgent: typeof ua === 'string' ? ua.slice(0, 256) : null,
    agent: classifyClientAgent(req),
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

/** Record which gateway API key authenticated this request. Recorded even when
 *  client IP logging is opted out: it is the caller's own credential, not
 *  personal data, and per-key usage depends on it. No-op outside a request. */
export function setRequestApiKey(apiKeyId: number): void {
  const store = storage.getStore();
  if (store) store.apiKeyId = apiKeyId;
}
