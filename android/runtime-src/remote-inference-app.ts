import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { loadConfig, type Config } from '../../server/src/lib/config.js';
import { clientContextMiddleware } from '../../server/src/lib/client-context.js';
import { collapseDoubledV1Prefix } from '../../server/src/middleware/doubled-v1.js';
import { addMissingV1Prefix } from '../../server/src/middleware/missing-v1.js';
import { createProxyRateLimiter } from '../../server/src/middleware/rateLimit.js';
import { errorHandler } from '../../server/src/middleware/errorHandler.js';
import { docsRouter } from '../../server/src/routes/docs.js';
import { statusRouter, providersRouter } from '../../server/src/routes/status.js';
import { urlTokenRouter } from '../../server/src/routes/url-tokens.js';
import { anthropicRouter } from '../../server/src/routes/anthropic.js';
import { proxyRouter } from '../../server/src/routes/proxy.js';
import { moderationRouter } from '../../server/src/routes/moderation.js';
import { responsesRouter } from '../../server/src/routes/responses.js';
import { geminiRouter } from '../../server/src/routes/gemini.js';
import { ollamaRouter } from '../../server/src/routes/ollama.js';
import { mcpRouter } from '../../server/src/routes/mcp.js';

/**
 * Inference-only Express app for remote/internet hosting.
 * Deliberately excludes all /api/* admin routes, /api/auth/*, and dashboard static files
 * so remote callers can only use OpenAI/Anthropic/Gemini/Ollama/MCP inference endpoints
 * authenticated with the unified key or a client-profile key.
 */
export function createRemoteInferenceApp(config?: Config): express.Express {
  const cfg = config ?? loadConfig();
  const app = express();

  app.set('trust proxy', cfg.trustProxy);

  app.use(helmet({
    contentSecurityPolicy: false,
    hsts: false,
    crossOriginOpenerPolicy: false,
    originAgentCluster: false,
  }));

  app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'x-api-key',
      'x-goog-api-key',
      'anthropic-version',
      'anthropic-beta',
      'x-request-id',
      'idempotency-key',
    ],
  }));

  app.use(collapseDoubledV1Prefix);
  app.use(addMissingV1Prefix);

  app.post(['/v1', '/v1/'], (req, _res, next) => {
    req.url = '/v1/chat/completions' + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '');
    next();
  });

  app.use(
    ['/v1', '/v1beta', '/mcp', '/api/chat', '/api/generate', '/api/embed', '/api/embeddings'],
    express.json({ limit: cfg.requestBodyLimitBytes }),
  );

  app.use(clientContextMiddleware);

  app.use(
    ['/api/tags', '/api/version', '/api/show', '/api/chat', '/api/generate', '/api/embed', '/api/embeddings'],
    createProxyRateLimiter(cfg.proxyRateLimitRpm),
  );
  app.use(ollamaRouter);

  app.use('/v1', docsRouter);
  app.use('/v1', providersRouter);

  app.use('/v1/t/:token', createProxyRateLimiter(cfg.proxyRateLimitRpm));
  app.use('/v1/t/:token', urlTokenRouter);

  app.use('/v1', createProxyRateLimiter(cfg.proxyRateLimitRpm));
  app.use('/v1', anthropicRouter);
  app.use('/v1', proxyRouter);
  app.use('/v1', moderationRouter);
  app.use('/v1', responsesRouter);

  app.use('/v1beta', createProxyRateLimiter(cfg.proxyRateLimitRpm));
  app.use('/v1beta', geminiRouter);

  app.use('/mcp', createProxyRateLimiter(cfg.proxyRateLimitRpm));
  app.use('/mcp', mcpRouter);

  app.use(statusRouter);

  app.use((req, res) => {
    res.status(404).json({
      error: {
        message: `No remote inference endpoint at ${req.method} ${req.originalUrl.split('?')[0]}. Point OpenAI-compatible clients at /v1.`,
        type: 'invalid_request_error',
        code: 'unknown_endpoint',
      },
    });
  });

  app.use(errorHandler);
  return app;
}
