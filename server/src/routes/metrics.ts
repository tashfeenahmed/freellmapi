// Prometheus /metrics endpoint.
//
// The dashboard answers 'how is it going?' for a human. An operator running
// this on a homelab wants the same answer as a time series, scraped every 15s
// into whatever they already run (Grafana, VictoriaMetrics, a plain uptime
// script). Without it the only options are screenshotting the dashboard or
// writing a bespoke exporter against SQLite.
//
// Design choices:
//   - Self-contained exposition format. No prom-client dependency: the text
//     format is a dozen lines of string building, and adding a metrics library
//     to a proxy that prides itself on a small install would be a poor trade.
//   - Computed from SQLite on each scrape, NOT accumulated in process memory.
//     The interesting questions (which providers failed overnight, how much
//     quota is left) span restarts; an in-memory counter would reset and lie.
//     A scrape is a handful of indexed queries over a table bounded by the
//     request-retention policy, so this stays cheap.
//   - Cardinality is bounded on purpose. Labels are platform (a fixed set) and
//     status (success/error) — never the model id or the key id, which would
//     mint a new series per row and blow up a Prometheus instance.

import crypto from 'crypto';
import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import { getDb } from '../db/index.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { getCacheStats } from '../services/cache.js';
import { getSemanticCacheStats } from '../services/semantic-cache.js';

export const metricsRouter = Router();

/**
 * Gate for a scrape. A Prometheus sidecar, Vector or a shell cron job has no
 * dashboard session, so the only workable option is a shared token: set
 * METRICS_TOKEN and send it as `Authorization: Bearer <token>` (or
 * `X-Metrics-Token`). Anything else — no token configured, a wrong token, a
 * missing header — falls through to the normal session gate, so turning this
 * on never widens access: it only adds a second way in.
 *
 * The comparison is timing-safe; a scrape endpoint answers an unauthenticated
 * caller, which is exactly where a byte-by-byte compare leaks a token.
 */
export function metricsAuth(req: Request, res: Response, next: NextFunction): void {
  const expected = process.env.METRICS_TOKEN?.trim();
  if (expected) {
    const header = req.headers.authorization ?? '';
    const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const given = bearer || String(req.headers['x-metrics-token'] ?? '').trim();
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    if (a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b)) {
      next();
      return;
    }
  }
  requireAuth(req, res, next);
}

/**
 * Escape a label value for the exposition format: backslash, double quote and
 * newline are the only characters the format reserves. A provider name with a
 * quote in it would otherwise corrupt the whole scrape.
 */
export function promLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

export interface MetricLine {
  name: string;
  help: string;
  type: 'counter' | 'gauge' | 'histogram';
  samples: Array<{ labels?: Record<string, string>; value: number }>;
}

/** Render the exposition text. Pure, so the formatting is testable. */
export function renderMetrics(lines: MetricLine[]): string {
  const out: string[] = [];
  for (const metric of lines) {
    out.push('# HELP ' + metric.name + ' ' + metric.help);
    out.push('# TYPE ' + metric.name + ' ' + metric.type);
    for (const sample of metric.samples) {
      const labels = sample.labels && Object.keys(sample.labels).length > 0
        ? '{' + Object.entries(sample.labels).map(([k, v]) => k + '="' + promLabelValue(v) + '"').join(',') + '}'
        : '';
      out.push(metric.name + labels + ' ' + (Number.isFinite(sample.value) ? sample.value : 0));
    }
  }
  return out.join('\n') + '\n';
}

const WINDOW_MS = 24 * 60 * 60 * 1000;

function safeQuery<T>(sql: string, params: unknown[]): T[] {
  try {
    return getDb().prepare(sql).all(...params) as T[];
  } catch {
    // A missing table (fresh install, schema mid-migration) reads as no data
    // rather than a 500: this endpoint is the last thing an operator has.
    return [];
  }
}

/** Build the metric set from the database. */
export function collectMetrics(now = Date.now()): MetricLine[] {
  const since = new Date(now - WINDOW_MS).toISOString().slice(0, 19).replace('T', ' ');
  const lines: MetricLine[] = [];

  const byProvider = safeQuery<{ platform: string; status: string; n: number }>(
    'SELECT platform, status, COUNT(*) AS n FROM requests WHERE created_at >= ? GROUP BY platform, status',
    [since],
  );
  lines.push({
    name: 'freellm_requests_total',
    help: 'Upstream attempts by provider and status over the last 24h.',
    type: 'counter',
    samples: byProvider.map(row => ({ labels: { platform: row.platform, status: row.status }, value: row.n })),
  });

  const latency = safeQuery<{ platform: string; avg: number; max: number }>(
    'SELECT platform, AVG(latency_ms) AS avg, MAX(latency_ms) AS max FROM requests WHERE created_at >= ? AND status = \'success\' GROUP BY platform',
    [since],
  );
  lines.push({
    name: 'freellm_latency_ms',
    help: 'Successful upstream latency in ms by provider over the last 24h.',
    type: 'gauge',
    samples: latency.flatMap(row => [
      { labels: { platform: row.platform, statistic: 'avg' }, value: Math.round(row.avg ?? 0) },
      { labels: { platform: row.platform, statistic: 'max' }, value: row.max ?? 0 },
    ]),
  });

  const tokens = safeQuery<{ direction: string; total: number }>(
    'SELECT \'input\' AS direction, SUM(input_tokens) AS total FROM requests WHERE created_at >= ? '
    + 'UNION ALL SELECT \'output\' AS direction, SUM(output_tokens) AS total FROM requests WHERE created_at >= ?',
    [since, since],
  );
  lines.push({
    name: 'freellm_tokens_total',
    help: 'Provider tokens spent over the last 24h, by direction.',
    type: 'counter',
    samples: tokens.map(row => ({ labels: { direction: row.direction }, value: row.total ?? 0 })),
  });

  const keys = safeQuery<{ status: string; n: number }>(
    'SELECT status, COUNT(*) AS n FROM api_keys GROUP BY status',
    [],
  );
  lines.push({
    name: 'freellm_keys',
    help: 'Configured API keys by status.',
    type: 'gauge',
    samples: keys.map(row => ({ labels: { status: row.status }, value: row.n })),
  });

  const cooldowns = safeQuery<{ platform: string; n: number }>(
    'SELECT platform, COUNT(*) AS n FROM rate_limit_cooldowns WHERE until_ms > ? GROUP BY platform',
    [now],
  );
  lines.push({
    name: 'freellm_cooldowns_active',
    help: 'Model and key pairs currently in cooldown, by provider.',
    type: 'gauge',
    samples: cooldowns.map(row => ({ labels: { platform: row.platform }, value: row.n })),
  });

  const cache = getCacheStats();
  const semantic = getSemanticCacheStats();
  lines.push({
    name: 'freellm_cache_entries',
    help: 'Cache entries held in memory, by layer.',
    type: 'gauge',
    samples: [
      { labels: { layer: 'exact' }, value: cache.entries },
      { labels: { layer: 'semantic' }, value: semantic.entries },
    ],
  });
  lines.push({
    name: 'freellm_cache_lookups_total',
    help: 'Cache lookups since process start, by layer and outcome.',
    type: 'counter',
    samples: [
      { labels: { layer: 'exact', outcome: 'hit' }, value: cache.lookupHits },
      { labels: { layer: 'exact', outcome: 'miss' }, value: cache.lookupMisses },
      { labels: { layer: 'semantic', outcome: 'hit' }, value: semantic.hits },
      { labels: { layer: 'semantic', outcome: 'miss' }, value: Math.max(0, semantic.lookups - semantic.hits) },
    ],
  });
  lines.push({
    name: 'freellm_cache_tokens_saved_total',
    help: 'Provider tokens that cache hits avoided spending.',
    type: 'counter',
    samples: [
      { labels: { direction: 'input' }, value: cache.savedPromptTokens },
      { labels: { direction: 'output' }, value: cache.savedCompletionTokens },
    ],
  });

  const batches = safeQuery<{ status: string; n: number }>(
    'SELECT status, COUNT(*) AS n FROM batch_jobs GROUP BY status',
    [],
  );
  if (batches.length > 0) {
    lines.push({
      name: 'freellm_batches',
      help: 'Batch jobs by status.',
      type: 'gauge',
      samples: batches.map(row => ({ labels: { status: row.status }, value: row.n })),
    });
  }

  const up = safeQuery<{ n: number }>('SELECT 1 AS n', []);
  lines.push({
    name: 'freellm_up',
    help: '1 when the metrics collector could read the database.',
    type: 'gauge',
    samples: [{ value: up.length > 0 ? 1 : 0 }],
  });

  return lines;
}

// Mounted behind the dashboard-session gate (app.ts), like the rest of /api:
// per-provider failure counts and key statuses are operational data, and a
// public scrape endpoint on a box that can reach the internet is an
// information leak. A Prometheus instance authenticates with the same session
// mechanism the dashboard uses, or scrapes through a reverse proxy that
// injects it.
// The router is mounted at /api/metrics, so its own path is '/'.
metricsRouter.get('/', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(renderMetrics(collectMetrics()));
});
