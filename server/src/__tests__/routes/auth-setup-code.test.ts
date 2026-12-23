import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import express, { type Express } from 'express';
import { authRouter } from '../../routes/auth.js';
import { initDb, getDb } from '../../db/index.js';
import { generateSetupCode, getSetupCode } from '../../lib/setup-code.js';
import { setContainerGatewayForTests } from '../../lib/docker-local.js';

// FIX 1: first-run setup is frictionless from the local machine (loopback) but
// a remote caller must present the one-time setup code minted at boot. The real
// connection here is always loopback, so a middleware overrides req.socket with
// the address under test (the route reads req.socket.remoteAddress, never req.ip
// or X-Forwarded-For).

function appWithRemote(remoteAddr: string, host?: string): Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.defineProperty(req, 'socket', { value: { remoteAddress: remoteAddr }, configurable: true });
    // fetch() does not let a test choose the Host header, so set it here.
    if (host) req.headers.host = host;
    next();
  });
  app.use('/api/auth', authRouter);
  return app;
}

async function postSetup(app: Express, body: unknown, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

const CREDS = { email: 'admin@example.com', password: 'supersecret' };

describe('First-run setup code gate (FIX 1)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  beforeEach(() => {
    // Reset to an unclaimed dashboard and mint a fresh code for each case.
    const db = getDb();
    db.prepare('DELETE FROM sessions').run();
    db.prepare('DELETE FROM users').run();
    generateSetupCode();
  });

  it('allows setup from IPv4 loopback without a code', async () => {
    const { status, body } = await postSetup(appWithRemote('127.0.0.1'), CREDS);
    expect(status).toBe(201);
    expect(typeof body.token).toBe('string');
  });

  it('allows setup from IPv6 loopback without a code', async () => {
    const { status } = await postSetup(appWithRemote('::1'), CREDS);
    expect(status).toBe(201);
  });

  it('allows setup from an IPv4-mapped IPv6 loopback without a code', async () => {
    const { status } = await postSetup(appWithRemote('::ffff:127.0.0.1'), CREDS);
    expect(status).toBe(201);
  });

  it('asks for the code when a website name points at this machine', async () => {
    const app = appWithRemote('127.0.0.1', 'evil.example:3001');
    const refused = await postSetup(app, CREDS);
    expect(refused.status).toBe(403);
    expect(refused.body.error.type).toBe('setup_code_required');
    expect((getDb().prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c).toBe(0);
    // The person who can read the log still gets in under that name.
    expect((await postSetup(app, { ...CREDS, setupCode: getSetupCode() })).status).toBe(201);
  });

  it('asks for the code when another site sends the request', async () => {
    const { status } = await postSetup(appWithRemote('127.0.0.1'), CREDS, { Origin: 'https://evil.example' });
    expect(status).toBe(403);
  });

  it.each(['localhost:3001', '[::1]:3001', '127.0.0.1'])('allows local setup under %s without a code', async host => {
    expect((await postSetup(appWithRemote('127.0.0.1', host), CREDS)).status).toBe(201);
  });

  it('rejects remote setup with no code (403 setup_code_required)', async () => {
    const { status, body } = await postSetup(appWithRemote('203.0.113.7'), CREDS);
    expect(status).toBe(403);
    expect(body.error.type).toBe('setup_code_required');
    // No account was created.
    const count = (getDb().prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c;
    expect(count).toBe(0);
  });

  it('rejects remote setup with a wrong code', async () => {
    const { status, body } = await postSetup(appWithRemote('203.0.113.7'), { ...CREDS, setupCode: 'WRONGCODE9' });
    expect(status).toBe(403);
    expect(body.error.type).toBe('setup_code_required');
  });

  it('allows remote setup with the correct code', async () => {
    const code = getSetupCode();
    expect(code).toBeTruthy();
    const { status, body } = await postSetup(appWithRemote('203.0.113.7'), { ...CREDS, setupCode: code });
    expect(status).toBe(201);
    expect(typeof body.token).toBe('string');
  });

  // The documented reverse-proxy deployment (Caddy/nginx/Traefik on the same
  // host, docs/en/proxy/OVERVIEW.md) makes every request a loopback socket, so
  // the socket test alone said "local" for the entire internet and any visitor
  // could claim an unclaimed dashboard with no code. A forwarded hop can never
  // GRANT locality, but a non-loopback one withdraws it.
  it('rejects a loopback socket whose forwarded hop is remote', async () => {
    const { status, body } = await postSetup(
      appWithRemote('127.0.0.1'),
      CREDS,
      { 'X-Forwarded-For': '203.0.113.7' },
    );
    expect(status).toBe(403);
    expect(body.error.type).toBe('setup_code_required');
    const count = (getDb().prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c;
    expect(count).toBe(0);
  });

  it('still allows a same-host proxy that forwards a local browser', async () => {
    const { status } = await postSetup(
      appWithRemote('127.0.0.1'),
      CREDS,
      { 'X-Forwarded-For': '127.0.0.1' },
    );
    expect(status).toBe(201);
  });

  it('accepts the setup code through a proxy with a remote forwarded hop', async () => {
    const code = getSetupCode();
    expect(code).toBeTruthy();
    const { status } = await postSetup(
      appWithRemote('127.0.0.1'),
      { ...CREDS, setupCode: code },
      { 'X-Forwarded-For': '203.0.113.7' },
    );
    expect(status).toBe(201);
  });

  it('still 409s a second setup once an account exists (remote, even with a code)', async () => {
    // Claim locally first.
    expect((await postSetup(appWithRemote('127.0.0.1'), CREDS)).status).toBe(201);
    const { status, body } = await postSetup(appWithRemote('203.0.113.7'), { email: 'second@example.com', password: 'supersecret', setupCode: getSetupCode() ?? 'x' });
    expect(status).toBe(409);
    expect(body.error.type).toBe('setup_complete');
  });
});

// The default docker-compose.yml publishes the port on the host's 127.0.0.1
// only. A browser there reaches the container from the network gateway, not
// loopback, and must not need the code. Anything else in Docker still does.
describe('First-run setup in a local-only Docker install', () => {
  const GATEWAY = '172.18.0.1';
  const saved = {
    method: process.env.FREELLMAPI_INSTALL_METHOD,
    bind: process.env.FREELLMAPI_HOST_BIND,
  };
  const restoreEnv = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  beforeEach(() => {
    const db = getDb();
    db.prepare('DELETE FROM sessions').run();
    db.prepare('DELETE FROM users').run();
    generateSetupCode();
    process.env.FREELLMAPI_INSTALL_METHOD = 'docker';
    process.env.FREELLMAPI_HOST_BIND = '127.0.0.1';
    setContainerGatewayForTests(GATEWAY);
  });

  afterEach(() => {
    restoreEnv('FREELLMAPI_INSTALL_METHOD', saved.method);
    restoreEnv('FREELLMAPI_HOST_BIND', saved.bind);
    setContainerGatewayForTests(undefined);
  });

  const users = () => (getDb().prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c;

  it('creates the first account from the host browser with no code', async () => {
    const { status, body } = await postSetup(appWithRemote('::ffff:' + GATEWAY), CREDS);
    expect(status).toBe(201);
    expect(typeof body.token).toBe('string');
  });

  it('needs the code when the bind env is missing (docker run, old compose file)', async () => {
    delete process.env.FREELLMAPI_HOST_BIND;
    const { status, body } = await postSetup(appWithRemote(GATEWAY), CREDS);
    expect(status).toBe(403);
    expect(body.error.type).toBe('setup_code_required');
    expect(users()).toBe(0);
  });

  it('needs the code with HOST_BIND=0.0.0.0', async () => {
    process.env.FREELLMAPI_HOST_BIND = '0.0.0.0';
    const { status, body } = await postSetup(appWithRemote(GATEWAY), CREDS);
    expect(status).toBe(403);
    expect(body.error.type).toBe('setup_code_required');
  });

  it('needs the code with a remote forwarded hop', async () => {
    const { status } = await postSetup(appWithRemote(GATEWAY), CREDS, { 'X-Forwarded-For': '203.0.113.7' });
    expect(status).toBe(403);
    expect(users()).toBe(0);
  });

  it('needs the code from another container on the compose network', async () => {
    const { status } = await postSetup(appWithRemote('172.18.0.3'), CREDS);
    expect(status).toBe(403);
  });

  it('needs the code outside the Docker image', async () => {
    delete process.env.FREELLMAPI_INSTALL_METHOD;
    const { status } = await postSetup(appWithRemote(GATEWAY), CREDS);
    expect(status).toBe(403);
  });

  it('still accepts the code where it is needed', async () => {
    process.env.FREELLMAPI_HOST_BIND = '0.0.0.0';
    const { status } = await postSetup(appWithRemote(GATEWAY), { ...CREDS, setupCode: getSetupCode() });
    expect(status).toBe(201);
  });

  it('returns the new 403 message', async () => {
    process.env.FREELLMAPI_HOST_BIND = '0.0.0.0';
    const { body } = await postSetup(appWithRemote(GATEWAY), CREDS);
    expect(body.error.message).toBe(
      'Enter the setup code from the server logs to create the first account. With Docker, run: docker compose logs freellmapi',
    );
  });
});
