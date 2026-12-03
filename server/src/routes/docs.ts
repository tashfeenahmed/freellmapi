import { Router, type Request, type Response } from 'express';
import { openapiSpec } from '../docs/openapi.js';
import { DOCS_HTML, DOCS_JS } from '../docs/docs-page.js';

// Static, unauthenticated API reference for the public `/v1` surface:
//   GET /v1/openapi.json  — the OpenAPI 3.0 spec (served as JSON)
//   GET /v1/docs          — a self-contained, interactive viewer of that spec
//   GET /v1/docs.js       — the viewer's script (same-origin, so the CSP allows it)
//
// Both are static and expose no secrets, so they are intentionally not gated by
// the unified API key. Mounted before the proxy rate limiter in app.ts so the
// docs stay available and never consume a caller's request budget.
export const docsRouter = Router();

docsRouter.get('/openapi.json', (_req: Request, res: Response) => {
  // Long-cacheable: the spec only changes when the server binary does.
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.json(openapiSpec);
});

docsRouter.get('/docs', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.type('html').send(DOCS_HTML);
});

docsRouter.get('/docs.js', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.type('application/javascript').send(DOCS_JS);
});
