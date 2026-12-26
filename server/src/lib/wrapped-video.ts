// Year-in-review video ("2026 Wrapped") payload.
//
// The dashboard can ask the FreeLLMAPI Wrapped service (wrapped.freellmapi.co)
// to render a short story video of the install's year. Only aggregate numbers
// leave the install, and only after the user confirms in the dialog, where the
// exact payload is shown. Never sent: prompts, replies, API keys, key labels, or
// custom endpoint URLs and model names (every custom endpoint becomes
// "custom" / "Custom model").
//
// Pure: the analytics route reads the rows and passes them in.

export const WRAPPED_VIDEO_YEAR = 2026;
export const WRAPPED_VIDEO_SERVICE_DEFAULT = 'https://wrapped.freellmapi.co';

export interface WrappedVideoTotals {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  success: number;
  errors: number;
}

export interface WrappedVideoModelRow {
  platform: string;
  model_id: string;
  display_name: string | null;
  requests: number;
  tokens: number;
}

export interface WrappedVideoProviderRow {
  platform: string;
  requests: number;
}

export interface WrappedVideoInput {
  installId: string;
  appVersion: string | null;
  platform: 'desktop' | 'docker' | 'server';
  locale: string | null;
  today: string; // YYYY-MM-DD (UTC)
  totals: WrappedVideoTotals;
  daily: Array<[string, number]>; // ascending, one row per day with requests
  models: WrappedVideoModelRow[]; // every (platform, model) seen this year
  providers: WrappedVideoProviderRow[]; // every platform seen this year
}

export interface WrappedVideoPayload {
  installId: string;
  appVersion: string | null;
  platform: string;
  locale: string | null;
  period: { from: string; to: string };
  totals: { requests: number; inputTokens: number; outputTokens: number };
  daily: Array<[string, number]>;
  topModels: Array<{ provider: string; model: string; displayName: string | null; requests: number; tokens: number }>;
  topProviders: Array<{ provider: string; requests: number }>;
  modelsTried: number;
  providersTried: number;
  successRate: number;
}

const CUSTOM = 'custom';
const LOCALE_RE = /^[a-z]{2}(-[A-Za-z]{2,4})?$/;

const isCustom = (platform: string) => platform === CUSTOM || platform.startsWith('custom:');

/**
 * Build the service payload, or null when there is nothing to make a video of
 * (no requests this year, or the per-model log has been pruned to nothing).
 */
export function buildWrappedVideoPayload(input: WrappedVideoInput): WrappedVideoPayload | null {
  const yearStart = `${WRAPPED_VIDEO_YEAR}-01-01`;
  const yearEnd = `${WRAPPED_VIDEO_YEAR}-12-31`;
  const to = input.today < yearEnd ? input.today : yearEnd;

  const daily = input.daily
    .filter(([day, n]) => day >= yearStart && day <= to && n > 0)
    .slice(0, 366);
  if (daily.length === 0) return null;

  // The hourly rollup and the per-request log can disagree a little at the
  // edges (pruning, a request in flight). The service rejects totals smaller
  // than their parts, so the total is at least the daily sum.
  const dailySum = daily.reduce((s, [, n]) => s + n, 0);
  const requests = Math.max(input.totals.requests, dailySum);
  if (requests < 1) return null;

  // Custom endpoints collapse into one anonymous provider and model.
  const modelMap = new Map<string, { provider: string; model: string; displayName: string | null; requests: number; tokens: number }>();
  for (const row of input.models) {
    if (row.requests < 1) continue;
    const custom = isCustom(row.platform);
    const key = custom ? CUSTOM : `${row.platform}\u0000${row.model_id}`;
    const cur = modelMap.get(key) ?? {
      provider: custom ? CUSTOM : row.platform,
      model: custom ? CUSTOM : row.model_id,
      displayName: custom ? 'Custom model' : (row.display_name || null),
      requests: 0,
      tokens: 0,
    };
    cur.requests += row.requests;
    cur.tokens += Math.max(0, row.tokens || 0);
    modelMap.set(key, cur);
  }
  const providerMap = new Map<string, number>();
  for (const row of input.providers) {
    if (row.requests < 1) continue;
    const p = isCustom(row.platform) ? CUSTOM : row.platform;
    providerMap.set(p, (providerMap.get(p) ?? 0) + row.requests);
  }
  if (modelMap.size === 0 || providerMap.size === 0) return null;

  const byRequests = <T extends { requests: number }>(a: T, b: T) => b.requests - a.requests;
  const topModels = [...modelMap.values()]
    .sort((a, b) => byRequests(a, b) || b.tokens - a.tokens || a.model.localeCompare(b.model))
    .slice(0, 5)
    .map(m => ({ ...m, requests: Math.min(m.requests, requests) }));
  const topProviders = [...providerMap.entries()]
    .map(([provider, n]) => ({ provider, requests: Math.min(n, requests) }))
    .sort((a, b) => byRequests(a, b) || a.provider.localeCompare(b.provider))
    .slice(0, 6);

  const decided = input.totals.success + input.totals.errors;
  const successRate = decided > 0 ? Math.round((input.totals.success / decided) * 1000) / 1000 : 1;

  return {
    installId: input.installId,
    appVersion: input.appVersion ? input.appVersion.slice(0, 32) : null,
    platform: input.platform,
    locale: input.locale && LOCALE_RE.test(input.locale) ? input.locale : null,
    period: { from: daily[0][0], to },
    totals: {
      requests,
      inputTokens: Math.max(0, input.totals.inputTokens),
      outputTokens: Math.max(0, input.totals.outputTokens),
    },
    daily,
    topModels,
    topProviders,
    modelsTried: Math.max(1, modelMap.size),
    providersTried: Math.max(1, providerMap.size),
    successRate: Math.min(1, Math.max(0, successRate)),
  };
}

// ---- When the Wrapped button shows ------------------------------------------
//
// Year-end feature: December (UTC) only. WRAPPED_ENABLED=false turns it off.
// WRAPPED_START / WRAPPED_END (UTC YYYY-MM-DD, inclusive) replace the December
// default, e.g. to test it in another month. An invalid date keeps it off.

export interface WrappedAvailability {
  active: boolean;
  reason: 'active' | 'disabled' | 'not_december' | 'outside_window' | 'invalid_date';
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (v: string) => {
  if (!DAY_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

export function wrappedAvailability(
  env: Record<string, string | undefined>,
  now: Date,
): WrappedAvailability {
  const enabled = (env.WRAPPED_ENABLED ?? '').trim().toLowerCase();
  if (['false', '0', 'no', 'off'].includes(enabled)) return { active: false, reason: 'disabled' };

  const start = env.WRAPPED_START?.trim() || null;
  const end = env.WRAPPED_END?.trim() || null;
  if ((start && !validDay(start)) || (end && !validDay(end)) || (start && end && start > end)) {
    return { active: false, reason: 'invalid_date' };
  }
  const today = now.toISOString().slice(0, 10);
  if (start || end) {
    const inside = (!start || today >= start) && (!end || today <= end);
    return inside ? { active: true, reason: 'active' } : { active: false, reason: 'outside_window' };
  }
  return now.getUTCMonth() === 11 ? { active: true, reason: 'active' } : { active: false, reason: 'not_december' };
}
