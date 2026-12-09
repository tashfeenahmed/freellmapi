import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';
import { extractApiToken } from '../routes/proxy.js';
import { resolveAuth } from '../lib/system-prompt.js';
import { validateUrlToken } from '../services/url-tokens.js';
import { isLoopbackRequest } from '../lib/loopback.js';

// Fixed-window rate limiter for the public inference surfaces (#35, item #6).
//
// The /v1 surface authenticates with an inference credential but has no
// password login like the dashboard does, so without this an attacker who can
// reach the server could brute-force the key or flood upstream providers. Once
// the cap is exceeded it returns a standard OpenAI-shaped 429.
//
// Callers are told apart by credential, not by IP (Bug 1). Every coding agent
// on this machine reaches the gateway from 127.0.0.1, so one per-IP bucket made
// them starve each other. A request with a valid credential (unified key,
// client-profile key, URL token) counts against that credential's own bucket.
// Only requests with a missing or invalid credential, the brute-force case,
// count per IP, and loopback peers skip that IP limit. Model listing and token
// counting, which agents poll between turns, get their own, larger
// per-credential bucket so they don't use up the budget for real work.
//
// Env, read when the limiter is created:
//   PROXY_RATE_LIMIT_RPM              per credential (default 120); 0 turns the limiter off
//   PROXY_RATE_LIMIT_UNAUTH_RPM       per IP, missing/invalid key (default: PROXY_RATE_LIMIT_RPM)
//   PROXY_RATE_LIMIT_LIGHT_RPM        per credential, models + token counting (default 600)
//   PROXY_RATE_LIMIT_EXEMPT_LOOPBACK  false = loopback peers are IP-limited too (default true)

const WINDOW_MS = 60_000;
const DEFAULT_RPM = 120;
const DEFAULT_LIGHT_RPM = 600;
// Bound the bucket map so a flood of distinct (e.g. spoofed) source addresses
// can't grow it without limit; expired entries are pruned opportunistically.
const MAX_TRACKED_IPS = 10_000;

interface WindowState {
  count: number;
  resetAt: number;
}

function parseRpm(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function parseLimit(): number {
  return parseRpm('PROXY_RATE_LIMIT_RPM', DEFAULT_RPM);
}

function parseFlag(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (raw === 'false' || raw === '0' || raw === 'no' || raw === 'off') return false;
  if (raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on') return true;
  return fallback;
}

export interface ProxyRateLimitOptions {
  /** Per-IP limit for a missing or invalid credential. Default: PROXY_RATE_LIMIT_UNAUTH_RPM, else the main limit. */
  unauthRpm?: number;
  /** Per-credential limit for model listing and token counting. Default: PROXY_RATE_LIMIT_LIGHT_RPM, else 600. */
  lightRpm?: number;
  /** Loopback peers skip the per-IP limit. Default: PROXY_RATE_LIMIT_EXEMPT_LOOPBACK, else true. */
  exemptLoopback?: boolean;
  /** Also read Gemini's ?key= query credential (the /v1beta surface only). */
  queryKey?: boolean;
}

const tokenDigest = (token: string): string =>
  crypto.createHash('sha256').update(token).digest('hex').slice(0, 32);

/**
 * The bucket of the request's inference credential, or null when it carries
 * none or an invalid one. Read the way the surfaces authenticate: the URL
 * token of /v1/t/:token, else the Bearer / x-api-key / x-goog-api-key header,
 * else (Gemini only) ?key=. A lookup that throws counts as no credential, so
 * the request falls back to the per-IP limit.
 */
export function proxyCredentialBucket(req: Request, opts: { queryKey?: boolean } = {}): string | null {
  try {
    const urlToken = typeof req.params?.token === 'string' ? req.params.token : '';
    if (urlToken) return validateUrlToken(urlToken) ? `url:${tokenDigest(urlToken)}` : null;
    let token = extractApiToken(req);
    if (!token && opts.queryKey && typeof req.query?.key === 'string') token = req.query.key.trim() || undefined;
    const auth = resolveAuth(token);
    if (!auth) return null;
    return auth.kind === 'profile' ? `profile:${auth.profileId}` : 'unified';
  } catch {
    return null;
  }
}

/** Model listing and token counting: what agents poll between turns. */
export function isLightProxyRequest(req: Request): boolean {
  const path = (req.originalUrl ?? req.url ?? '').split('?')[0] ?? '';
  if (/\/count_tokens$/.test(path) || /:countTokens$/.test(path)) return true;
  if (/\/api\/(tags|version|show)$/.test(path)) return true;
  return req.method === 'GET' && /\/models(\/.*)?$/.test(path);
}

export function createProxyRateLimiter(rpmLimit?: number, opts: ProxyRateLimitOptions = {}) {
  const limit = rpmLimit !== undefined ? Math.floor(Math.max(0, rpmLimit)) : parseLimit();
  const unauthLimit = opts.unauthRpm !== undefined
    ? Math.floor(Math.max(0, opts.unauthRpm))
    : parseRpm('PROXY_RATE_LIMIT_UNAUTH_RPM', limit);
  const lightLimit = opts.lightRpm !== undefined
    ? Math.floor(Math.max(0, opts.lightRpm))
    : parseRpm('PROXY_RATE_LIMIT_LIGHT_RPM', DEFAULT_LIGHT_RPM);
  const exemptLoopback = opts.exemptLoopback ?? parseFlag('PROXY_RATE_LIMIT_EXEMPT_LOOPBACK', true);
  const windows = new Map<string, WindowState>();

  function charge(bucket: string, bucketLimit: number, res: Response, next: NextFunction): void {
    const now = Date.now();

    let state = windows.get(bucket);
    if (!state || now >= state.resetAt) {
      state = { count: 0, resetAt: now + WINDOW_MS };
      windows.set(bucket, state);
    }
    state.count += 1;

    if (windows.size > MAX_TRACKED_IPS) {
      for (const [key, value] of windows) {
        if (now >= value.resetAt) windows.delete(key);
      }
    }

    res.setHeader('X-RateLimit-Limit', String(bucketLimit));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, bucketLimit - state.count)));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(state.resetAt / 1000)));

    if (state.count > bucketLimit) {
      const retryAfter = Math.max(1, Math.ceil((state.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: {
          message: `Rate limit exceeded: more than ${bucketLimit} requests per minute. Retry in ${retryAfter}s.`,
          type: 'rate_limit_error',
        },
      });
      return;
    }

    next();
  }

  return function proxyRateLimit(req: Request, res: Response, next: NextFunction): void {
    if (limit === 0) {
      next();
      return;
    }

    const credential = proxyCredentialBucket(req, opts);
    if (credential !== null) {
      const light = isLightProxyRequest(req);
      const bucketLimit = light ? lightLimit : limit;
      if (bucketLimit === 0) {
        next();
        return;
      }
      charge(`${light ? 'light' : 'key'}:${credential}`, bucketLimit, res, next);
      return;
    }

    if (unauthLimit === 0 || (exemptLoopback && isLoopbackRequest(req))) {
      next();
      return;
    }
    charge(`ip:${req.ip ?? req.socket.remoteAddress ?? 'unknown'}`, unauthLimit, res, next);
  };
}

// Per-IP fixed-window rate limiter for the /api/* admin surface.
//
// This is a flood guard, not the brute-force guard: dashboard login already has
// its own per-email lockout (routes/auth.ts), and the admin endpoints that
// re-verify a password — GET /api/keys/export and POST /api/keys/:id/reveal —
// get their own much tighter limiters mounted in app.ts. The broad cap therefore has to clear normal
// dashboard traffic with room to spare. Opening the dashboard fans out across
// keys, health, models, analytics, settings and profiles, and several of those
// poll, so a single user legitimately spends dozens of requests a minute.
//
// Tune with ADMIN_RATE_LIMIT_RPM (requests per minute per IP); 0 disables it.
const ADMIN_DEFAULT_RPM = 600;

function parseAdminLimit(): number {
  const raw = process.env.ADMIN_RATE_LIMIT_RPM;
  if (raw === undefined || raw.trim() === '') return ADMIN_DEFAULT_RPM;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return ADMIN_DEFAULT_RPM;
  return Math.floor(n);
}

export function createAdminRateLimiter(rpm?: number) {
  const limit = rpm !== undefined ? Math.floor(Math.max(0, rpm)) : parseAdminLimit();
  const windows = new Map<string, WindowState>();

  return function adminRateLimit(req: Request, res: Response, next: NextFunction): void {
    if (limit === 0) {
      next();
      return;
    }

    const now = Date.now();
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';

    let state = windows.get(ip);
    if (!state || now >= state.resetAt) {
      state = { count: 0, resetAt: now + WINDOW_MS };
      windows.set(ip, state);
    }
    state.count += 1;

    if (windows.size > MAX_TRACKED_IPS) {
      for (const [key, value] of windows) {
        if (now >= value.resetAt) windows.delete(key);
      }
    }

    res.setHeader('X-RateLimit-Limit', String(limit));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, limit - state.count)));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(state.resetAt / 1000)));

    if (state.count > limit) {
      const retryAfter = Math.max(1, Math.ceil((state.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: {
          message: `Rate limit exceeded: more than ${limit} requests per minute. Retry in ${retryAfter}s.`,
          type: 'rate_limit_error',
        },
      });
      return;
    }

    next();
  };
}
