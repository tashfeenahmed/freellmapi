import type { Request } from 'express';
import { isLoopbackRequest } from './loopback.js';
import { isLocalDockerSetupRequest } from './docker-local.js';

// Checks shared by the routes that treat a caller on this machine specially:
// the desktop sign-in (routes/auth.ts) and agent linking (routes/agent-link.ts).

export const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function hostnameOf(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function isCrossSite(req: Request): boolean {
  const site = req.headers['sec-fetch-site'];
  if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') return true;
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin !== 'null') {
    let originHost: string;
    try {
      originHost = new URL(origin).hostname.toLowerCase();
    } catch {
      return true;
    }
    if (!LOCAL_HOSTNAMES.has(originHost)) return true;
  }
  return false;
}

// A program on this computer talking to this computer's router. The socket
// decides (loopback, or the host side of a local-only Docker install), a
// localhost Host header rules out DNS rebinding, and a browser page on another
// site is refused.
export function isSameMachineRequest(req: Request): boolean {
  if (!isLoopbackRequest(req) && !isLocalDockerSetupRequest(req)) return false;
  const host = hostnameOf(req.headers.host);
  if (!host || !LOCAL_HOSTNAMES.has(host)) return false;
  return !isCrossSite(req);
}
