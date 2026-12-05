/**
 * Routing replay — evaluate the bandit presets (and any weight vector you give
 * it) against this install's real request log. Read-only: the database is
 * opened with { readonly: true } and no migration runs.
 *
 *   npm run replay:routing -w server
 *   npm run replay:routing -w server -- --days 3 --weights 0.6,0.1,0.3
 *   npm run replay:routing -w server -- --db /path/to/freeapi.db --json
 *
 * Options:
 *   --db <path>                 database file (default: FREEAPI_DB_PATH, else server/data/freeapi.db)
 *   --days <n>                  replay the last n days of decisions (default 7)
 *   --weights <rel,speed,intel> add a 'custom' policy with these weights (repeatable)
 *   --exclude-provider-moment   drop provider_moment rows from the stats, as the
 *                               router does with provider-moment attribution on
 *   --json                      print the report as JSON
 *
 * See services/routing-replay.ts for what is and is not modelled.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import {
  parseSqliteUtc, presetPolicies, replayRouting, REPLAY_DEFAULTS,
  type ReplayModelMeta, type ReplayPolicy, type ReplayReport, type ReplayRow,
} from '../services/routing-replay.js';
import type { Db } from '../db/types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface Args {
  db: string;
  days: number;
  weights: number[][];
  excludeProviderMoment: boolean;
  json: boolean;
}

function fail(message: string): never {
  console.error(`routing-replay: ${message}`);
  process.exit(1);
}

export function parseArgs(argv: string[]): Args {
  const args: Args = {
    db: process.env.FREEAPI_DB_PATH?.trim() || path.resolve(__dirname, '../../data/freeapi.db'),
    days: 7,
    weights: [],
    excludeProviderMoment: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined) fail(`${a} needs a value`);
      return v;
    };
    if (a === '--db') args.db = value();
    else if (a === '--days') {
      const n = Number(value());
      if (!Number.isFinite(n) || n <= 0) fail('--days must be a positive number');
      args.days = n;
    } else if (a === '--weights') {
      const w = value().split(',').map(Number);
      if (w.length !== 3 || w.some(x => !Number.isFinite(x) || x < 0) || w.every(x => x === 0)) {
        fail('--weights takes three non-negative numbers, not all zero: reliability,speed,intelligence');
      }
      args.weights.push(w);
    } else if (a === '--exclude-provider-moment') args.excludeProviderMoment = true;
    else if (a === '--json') args.json = true;
    else if (a === '--help' || a === '-h') {
      console.log('usage: routing-replay [--db path] [--days n] [--weights r,s,i]... [--exclude-provider-moment] [--json]');
      process.exit(0);
    } else fail(`unknown option ${a}`);
  }
  return args;
}

function columns(db: Db, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name));
}

/** Load rows from `sinceMs` on. Columns added by later migrations are optional
 *  so an older database still replays. */
export function loadRows(db: Db, sinceMs: number): ReplayRow[] {
  const cols = columns(db, 'requests');
  const opt = (name: string, fallback: string): string => (cols.has(name) ? name : fallback);
  const sql = `
    SELECT id,
      ${cols.has('attempts_request_id') ? 'COALESCE(attempts_request_id, id)' : 'id'} AS ladder_id,
      platform, model_id, status, output_tokens, latency_ms,
      ${opt('ttfb_ms', 'NULL')} AS ttfb_ms,
      error,
      ${opt('failure_attribution', 'NULL')} AS failure_attribution,
      ${opt('requested_model', 'NULL')} AS requested_model,
      ${opt('request_type', "'chat'")} AS request_type,
      created_at
    FROM requests
    WHERE created_at >= ?
    ORDER BY id`;
  const since = new Date(sinceMs).toISOString().replace('T', ' ').slice(0, 19);
  const raw = db.prepare(sql).all(since) as Array<{
    id: number; ladder_id: number; platform: string; model_id: string; status: string;
    output_tokens: number; latency_ms: number; ttfb_ms: number | null; error: string | null;
    failure_attribution: string | null; requested_model: string | null; request_type: string; created_at: string;
  }>;
  const rows: ReplayRow[] = [];
  for (const r of raw) {
    const createdAtMs = parseSqliteUtc(r.created_at);
    if (!Number.isFinite(createdAtMs)) continue;
    rows.push({
      id: r.id,
      ladderId: r.ladder_id,
      platform: r.platform,
      modelId: r.model_id,
      status: r.status,
      outputTokens: r.output_tokens ?? 0,
      latencyMs: r.latency_ms ?? 0,
      ttfbMs: r.ttfb_ms,
      error: r.error,
      failureAttribution: r.failure_attribution,
      createdAtMs,
      routed: r.requested_model === null && r.request_type === 'chat',
    });
  }
  return rows;
}

export function loadMeta(db: Db): ReplayModelMeta[] {
  return (db.prepare('SELECT platform, model_id, size_label, intelligence_rank FROM models').all() as Array<{
    platform: string; model_id: string; size_label: string | null; intelligence_rank: number | null;
  }>).map(m => ({
    platform: m.platform,
    modelId: m.model_id,
    sizeLabel: m.size_label ?? '',
    intelligenceRank: m.intelligence_rank ?? 1000,
  }));
}

const pct = (x: number | null): string => (x === null ? '—' : `${(x * 100).toFixed(1)}%`);
const num = (x: number | null): string => (x === null ? '—' : x.toFixed(1));
const day = (ms: number | null): string => (ms === null ? '—' : new Date(ms).toISOString().slice(0, 16).replace('T', ' '));

function printReport(r: ReplayReport): void {
  console.log(`\nRouting replay: ${r.decisions} auto-routed decisions, ${day(r.fromMs)} → ${day(r.toMs)} UTC`);
  console.log(`Candidates (${r.candidates.length}): models the router picked that have catalog metadata\n`);
  if (r.decisions === 0) {
    console.log('Nothing to replay: no auto-routed chat requests (requested_model IS NULL) in range.');
    return;
  }
  const header = ['policy', 'rel/spd/int', 'matched', 'matched ok', 'est. ok', 'est. tok/s', 'unscored'];
  const rows: string[][] = [[
    'logged', '—', '100%', pct(r.logged.successRate), pct(r.logged.estimatedSuccessRate), num(r.logged.estimatedTokPerSec), '—',
  ]];
  for (const p of r.policies) {
    const w = p.weights;
    rows.push([
      p.name,
      `${w.reliability}/${w.speed}/${w.intelligence}`,
      pct(p.matched / r.decisions),
      pct(p.matchedSuccessRate),
      pct(p.estimatedSuccessRate),
      num(p.estimatedTokPerSec),
      String(p.unscored),
    ]);
  }
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map(row => row[i].length)));
  const line = (cells: string[]): string => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ');
  console.log(line(header));
  console.log(widths.map(w => '─'.repeat(w)).join('  '));
  rows.forEach(row => console.log(line(row)));

  console.log('\nTop picks');
  const showPicks = (name: string, picks: { model: string; share: number }[]): void => {
    console.log(`  ${name}: ${picks.map(p => `${p.model} ${pct(p.share)}`).join(', ') || '—'}`);
  };
  showPicks('logged', r.logged.picks);
  r.policies.forEach(p => showPicks(p.name, p.picks));
  console.log(`
matched     share of decisions where the policy picks what the router really picked
matched ok  real first-attempt success rate on those decisions
est. ok     outcome-model success rate of the policy's picks, over every decision
Guardrails, 429 penalties, overrides and exploration are not modelled; see services/routing-replay.ts.`);
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  let db: Db;
  try {
    db = new Database(args.db, { readonly: true, fileMustExist: true }) as unknown as Db;
  } catch (e) {
    fail(`cannot open ${args.db}: ${(e as Error).message}`);
  }
  try {
    const latest = db.prepare('SELECT MAX(created_at) AS t FROM requests').get() as { t: string | null };
    const toMs = latest.t ? parseSqliteUtc(latest.t) : Date.now();
    const fromMs = toMs - args.days * DAY_MS;
    const rows = loadRows(db, fromMs - REPLAY_DEFAULTS.windowMs);
    const policies: ReplayPolicy[] = presetPolicies();
    args.weights.forEach((w, i) => policies.push({
      name: args.weights.length > 1 ? `custom${i + 1}` : 'custom',
      weights: { reliability: w[0], speed: w[1], intelligence: w[2] },
    }));
    const report = replayRouting(rows, loadMeta(db), policies, {
      fromMs, toMs, excludeProviderMoment: args.excludeProviderMoment,
    });
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else printReport(report);
  } finally {
    db.close?.();
  }
}

// Run only as a script, so tests can import the loaders.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
