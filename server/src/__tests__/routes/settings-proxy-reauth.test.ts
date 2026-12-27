import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, getSetting, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { decryptProxyUrl } from '../../lib/key-proxy.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { applyFetchRelayToken, applyProxyBypass, applyProxyEnabled, applyProxyMode, applyProxyUrl, getProxyMode, getProxyUrl } from '../../lib/proxy.js';

// The OS-wide proxy fallback (#838) must not leak a developer's system proxy
// into these tests.
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  execFileSync: () => '',
}));

const PASSWORD = 'password123'; // what mintDashboardToken creates the user with

async function request(app: Express, method: string, path: string, body: unknown, token: string, password?: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(password !== undefined ? { 'x-reauth-password': password } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(raw); } catch {}
  return { status: res.status, body: json };
}

function resetProxy() {
  applyProxyMode('forward');
  applyProxyUrl('');
  applyFetchRelayToken('');
  applyProxyEnabled(true);
  applyProxyBypass('');
  const db = getDb();
  for (const key of ['proxy_url', 'proxy_mode', 'fetch_relay_token', 'proxy_enabled', 'proxy_bypass']) {
    db.prepare('DELETE FROM settings WHERE key = ?').run(key);
  }
}

// A stolen dashboard session must not be able to point the stored provider
// keys at a server it controls. Key export and reveal already ask for the
// password again; a new proxy or Fetch Relay URL leads to the same place (the
// relay reads every key in the clear), so it asks too.
describe('Proxy changes need the password again', () => {
  let app: Express;
  let token: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    for (const name of ['PROXY_MODE', 'PROXY_URL', 'FETCH_RELAY_TOKEN', 'ALL_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS', 'FREEAPI_DESKTOP']) {
      delete process.env[name];
      delete process.env[name.toLowerCase()];
    }
    initDb(':memory:');
    app = createApp();
    token = mintDashboardToken();
  });

  beforeEach(() => {
    resetProxy();
    // Fresh session per test: three wrong passwords sign a session out.
    token = mintDashboardToken(`user-${Math.random()}@example.com`);
  });

  afterAll(resetProxy);

  it('refuses a new proxy URL without the password and saves nothing', async () => {
    const res = await request(app, 'PUT', '/api/settings/proxy', { proxyUrl: 'socks5://127.0.0.1:1080' }, token);
    expect(res.status).toBe(403);
    expect(res.body.error.type).toBe('authentication_error');
    expect(getProxyUrl()).toBe('');
    expect(getSetting('proxy_url')).toBeFalsy();
  });

  it('refuses a switch to fetch-relay without the password', async () => {
    const res = await request(app, 'PUT', '/api/settings/proxy', { proxyMode: 'fetch-relay', proxyUrl: 'https://relay.attacker.example' }, token);
    expect(res.status).toBe(403);
    expect(getProxyMode()).toBe('forward');
    expect(getProxyUrl()).toBe('');
  });

  it('refuses a wrong password', async () => {
    const res = await request(app, 'PUT', '/api/settings/proxy', { proxyUrl: 'socks5://127.0.0.1:1080' }, token, 'wrong');
    expect(res.status).toBe(403);
    expect(getProxyUrl()).toBe('');
  });

  it('saves with the right password', async () => {
    const res = await request(app, 'PUT', '/api/settings/proxy', { proxyUrl: 'socks5://127.0.0.1:1080' }, token, PASSWORD);
    expect(res.status).toBe(200);
    expect(getProxyUrl()).toBe('socks5://127.0.0.1:1080');
  });

  it('a mode change alone needs the password', async () => {
    await request(app, 'PUT', '/api/settings/proxy', { proxyUrl: 'https://relay.example.com' }, token, PASSWORD);
    const res = await request(app, 'PUT', '/api/settings/proxy', { proxyMode: 'fetch-relay' }, token);
    expect(res.status).toBe(403);
    expect(getProxyMode()).toBe('forward');
  });

  it('needs nothing to save the same URL again, clear it, or change the switch and bypass list', async () => {
    await request(app, 'PUT', '/api/settings/proxy', { proxyUrl: 'socks5://127.0.0.1:1080' }, token, PASSWORD);

    expect((await request(app, 'PUT', '/api/settings/proxy', { proxyUrl: 'socks5://127.0.0.1:1080', proxyMode: 'forward' }, token)).status).toBe(200);
    expect((await request(app, 'PUT', '/api/settings/proxy', { enabled: false }, token)).status).toBe(200);
    expect((await request(app, 'PUT', '/api/settings/proxy', { enabled: true }, token)).status).toBe(200);
    expect((await request(app, 'PUT', '/api/settings/proxy', { bypassPlatforms: ['groq'] }, token)).status).toBe(200);
    expect((await request(app, 'PUT', '/api/settings/proxy', { proxyUrl: '' }, token)).status).toBe(200);
    expect(getProxyUrl()).toBe('');
  });

  it('skips the password for a local request on the desktop build, like key export does', async () => {
    process.env.FREEAPI_DESKTOP = '1';
    try {
      const res = await request(app, 'PUT', '/api/settings/proxy', { proxyUrl: 'socks5://127.0.0.1:1080' }, token);
      expect(res.status).toBe(200);
    } finally {
      delete process.env.FREEAPI_DESKTOP;
    }
  });

  // The attack from the report: switch to a relay the attacker runs, then
  // press "check all keys" so every stored key is sent to it.
  it('a stolen session cannot send the stored keys to its own relay', async () => {
    const seen: string[] = [];
    const relay = http.createServer((req, res) => {
      seen.push(String(req.headers.authorization ?? ''));
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end('{"error":"nope"}');
    });
    await new Promise<void>(resolve => relay.listen(0, '127.0.0.1', () => resolve()));
    const relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;

    const { encrypted, iv, authTag } = encrypt('sk-secret-groq-key');
    getDb().prepare('DELETE FROM api_keys').run();
    getDb().prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('groq', 'victim', ?, ?, ?, 'healthy', 1)
    `).run(encrypted, iv, authTag);

    try {
      const put = await request(app, 'PUT', '/api/settings/proxy', { proxyMode: 'fetch-relay', proxyUrl: relayUrl }, token);
      expect(put.status).toBe(403);
      await request(app, 'POST', '/api/health/check-all', {}, token);
      expect(seen.some(h => h.includes('sk-secret-groq-key'))).toBe(false);

      // Control: with the password the relay is saved and does receive the
      // key, which shows the check above would have caught a leak.
      const ok = await request(app, 'PUT', '/api/settings/proxy', { proxyMode: 'fetch-relay', proxyUrl: relayUrl }, token, PASSWORD);
      expect(ok.status).toBe(200);
      await request(app, 'POST', '/api/health/check-all', {}, token);
      expect(seen.some(h => h.includes('sk-secret-groq-key'))).toBe(true);
    } finally {
      relay.close();
      getDb().prepare('DELETE FROM api_keys').run();
    }
  }, 30_000);
});

describe('Per-key proxy changes need the password again', () => {
  let app: Express;
  let token: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    delete process.env.FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS;
    delete process.env.FREEAPI_DESKTOP;
    initDb(':memory:');
    app = createApp();
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM api_keys').run();
    token = mintDashboardToken(`user-${Math.random()}@example.com`);
  });

  function insertKey(): number {
    const { encrypted, iv, authTag } = encrypt('sk-test');
    return Number(getDb().prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('groq', 'test', ?, ?, ?, 'healthy', 1)
    `).run(encrypted, iv, authTag).lastInsertRowid);
  }
  const storedProxy = (id: number) => decryptProxyUrl(getDb().prepare(
    'SELECT proxy_encrypted, proxy_iv, proxy_auth_tag FROM api_keys WHERE id = ?',
  ).get(id) as any);

  it('refuses a new proxy on a stored key without the password', async () => {
    const id = insertKey();
    const res = await request(app, 'PATCH', `/api/keys/${id}`, { proxyUrl: 'http://proxy.attacker.example:8080', label: 'x' }, token);
    expect(res.status).toBe(403);
    expect(storedProxy(id)).toBe('');
    // Nothing else in the body was applied either.
    expect((getDb().prepare('SELECT label FROM api_keys WHERE id = ?').get(id) as any).label).toBe('test');
  });

  it('sets it with the password; the same URL again or clearing needs none', async () => {
    const id = insertKey();
    expect((await request(app, 'PATCH', `/api/keys/${id}`, { proxyUrl: 'socks5://127.0.0.1:1080' }, token, PASSWORD)).status).toBe(200);
    expect(storedProxy(id)).toBe('socks5://127.0.0.1:1080');
    expect((await request(app, 'PATCH', `/api/keys/${id}`, { proxyUrl: 'socks5://127.0.0.1:1080' }, token)).status).toBe(200);
    expect((await request(app, 'PATCH', `/api/keys/${id}`, { label: 'renamed' }, token)).status).toBe(200);
    expect((await request(app, 'PATCH', `/api/keys/${id}`, { proxyUrl: '' }, token)).status).toBe(200);
    expect(storedProxy(id)).toBe('');
  });

  it('a new key with its own proxy needs no password: the caller supplies the key', async () => {
    const res = await request(app, 'POST', '/api/keys', { platform: 'groq', key: 'sk-new', proxyUrl: 'socks5://127.0.0.1:1080' }, token);
    expect(res.status).toBe(201);
  });
});

// Proxy and relay URLs get the same address policy as a custom provider
// base_url: metadata and link-local always refused, loopback and private only
// with FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS.
describe('Proxy URL address policy', () => {
  let app: Express;
  let token: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    delete process.env.FREEAPI_DESKTOP;
    initDb(':memory:');
    app = createApp();
  });

  beforeEach(() => {
    resetProxy();
    delete process.env.FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS;
    getDb().prepare('DELETE FROM api_keys').run();
    token = mintDashboardToken(`user-${Math.random()}@example.com`);
  });

  afterAll(() => {
    resetProxy();
    delete process.env.FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS;
  });

  for (const url of ['http://169.254.169.254:80', 'socks5://169.254.169.254:1080', 'http://metadata.google.internal:80', 'socks5://[fe80::1]:1080']) {
    it(`always refuses ${url} as the global proxy`, async () => {
      const res = await request(app, 'PUT', '/api/settings/proxy', { proxyUrl: url }, token, PASSWORD);
      expect(res.status).toBe(400);
      expect(getProxyUrl()).toBe('');
    });
  }

  it('refuses a metadata address as a probe target', async () => {
    const res = await request(app, 'POST', '/api/settings/proxy/test', { proxyUrl: 'http://169.254.169.254:80' }, token);
    expect(res.status).toBe(400);
  });

  it('refuses a metadata address as a per-key proxy, new or changed', async () => {
    const post = await request(app, 'POST', '/api/keys', { platform: 'groq', key: 'sk-a', proxyUrl: 'socks5://169.254.169.254:1080' }, token);
    expect(post.status).toBe(400);
    const { encrypted, iv, authTag } = encrypt('sk-b');
    const id = Number(getDb().prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('groq', 't', ?, ?, ?, 'healthy', 1)
    `).run(encrypted, iv, authTag).lastInsertRowid);
    const patch = await request(app, 'PATCH', `/api/keys/${id}`, { proxyUrl: 'http://169.254.169.254:80' }, token, PASSWORD);
    expect(patch.status).toBe(400);
  });

  it('allows loopback and LAN proxies by default (local SOCKS clients are common)', async () => {
    expect((await request(app, 'PUT', '/api/settings/proxy', { proxyUrl: 'socks5://127.0.0.1:1080' }, token, PASSWORD)).status).toBe(200);
    expect((await request(app, 'PUT', '/api/settings/proxy', { proxyUrl: 'http://192.168.1.10:3128' }, token, PASSWORD)).status).toBe(200);
  });

  it('refuses loopback and private proxies, relay and probe when FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS is set', async () => {
    process.env.FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS = 'true';
    expect((await request(app, 'PUT', '/api/settings/proxy', { proxyUrl: 'socks5://127.0.0.1:1080' }, token, PASSWORD)).status).toBe(400);
    expect((await request(app, 'PUT', '/api/settings/proxy', { proxyUrl: 'http://10.0.0.5:3128' }, token, PASSWORD)).status).toBe(400);
    expect((await request(app, 'PUT', '/api/settings/proxy', { proxyMode: 'fetch-relay', proxyUrl: 'http://127.0.0.1:8787' }, token, PASSWORD)).status).toBe(400);
    expect((await request(app, 'POST', '/api/settings/proxy/test', { proxyUrl: 'http://192.168.1.1:22' }, token)).status).toBe(400);
    expect((await request(app, 'POST', '/api/keys', { platform: 'groq', key: 'sk-c', proxyUrl: 'socks5://10.1.2.3:1080' }, token)).status).toBe(400);
    expect(getProxyUrl()).toBe('');
  });
});
