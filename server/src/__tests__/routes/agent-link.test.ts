import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../../app.js';
import { initDb, getSetting, getUnifiedApiKey, setSetting } from '../../db/index.js';
import { createSession, createUser } from '../../services/auth.js';
import {
  AGENT_LINK_TTL_MS, cleanClientName, decideAgentLink, pollAgentLink, resetAgentLinksForTests, startAgentLink, viewAgentLink,
} from '../../services/agent-link.js';

let server: http.Server;
let port: number;
let session: string;

// node:http, not fetch: the Host header is part of what is under test.
function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: { 'Content-Type': 'application/json', ...headers } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const auth = () => ({ Authorization: `Bearer ${session}` });

describe('/api/agent-link', () => {
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    session = createSession(createUser('admin@example.com', 'supersecret').userId);
    server = http.createServer(createApp());
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => { server.close(); });
  beforeEach(() => { resetAgentLinksForTests(); setSetting('enable_mcp', '0'); });

  it('hands over the unified key once, only after a signed-in approval', async () => {
    const start = await call('POST', '/api/agent-link/start', { client: 'Claude Code' });
    expect(start.status).toBe(201);
    const { id, secret, code } = start.body;
    expect(code).toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/);

    expect((await call('POST', '/api/agent-link/poll', { id, secret })).body).toEqual({ status: 'pending' });

    const view = await call('GET', `/api/agent-link/${id}`, undefined, auth());
    expect(view.body).toEqual({ code, client: 'Claude Code', status: 'pending' });

    expect((await call('POST', `/api/agent-link/${id}/approve`, {}, auth())).status).toBe(200);
    expect(getSetting('enable_mcp')).toBe('1');

    const approved = await call('POST', '/api/agent-link/poll', { id, secret });
    expect(approved.body).toEqual({ status: 'approved', apiKey: getUnifiedApiKey() });
    expect((await call('POST', '/api/agent-link/poll', { id, secret })).body).toEqual({ status: 'expired' });
  });

  it('needs a dashboard session to view, approve or deny', async () => {
    const { id, secret } = (await call('POST', '/api/agent-link/start', {})).body;
    for (const [method, path] of [['GET', ''], ['POST', '/approve'], ['POST', '/deny']] as const) {
      expect((await call(method, `/api/agent-link/${id}${path}`, method === 'POST' ? {} : undefined)).status).toBe(401);
    }
    // The unified key is not a dashboard session either.
    expect((await call('POST', `/api/agent-link/${id}/approve`, {}, { Authorization: `Bearer ${getUnifiedApiKey()}` })).status).toBe(401);
    expect((await call('POST', '/api/agent-link/poll', { id, secret })).body).toEqual({ status: 'pending' });
    expect(getSetting('enable_mcp')).toBe('0');
  });

  it('a denied request never yields the key and leaves /mcp alone', async () => {
    const { id, secret } = (await call('POST', '/api/agent-link/start', {})).body;
    expect((await call('POST', `/api/agent-link/${id}/deny`, {}, auth())).status).toBe(200);
    expect((await call('POST', `/api/agent-link/${id}/approve`, {}, auth())).status).toBe(404);
    expect((await call('POST', '/api/agent-link/poll', { id, secret })).body).toEqual({ status: 'denied' });
    expect(getSetting('enable_mcp')).toBe('0');
  });

  it('a wrong secret gets nothing, even after approval', async () => {
    const { id, secret } = (await call('POST', '/api/agent-link/start', {})).body;
    await call('POST', `/api/agent-link/${id}/approve`, {}, auth());
    expect((await call('POST', '/api/agent-link/poll', { id, secret: 'wrong' })).body).toEqual({ status: 'expired' });
    expect((await call('POST', '/api/agent-link/poll', { id, secret })).body.status).toBe('approved');
  });

  it.each([
    ['a forwarded remote client', { 'X-Forwarded-For': '203.0.113.9' }],
    ['a rebound hostname', { Host: 'evil.example' }],
    ['a page on another site', { Origin: 'https://evil.example' }],
    ['a cross-site fetch', { 'Sec-Fetch-Site': 'cross-site' }],
  ])('refuses start and poll from %s', async (_name, headers) => {
    expect((await call('POST', '/api/agent-link/start', {}, headers as Record<string, string>)).status).toBe(403);
    expect((await call('POST', '/api/agent-link/poll', { id: 'x', secret: 'y' }, headers as Record<string, string>)).status).toBe(403);
  });
});

describe('agent link requests', () => {
  beforeEach(() => resetAgentLinksForTests());

  it('expire', () => {
    const { id, secret } = startAgentLink('x', 1_000);
    const later = 1_000 + AGENT_LINK_TTL_MS;
    expect(viewAgentLink(id, later - 1)).not.toBeNull();
    expect(decideAgentLink(id, true, later)).toBe(false);
    expect(pollAgentLink(id, secret, later)).toBe('expired');
  });

  it('are capped, dropping the oldest', () => {
    const first = startAgentLink('x');
    for (let i = 0; i < 10; i++) startAgentLink('x');
    expect(viewAgentLink(first.id)).toBeNull();
  });

  it('show a cleaned client name', () => {
    expect(cleanClientName('Claude Code')).toBe('Claude Code');
    expect(cleanClientName('<b>a</b>\n\u202Eb')).toBe('ba/bb');
    expect(cleanClientName('x'.repeat(99))).toHaveLength(40);
    expect(cleanClientName({})).toBe('MCP client');
  });
});
