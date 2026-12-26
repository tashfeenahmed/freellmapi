import { probeGateway } from '../doctor.js';
import { canonicalRoot } from './state.js';

// Talking to the router: finding it, linking to it, and calling its /mcp.

// Docker and server installs, then the desktop app.
export const DEFAULT_URLS = ['http://127.0.0.1:3001', 'http://127.0.0.1:31415'];

/** Why the router did not do what was asked, with what to do about it. */
export class GatewayError extends Error {
  constructor(message: string, readonly reason: 'unreachable' | 'bad_key' | 'mcp_off' | 'failed') {
    super(message);
  }
}

/** The first URL that answers like FreeLLMAPI. */
export async function findGateway(urls: string[], fetchImpl: typeof fetch = fetch): Promise<string | undefined> {
  const roots = [...new Set(urls.map(canonicalRoot))];
  const probes = await Promise.all(roots.map(root => probeGateway(root, fetchImpl, 3_000)));
  const index = probes.findIndex(probe => probe.identified);
  return index < 0 ? undefined : roots[index];
}

async function requestJson(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<{ status: number; body: any }> {
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new GatewayError(`The router did not answer within ${Math.round(timeoutMs / 1000)} seconds.`, 'failed');
    }
    throw new GatewayError(`Could not reach FreeLLMAPI at ${new URL(url).origin}. Check that it is running.`, 'unreachable');
  }
  const text = await response.text();
  try {
    return { status: response.status, body: text ? JSON.parse(text) : null };
  } catch {
    return { status: response.status, body: null };
  }
}

export interface AgentLink { id: string; secret: string; code: string; expiresInSec: number }

/** Start a link request. Undefined when the router is too old to have them. */
export async function startLink(root: string, client: string, fetchImpl: typeof fetch = fetch): Promise<AgentLink | undefined> {
  const { status, body } = await requestJson(`${root}/api/agent-link/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client }),
  }, 10_000, fetchImpl);
  if (status === 201 && typeof body?.id === 'string' && typeof body.secret === 'string' && typeof body.code === 'string') return body;
  if (status === 403) throw new GatewayError(String(body?.error?.message ?? 'The router refused to link.'), 'failed');
  // Older routers answer an unknown path with a 404 or the dashboard page.
  if (status === 404 || body === null) return undefined;
  throw new GatewayError(`The router could not start a link request (HTTP ${status}).`, 'failed');
}

export async function pollLink(
  root: string,
  link: AgentLink,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: 'pending' | 'approved' | 'denied' | 'expired'; apiKey?: string }> {
  const { status, body } = await requestJson(`${root}/api/agent-link/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: link.id, secret: link.secret }),
  }, 10_000, fetchImpl);
  if (status !== 200 || !body?.status) throw new GatewayError(`The router could not check the link request (HTTP ${status}).`, 'failed');
  return body;
}

/** Whether the first dashboard account still has to be created. */
export async function needsAccount(root: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const { body } = await requestJson(`${root}/api/auth/status`, {}, 5_000, fetchImpl);
  return body?.needsSetup === true;
}

/** Call a tool on the router's own MCP server and return its data. */
export async function callRouterTool(
  root: string,
  apiKey: string,
  name: string,
  args: Record<string, unknown> = {},
  { timeoutMs = 20_000, fetchImpl = fetch }: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<any> {
  const { status, body } = await requestJson(`${root}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }, timeoutMs, fetchImpl);
  if (status === 401) throw new GatewayError('The router no longer accepts the saved key. Call link_router to link again.', 'bad_key');
  if (status === 403) throw new GatewayError(`The router's MCP server is off. Call link_router (approving turns it on), or turn it on in the dashboard: ${root}/keys, Agent compatibility.`, 'mcp_off');
  if (status === 404) throw new GatewayError('This router has no MCP server. Update FreeLLMAPI.', 'failed');
  const text = body?.result?.content?.[0]?.text;
  if (status !== 200 || body?.error || typeof text !== 'string') {
    throw new GatewayError(String(body?.error?.message ?? `The router answered HTTP ${status}.`), 'failed');
  }
  if (body.result.isError) throw new GatewayError(text, 'failed');
  try { return JSON.parse(text); } catch { return text; }
}
