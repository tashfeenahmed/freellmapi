import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';

// Linking an agent on this computer to the router.
//
// The setup MCP (`npx freellmapi mcp`) needs the unified key, and the user
// should not have to paste it into a chat to hand it over. So it works like a
// TV sign-in: the agent's process starts a request and gets a secret plus a
// short code, the user sees the same code in the signed-in dashboard and
// approves it, and the process trades its secret for the key once.
//
// Requests live in memory only: they last minutes, and a restart should drop
// them.

export const AGENT_LINK_TTL_MS = 10 * 60_000;
const MAX_PENDING = 10;
// No 0/O, 1/I/L or U: the user compares this by eye.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';

type Status = 'pending' | 'approved' | 'denied';

interface LinkRequest {
  id: string;
  secretHash: Buffer;
  code: string;
  client: string;
  status: Status;
  expiresAtMs: number;
}

const requests = new Map<string, LinkRequest>();

const hash = (secret: string): Buffer => createHash('sha256').update(secret).digest();

function prune(now: number): void {
  for (const [id, request] of requests) if (request.expiresAtMs <= now) requests.delete(id);
}

function newCode(): string {
  const pick = () => Array.from({ length: 4 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
  return `${pick()}-${pick()}`;
}

// The name is whatever the caller claims, and the dashboard shows it.
export function cleanClientName(value: unknown): string {
  const name = typeof value === 'string' ? value.replace(/[^\p{L}\p{N} ._()/-]/gu, '').replace(/\s+/g, ' ').trim() : '';
  return name.slice(0, 40) || 'MCP client';
}

export function startAgentLink(client: unknown, now = Date.now()) {
  prune(now);
  // Oldest out, so a caller that keeps starting requests cannot lock the user
  // out of a new one.
  while (requests.size >= MAX_PENDING) requests.delete(requests.keys().next().value as string);
  const secret = randomBytes(32).toString('base64url');
  const request: LinkRequest = {
    id: randomUUID(),
    secretHash: hash(secret),
    code: newCode(),
    client: cleanClientName(client),
    status: 'pending',
    expiresAtMs: now + AGENT_LINK_TTL_MS,
  };
  requests.set(request.id, request);
  return { id: request.id, secret, code: request.code, expiresInSec: Math.floor(AGENT_LINK_TTL_MS / 1000) };
}

/** What the dashboard shows. Null when unknown, expired or already used. */
export function viewAgentLink(id: string, now = Date.now()) {
  prune(now);
  const request = requests.get(id);
  return request ? { code: request.code, client: request.client, status: request.status } : null;
}

/** Record the user's answer. False when there is no pending request. */
export function decideAgentLink(id: string, approve: boolean, now = Date.now()): boolean {
  prune(now);
  const request = requests.get(id);
  if (!request || request.status !== 'pending') return false;
  request.status = approve ? 'approved' : 'denied';
  return true;
}

/** The agent's side. An answer is handed out once, then forgotten. A wrong
 *  secret reads the same as an unknown request. */
export function pollAgentLink(id: string, secret: string, now = Date.now()): Status | 'expired' {
  prune(now);
  const request = requests.get(id);
  if (!request || !timingSafeEqual(request.secretHash, hash(secret))) return 'expired';
  if (request.status !== 'pending') requests.delete(id);
  return request.status;
}

export function resetAgentLinksForTests(): void {
  requests.clear();
}
