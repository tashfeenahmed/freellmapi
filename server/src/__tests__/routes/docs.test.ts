import { describe, it, expect, beforeAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb } from '../../db/index.js';
import { openapiSpec } from '../../docs/openapi.js';

async function request(app: Express, method: string, path: string, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const url = `http://127.0.0.1:${addr.port}${path}`;
  const res = await fetch(url, { method, headers });
  const raw = await res.text();
  server.close();
  return {
    status: res.status,
    contentType: res.headers.get('content-type') || '',
    csp: res.headers.get('content-security-policy') || '',
    raw,
  };
}

describe('OpenAPI docs routes', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  it('serves the spec as valid JSON at GET /v1/openapi.json', async () => {
    const { status, contentType, raw } = await request(app, 'GET', '/v1/openapi.json');
    expect(status).toBe(200);
    expect(contentType).toContain('application/json');

    const spec = JSON.parse(raw); // throws (fails the test) if not valid JSON
    expect(spec.openapi).toMatch(/^3\.0\./);
    expect(spec.info?.title).toBe('FreeLLMAPI');
    expect(Object.keys(spec.paths).length).toBeGreaterThan(0);
  });

  it('serves the reference viewer as HTML at GET /v1/docs', async () => {
    const { status, contentType, raw } = await request(app, 'GET', '/v1/docs');
    expect(status).toBe(200);
    expect(contentType).toContain('text/html');
    // Self-hosted: the page's script fetches the local spec, not a CDN asset.
    const script = await request(app, 'GET', '/v1/docs.js');
    expect(script.raw).toContain('openapi.json');
    for (const text of [raw, script.raw]) {
      expect(text).not.toContain('unpkg.com');
      expect(text).not.toContain('cdn.');
    }
  });

  // The global helmet CSP allows scripts from 'self' plus one hash (the
  // dashboard's theme bootstrap). An inline <script> in the viewer is blocked
  // by that policy, which left /v1/docs stuck on "Loading" in a browser
  // (#2243). The viewer script is served as its own same-origin file instead.
  it('serves no inline script the page CSP would block (#2243)', async () => {
    const { csp, raw } = await request(app, 'GET', '/v1/docs');
    expect(csp).toContain("script-src 'self'");
    const scriptSrc = csp.split(';').map(d => d.trim()).find(d => d.startsWith('script-src '))!;
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    const scripts = [...raw.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, attrs, body] of scripts) {
      expect(attrs, 'every <script> must load from a same-origin src').toMatch(/\bsrc="[^"/:][^":]*"/);
      expect(body.trim()).toBe('');
    }
    // Inline event handler attributes are blocked by the same directive.
    expect(raw).not.toMatch(/\son[a-z]+=/i);
  });

  it('serves the viewer script as JavaScript at GET /v1/docs.js', async () => {
    const page = await request(app, 'GET', '/v1/docs');
    const src = page.raw.match(/<script\b[^>]*\bsrc="([^"]+)"/)![1];
    // Relative, so it resolves next to /v1/docs behind any path prefix.
    expect(src).toBe('docs.js');
    const { status, contentType, raw } = await request(app, 'GET', '/v1/docs.js');
    expect(status).toBe(200);
    expect(contentType).toContain('javascript');
    expect(raw).toContain("fetch('openapi.json'");
    expect(raw).not.toContain('<script');
  });

  it('does not require an API key for the docs (they expose no secrets)', async () => {
    // No Authorization / x-api-key header supplied.
    const spec = await request(app, 'GET', '/v1/openapi.json');
    const page = await request(app, 'GET', '/v1/docs');
    expect(spec.status).toBe(200);
    expect(page.status).toBe(200);
  });

  // The spec is the product: every documented path must resolve to a real route.
  // A missing route returns 404; a present-but-unauthenticated route returns
  // 401/400. We assert "not 404" so the check is auth-agnostic.
  it('documents only paths that exist in the app router', async () => {
    const base = openapiSpec.servers[0].url; // "/"
    for (const [path, item] of Object.entries(openapiSpec.paths)) {
      for (const method of Object.keys(item as Record<string, unknown>)
        .filter(key => !key.startsWith('x-'))) {
        const operation = (item as Record<string, any>)[method];
        const optional = operation?.['x-optional-surface'] === true;
        const routePath = `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
        const { status } = await request(app, method.toUpperCase(), routePath);
        if (!optional) {
          expect(status, `${method.toUpperCase()} ${routePath} should exist`).not.toBe(404);
        }
      }
    }
  });

  // GET /v1/usage used to be a phantom inherited from the fork's spec. It is
  // real now (#1568): an authenticated route, so it must answer 401 without a
  // key and must never 404.
  it('serves /v1/usage instead of 404ing on it', async () => {
    const { status } = await request(app, 'GET', '/v1/usage');
    expect(status).not.toBe(404);
  });

  it('has internally consistent $ref pointers', () => {
    const refs: string[] = [];
    const walk = (node: unknown) => {
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node && typeof node === 'object') {
        for (const [key, value] of Object.entries(node)) {
          if (key === '$ref' && typeof value === 'string') refs.push(value);
          else walk(value);
        }
      }
    };
    walk(openapiSpec);

    const resolve = (ref: string): unknown => {
      if (!ref.startsWith('#/')) return undefined;
      return ref.slice(2).split('/').reduce<any>((acc, part) => (acc == null ? acc : acc[part]), openapiSpec);
    };

    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(resolve(ref), `unresolved $ref: ${ref}`).toBeDefined();
    }
  });
});
