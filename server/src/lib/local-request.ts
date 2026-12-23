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

// The names a client on this machine or its private network uses to reach the
// router. A DNS-rebinding page has to use a public name it controls, and that
// is the name it sends, so anything else is refused. The rule is the one real
// Ollama applies: IP literals, localhost, and the localhost/local/internal
// suffixes (host.docker.internal is how a container reaches this machine). No
// Host header at all is an old HTTP client, never a browser.
export function hasPrivateHostHeader(req: { headers: { host?: string } }): boolean {
  if (!req.headers.host) return true;
  const host = hostnameOf(req.headers.host);
  if (!host) return false;
  if (host.startsWith('[') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return true;
  return /(?:^|\.)(?:localhost|local|internal)$/.test(host.replace(/\.$/, ''));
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
