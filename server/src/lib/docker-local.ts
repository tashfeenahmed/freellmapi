import { readFileSync } from 'node:fs';
import { isLoopbackAddress } from './loopback.js';

// First-run setup from the host of a local-only Docker install.
//
// The default docker-compose.yml publishes the port on the host's 127.0.0.1
// only, so nothing outside that machine can reach it. Inside the container a
// browser on the host does not look like loopback: Docker hands its connection
// over from the network's gateway address. Without help that browser would need
// the one-time setup code, although it is as local as the desktop app's.
//
// This module decides that case. It is used ONLY by POST /api/auth/setup (and
// the boot log that describes it); every other loopback check keeps using
// isLoopbackRequest. All of these must hold:
//  - FREELLMAPI_INSTALL_METHOD=docker (set by the official image).
//  - FREELLMAPI_HOST_BIND, which docker-compose.yml sets from the same HOST_BIND
//    it publishes the port on, is a loopback address. Missing (plain
//    `docker run`, an older compose file), 0.0.0.0 or a LAN address: no.
//  - The socket peer is the container's default gateway, which is what
//    published-port traffic from the host looks like. Another container on
//    the compose network (watchtower, a reverse proxy container) connects from
//    its own address and is refused.
//  - No proxy header names a client that is not loopback (X-Forwarded-For,
//    Forwarded, X-Real-IP). A same-host reverse proxy that sends none of them
//    still passes; that trade-off is accepted and documented.

let gatewayOverride: string | null | undefined;
let cachedGateway: string | null | undefined;

// Default IPv4 gateway from /proc/net/route text: the row whose destination is
// 00000000, gateway in little-endian hex. Null when there is none.
export function parseDefaultGateway(routeText: string): string | null {
  for (const line of routeText.split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 3 || cols[1] !== '00000000') continue;
    const hex = cols[2];
    if (!/^[0-9A-Fa-f]{8}$/.test(hex) || hex === '00000000') continue;
    const bytes = [6, 4, 2, 0].map((i) => parseInt(hex.slice(i, i + 2), 16));
    return bytes.join('.');
  }
  return null;
}

export function containerDefaultGateway(): string | null {
  if (gatewayOverride !== undefined) return gatewayOverride;
  if (cachedGateway === undefined) {
    try {
      cachedGateway = parseDefaultGateway(readFileSync('/proc/net/route', 'utf8'));
    } catch {
      cachedGateway = null;
    }
  }
  return cachedGateway;
}

// Tests only: pin the gateway (null = none), or undefined to read the system.
export function setContainerGatewayForTests(value: string | null | undefined): void {
  gatewayOverride = value;
}

const stripMapped = (address: string): string =>
  address.startsWith('::ffff:') ? address.slice(7) : address;

const unbracket = (value: string): string => {
  const v = value.trim();
  return v.startsWith('[') && v.endsWith(']') ? v.slice(1, -1) : v;
};

// The compose file publishes on 127.0.0.0/8 or ::1 (also written [::1]).
// `localhost` is not accepted because compose itself rejects it.
export function isLocalOnlyDockerInstall(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.FREELLMAPI_INSTALL_METHOD !== 'docker') return false;
  const bind = env.FREELLMAPI_HOST_BIND;
  if (!bind) return false;
  return isLoopbackAddress(unbracket(bind));
}

const headerText = (value: string | string[] | undefined): string =>
  Array.isArray(value) ? value.join(',') : (value ?? '');

// Any proxy header that names a client which is not loopback withdraws the
// exemption. Every hop counts, not only the right-most: a caller can only make
// its own request stricter this way.
function namesRemoteClient(headers: Record<string, string | string[] | undefined>): boolean {
  const xff = headerText(headers['x-forwarded-for']).split(',').map((h) => h.trim()).filter(Boolean);
  if (xff.some((hop) => !isLoopbackAddress(unbracket(hop)))) return true;

  const realIp = headerText(headers['x-real-ip']).trim();
  if (realIp && !isLoopbackAddress(unbracket(realIp))) return true;

  const forwarded = headerText(headers['forwarded']).trim();
  if (forwarded) {
    const fors = [...forwarded.matchAll(/for\s*=\s*("?)([^;,"]*)\1/gi)].map((m) => m[2].trim());
    // A Forwarded header with no readable for= value is not trusted either.
    if (fors.length === 0) return true;
    for (const value of fors) {
      // for="[::1]:1234" or for=127.0.0.1 (a port only appears with brackets for IPv6).
      const host = value.startsWith('[') ? value.slice(1, value.indexOf(']')) : value.split(':').length === 2 ? value.split(':')[0] : value;
      if (!isLoopbackAddress(host)) return true;
    }
  }
  return false;
}

export function isLocalDockerSetupRequest(
  req: {
    socket?: { remoteAddress?: string };
    headers: Record<string, string | string[] | undefined>;
  },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isLocalOnlyDockerInstall(env)) return false;
  const gateway = containerDefaultGateway();
  if (!gateway) return false;
  const peer = stripMapped((req.socket?.remoteAddress ?? '').trim());
  if (peer !== gateway) return false;
  return !namesRemoteClient(req.headers);
}
