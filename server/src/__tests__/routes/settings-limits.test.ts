import { describe, it, expect, beforeAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { loadConfig } from '../../lib/config.js';
import { initDb, getUnifiedApiKey } from '../../db/index.js';
import { MAX_MESSAGES_BYTES } from '../../routes/conversations.js';
import { mintDashboardToken } from '../helpers/auth.js';

// GET /api/settings/limits publishes the size ceilings this server actually
// enforces, so the dashboard can measure a request against the real limit
// before sending it instead of carrying its own copy of the default. The
// point of the suite is that the published number tracks the CONFIG rather
// than the documented default — a hardcoded 25MB in the client is exactly the
// drift this endpoint exists to prevent.

async function get(app: Express, path: string, token?: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  const body = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body };
}

describe('GET /api/settings/limits', () => {
  let dashToken: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    dashToken = mintDashboardToken('limits@example.com');
  });

  it('publishes the default ceilings', async () => {
    const app = createApp();
    const { status, body } = await get(app, '/api/settings/limits', dashToken);
    expect(status).toBe(200);
    expect(body.requestBodyLimitBytes).toBe(25 * 1024 * 1024);
    expect(body.conversationMaxBytes).toBe(MAX_MESSAGES_BYTES);
  });

  it('reports the configured limit, not the default', async () => {
    // The same override shape body-limit.test.ts uses. If this endpoint read
    // the env itself instead of the resolved config, it would answer 25MB here
    // while the parser rejected anything over 1KB.
    const app = createApp({ ...loadConfig(), requestBodyLimitBytes: 1024 });
    const { body } = await get(app, '/api/settings/limits', dashToken);
    expect(body.requestBodyLimitBytes).toBe(1024);
  });

  it('needs a dashboard session, and the unified /v1 key does not open it', async () => {
    const app = createApp();
    expect((await get(app, '/api/settings/limits')).status).toBe(401);
    expect((await get(app, '/api/settings/limits', getUnifiedApiKey())).status).toBe(401);
  });

  it('does not shadow the rest of the settings router', async () => {
    // The handler is registered as an exact path ABOVE the settingsRouter
    // mount, which is the kind of thing that quietly swallows sibling routes.
    const app = createApp();
    const { status, body } = await get(app, '/api/settings/api-key', dashToken);
    expect(status).toBe(200);
    expect(typeof body.apiKey).toBe('string');
  });
});
