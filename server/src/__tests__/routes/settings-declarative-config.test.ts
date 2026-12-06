import { describe, it, expect, beforeAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';

// POST /api/settings/declarative-config: the boot-time loader's schema, applied
// on demand, so a pipeline can provision an install without a restart.
describe('POST /api/settings/declarative-config', () => {
  let app: Express;
  let token = '';

  async function post(body: unknown) {
    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const addr = server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/settings/declarative-config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    await new Promise<void>(resolve => server.close(() => resolve()));
    return { status: res.status, body: JSON.parse(text) as any };
  }

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    token = mintDashboardToken();
  });

  it('provisions a custom endpoint and its models without a restart', async () => {
    const res = await post({
      customProviders: [{
        baseUrl: 'https://llm.example.test/v1',
        apiKey: 'sk-example',
        label: 'Example',
        models: [{ model: 'example-1', displayName: 'Example One' }],
      }],
    });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.result.applied).toBe(true);
    expect(res.body.result.source).toBe('api');
    expect(res.body.result.customModels).toBe(1);
    const row = getDb()
      .prepare("SELECT display_name FROM models WHERE platform = 'custom' AND model_id = 'example-1'")
      .get() as { display_name: string } | undefined;
    expect(row?.display_name).toBe('Example One');
  });

  it('rejects a config that is wrong on its own terms and writes nothing', async () => {
    const count = () => (getDb().prepare('SELECT COUNT(*) AS n FROM models').get() as { n: number }).n;
    const before = count();
    const res = await post({ models: [], unexpected: true });
    expect(res.status).toBe(400);
    expect(res.body.error.type).toBe('invalid_declarative_config');
    expect(res.body.error.message).toContain('unexpected');
    expect(count()).toBe(before);
  });

  it('degrades an admin entry to a warning when an account already exists', async () => {
    const res = await post({ admin: { email: 'second@example.com', password: 'password1' } });
    expect(res.status).toBe(200);
    expect(res.body.result.admin).toBe(false);
    expect(res.body.result.warnings.join(' ')).toContain('already exists');
  });
});
