import { getDb } from '../db/index.js';
import { decrypt, maskKey } from '../lib/crypto.js';
import { UNIFIED_API_KEY_ID } from '../lib/system-prompt.js';

// Usage per gateway API key (the unified key plus every client key), read from
// the durable api_key_usage_hourly roll-up that logRequest writes in the same
// transaction as each `requests` row. The raw table is pruned, so it is never
// the source here.

export type ApiKeyKind = 'unified' | 'client';

export interface UsageCounts {
  requests: number;
  successCount: number;
  errorCount: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ApiKeyUsageRow extends UsageCounts {
  id: number;
  kind: ApiKeyKind;
  name: string;
  maskedKey: string | null;
  enabled: boolean;
  /** The client key was deleted; its history is kept. */
  deleted: boolean;
  /** Start of the most recent hour with traffic, 'YYYY-MM-DD HH:00:00' UTC. */
  lastUsedHour: string | null;
  /** Share of all attributed tokens in the window, 0..1. */
  tokenShare: number;
}

export interface ApiKeyUsageReport {
  since: string;
  totals: UsageCounts;
  keys: ApiKeyUsageRow[];
}

interface HourlyAggregateRow {
  client_api_key_id: number;
  requests: number;
  success_count: number;
  error_count: number;
  input_tokens: number;
  output_tokens: number;
  last_hour: string | null;
}

interface ClientKeyRow {
  id: number;
  name: string;
  enabled: number;
  encrypted_key: string;
  iv: string;
  auth_tag: string;
}

const UNIFIED_KEY_NAME = 'Unified key';

/** Floors a 'YYYY-MM-DD HH:MM:SS' UTC timestamp to its hour key. */
export function toHourKey(since: string): string {
  return since.slice(0, 13) + ':00:00';
}

/** Start of the current calendar month (UTC) as an hour key. */
export function monthStartHourKey(now: Date = new Date()): string {
  return `${now.toISOString().slice(0, 7)}-01 00:00:00`;
}

function emptyCounts(): UsageCounts {
  return { requests: 0, successCount: 0, errorCount: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

function countsFrom(row: HourlyAggregateRow | undefined): UsageCounts {
  if (!row) return emptyCounts();
  return {
    requests: row.requests,
    successCount: row.success_count,
    errorCount: row.error_count,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    totalTokens: row.input_tokens + row.output_tokens,
  };
}

function maskedKeyFor(row: ClientKeyRow): string | null {
  try {
    return maskKey(decrypt(row.encrypted_key, row.iv, row.auth_tag));
  } catch {
    return null;
  }
}

function readHourlyAggregates(sinceHour: string, apiKeyId?: number): HourlyAggregateRow[] {
  const filter = apiKeyId === undefined ? '' : 'AND client_api_key_id = ?';
  const params: (string | number)[] = apiKeyId === undefined ? [sinceHour] : [sinceHour, apiKeyId];
  return getDb().prepare(`
    SELECT client_api_key_id,
           SUM(total_requests) AS requests,
           SUM(success_count) AS success_count,
           SUM(error_count) AS error_count,
           SUM(input_tokens) AS input_tokens,
           SUM(output_tokens) AS output_tokens,
           MAX(hour) AS last_hour
      FROM api_key_usage_hourly
     WHERE hour >= ? ${filter}
     GROUP BY client_api_key_id
  `).all(...params) as HourlyAggregateRow[];
}

function sumCounts(rows: readonly UsageCounts[]): UsageCounts {
  return rows.reduce<UsageCounts>((acc, r) => ({
    requests: acc.requests + r.requests,
    successCount: acc.successCount + r.successCount,
    errorCount: acc.errorCount + r.errorCount,
    inputTokens: acc.inputTokens + r.inputTokens,
    outputTokens: acc.outputTokens + r.outputTokens,
    totalTokens: acc.totalTokens + r.totalTokens,
  }), emptyCounts());
}

/**
 * Usage for every gateway API key since `since` ('YYYY-MM-DD HH:MM:SS' UTC,
 * floored to the hour). Every existing key is listed, even with zero usage;
 * deleted client keys appear only while they still have usage in the window.
 * Sorted by total tokens, then requests, descending.
 */
export function getApiKeyUsage(since: string): ApiKeyUsageReport {
  const sinceHour = toHourKey(since);
  const aggregates = new Map(readHourlyAggregates(sinceHour).map(r => [r.client_api_key_id, r]));
  const clientKeys = getDb().prepare(
    'SELECT id, name, enabled, encrypted_key, iv, auth_tag FROM client_profiles ORDER BY id',
  ).all() as ClientKeyRow[];

  const unified = aggregates.get(UNIFIED_API_KEY_ID);
  const rows: Omit<ApiKeyUsageRow, 'tokenShare'>[] = [
    {
      id: UNIFIED_API_KEY_ID, kind: 'unified', name: UNIFIED_KEY_NAME, maskedKey: null,
      enabled: true, deleted: false, lastUsedHour: unified?.last_hour ?? null, ...countsFrom(unified),
    },
    ...clientKeys.map(k => {
      const agg = aggregates.get(k.id);
      return {
        id: k.id, kind: 'client' as const, name: k.name, maskedKey: maskedKeyFor(k),
        enabled: k.enabled === 1, deleted: false, lastUsedHour: agg?.last_hour ?? null, ...countsFrom(agg),
      };
    }),
  ];

  const known = new Set(rows.map(r => r.id));
  const deletedRows = [...aggregates.values()]
    .filter(agg => !known.has(agg.client_api_key_id))
    .map(agg => ({
      id: agg.client_api_key_id, kind: 'client' as const, name: `Deleted key #${agg.client_api_key_id}`,
      maskedKey: null, enabled: false, deleted: true, lastUsedHour: agg.last_hour, ...countsFrom(agg),
    }));

  const all = [...rows, ...deletedRows];
  const totals = sumCounts(all);
  const keys = all
    .map(r => ({ ...r, tokenShare: totals.totalTokens > 0 ? r.totalTokens / totals.totalTokens : 0 }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests || a.id - b.id);

  return { since: sinceHour, totals, keys };
}

/** Usage of a single gateway API key since `since` (see getApiKeyUsage). */
export function getSingleApiKeyUsage(apiKeyId: number, since: string): UsageCounts & { lastUsedHour: string | null } {
  const [row] = readHourlyAggregates(toHourKey(since), apiKeyId);
  return { ...countsFrom(row), lastUsedHour: row?.last_hour ?? null };
}
