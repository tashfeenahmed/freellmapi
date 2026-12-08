export interface WrappedStatus {
  active: boolean;
  enabled: boolean;
  start: string | null;
  end: string | null;
  reason: 'active' | 'disabled' | 'before_start' | 'after_end' | 'invalid_date' | 'not_december';
  warning?: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FALSY_ENV_VALUES = new Set(['false', '0', 'no', 'off']);

function isValidUtcDateString(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * Evaluate whether Wrapped is currently active based on WRAPPED_ENABLED,
 * WRAPPED_START, and WRAPPED_END (UTC YYYY-MM-DD, inclusive). With neither
 * date set, it is active in December (UTC) only.
 * Rejects invalid dates with a clear console.warn and keeps the feature off.
 */
export function getWrappedStatus(
  env: Record<string, string | undefined> = process.env,
  now: Date = new Date(),
  warn: (message: string) => void = console.warn,
): WrappedStatus {
  const rawEnabled = env.WRAPPED_ENABLED?.trim().toLowerCase();
  const enabled = rawEnabled ? !FALSY_ENV_VALUES.has(rawEnabled) : true;

  const rawStart = env.WRAPPED_START?.trim() || null;
  const rawEnd = env.WRAPPED_END?.trim() || null;

  if (rawStart && !isValidUtcDateString(rawStart)) {
    const warning = `[wrapped] Invalid WRAPPED_START "${rawStart}" (expected YYYY-MM-DD in UTC); keeping Wrapped off.`;
    warn(warning);
    return { active: false, enabled, start: rawStart, end: rawEnd, reason: 'invalid_date', warning };
  }

  if (rawEnd && !isValidUtcDateString(rawEnd)) {
    const warning = `[wrapped] Invalid WRAPPED_END "${rawEnd}" (expected YYYY-MM-DD in UTC); keeping Wrapped off.`;
    warn(warning);
    return { active: false, enabled, start: rawStart, end: rawEnd, reason: 'invalid_date', warning };
  }

  if (rawStart && rawEnd && rawStart > rawEnd) {
    const warning = `[wrapped] WRAPPED_START (${rawStart}) is after WRAPPED_END (${rawEnd}); keeping Wrapped off.`;
    warn(warning);
    return { active: false, enabled, start: rawStart, end: rawEnd, reason: 'invalid_date', warning };
  }

  if (!enabled) {
    return { active: false, enabled: false, start: rawStart, end: rawEnd, reason: 'disabled' };
  }

  const todayUtc = now.toISOString().slice(0, 10);
  if (rawStart && todayUtc < rawStart) {
    return { active: false, enabled: true, start: rawStart, end: rawEnd, reason: 'before_start' };
  }
  if (rawEnd && todayUtc > rawEnd) {
    return { active: false, enabled: true, start: rawStart, end: rawEnd, reason: 'after_end' };
  }

  // With no explicit window, Wrapped is a year-end feature: December (UTC) only.
  if (!rawStart && !rawEnd && now.getUTCMonth() !== 11) {
    return { active: false, enabled: true, start: null, end: null, reason: 'not_december' };
  }

  return { active: true, enabled: true, start: rawStart, end: rawEnd, reason: 'active' };
}
