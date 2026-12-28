import { describe, it, expect, beforeAll, vi } from 'vitest';

vi.mock('../../services/health.js', () => ({
  checkKeyHealth: vi.fn().mockResolvedValue('invalid'),
  markKeyHealthyFromRequest: vi.fn(),
}));

import { initDb } from '../../db/index.js';
import {
  isAccountRefusalError,
  isAccountVerificationError,
  isAccountSuspendedError,
  isKeyAuthError,
  isKeyScopedFailure,
  isModelAccessForbiddenError,
  isDailyQuotaExhaustedError,
} from '../../lib/error-classify.js';
import {
  accountRefusedBody,
  classifyAttemptError,
  cooldownDecisionForError,
  recordRetryableFailure,
  newFallbackState,
  exhaustedRetryError,
} from '../../lib/fallback-loop.js';
import { isOnCooldown, clearCooldownsForKey, MODEL_FORBIDDEN_COOLDOWN_MS } from '../../services/ratelimit.js';
import { getAllPenalties, type RouteResult } from '../../services/router.js';

const err = (status: number, text: string) => Object.assign(new Error(text), { status });
const e403 = (text: string, provider = 'Relay') => err(403, `${provider} API error 403: ${text}`);

// The account behind the key has to do something first.
const ACCOUNT_GATES = [
  // Captured from Aion, 28 Dec 2026 (#2702).
  'Free-tier access requires a verified payment card. Add one on the Billing page of your dashboard (https://api.aionlabs.ai/app/billing/); nothing is charged. Topping up credits also verifies the account.',
  // Reported for VoidAI and TokenReply (#2706).
  'Your Discord account must be at least 90 days old with a verified email. Link Discord in the dashboard.',
  'access_denied. This model requires a linked Discord account (90+ days, verified email).',
  'access_denied. Link a Discord account to use this free model.',
  'Please link your Discord account',
  'Account verification required. Please verify your email.',
  'Your phone number is not verified.',
  'Please add a payment method to use the API.',
  'You must accept the model terms of use first.',
];
// The plan behind the key does not cover the model.
const PLAN_GATES = [
  // Captured from DreamPrompting, 28 Dec 2026 (#2704); cut like the log cuts it.
  '`cloudflare/@cf/meta/llama-3.3-70b-instruct-fp8-fast` is for paying callers: we pay for each request to Cloudflare Workers AI. It is included with Pro, $9 for 30 days: https://dreamprompting.com/pricing#pro . You can also add your own Cloudflare Workers AI key at ...',
  // Reported for TokenReply (#2703).
  'This model requires a Plus subscription.',
  'this model requires a subscription',
  'Upgrade to Pro to use this model.',
  'This model is not available on your plan.',
  'model llama-guard is not available on the free tier',
];
// 403s with their own handling, or about something that is not the account.
const NOT_REFUSALS: Array<[string, string]> = [
  ['bare', 'Forbidden'],
  ['bare with a request id', 'Forbidden. (request id: 20261228abc)'],
  ['invalid key', 'Invalid API key'],
  ['suspended', 'The Free plan is temporarily disabled due to abuse. You can purchase a plan to continue using the API.'],
  ['suspended account', 'Your account has been suspended. Verify your account.'],
  ['empty wallet', 'Insufficient user quota, remaining: $0.000000. Upgrade your plan.'],
  ['spent allowance', 'The free quota has been exhausted. To continue on a paid plan, add a payment method.'],
  ['daily limit', 'Daily limit reached for the free plan. Upgrade to Pro.'],
  ['monthly limit', 'You have reached your monthly limit. Upgrade to Pro.'],
  ['temporary block', 'Free plan is overloaded, try again later or upgrade to Pro.'],
  ['region', 'This model is not available in your country on the free tier.'],
  ['content policy', 'Your prompt was flagged by our content policy. Upgrade your plan to change the filter.'],
  ['challenge page', '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>Verify your account</body></html>'],
  ['model access without a plan', 'Your API key does not have access to this model'],
  ['model gone', 'Model not found. Upgrade to Pro for more models.'],
];

const route = (): RouteResult => ({
  provider: {} as any,
  platform: 'voidai',
  modelId: 'deepseek-v3.2',
  modelDbId: 270600,
  keyId: 270600,
  apiKey: 'test',
  keyLabel: null,
  displayName: 'VoidAI DeepSeek',
  contextWindow: null,
  endpointScope: '',
  rpdLimit: null,
  tpdLimit: null,
});

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

describe('a 403 that refuses the account or the plan (#2706)', () => {
  it.each(ACCOUNT_GATES)('account gate: %s', text => {
    expect(classifyAttemptError(e403(text))).toBe('account_refused');
    // Another key is another account: it may serve the same model.
    expect(isKeyScopedFailure(e403(text))).toBe(true);
  });

  it.each(PLAN_GATES)('plan gate: %s', text => {
    expect(classifyAttemptError(e403(text))).toBe('account_refused');
    // Still model evidence, like every tier 403 since #256.
    expect(isKeyScopedFailure(e403(text))).toBe(false);
  });

  it.each(NOT_REFUSALS)('keeps its own handling: %s', (_name, text) => {
    expect(isAccountRefusalError(e403(text))).toBe(false);
    expect(classifyAttemptError(e403(text))).not.toBe('account_refused');
  });

  it('is gated on the status, whatever the wording says', () => {
    for (const status of [400, 401, 402, 429, 500]) {
      expect(isAccountRefusalError(err(status, `Relay API error ${status}: requires a Plus subscription, link your Discord account`)), String(status)).toBe(false);
    }
    expect(isAccountRefusalError(new Error('requires a Plus subscription'))).toBe(false);
    expect(isAccountRefusalError(new Error('Relay API error 403: requires a Plus subscription'))).toBe(true);
  });

  it('leaves the neighbouring 403 classifiers alone', () => {
    const voidai = e403(ACCOUNT_GATES[1], 'VoidAI');
    expect(isAccountVerificationError(voidai)).toBe(true);
    expect(isModelAccessForbiddenError(voidai)).toBe(true);
    expect(isAccountSuspendedError(voidai)).toBe(false);
    expect(isKeyAuthError(voidai)).toBe(false);
    expect(isDailyQuotaExhaustedError(voidai)).toBe(false);
  });

  it('keeps the day-long bench, so `auto` does not come back on every request', () => {
    const r = route();
    const refused = e403(ACCOUNT_GATES[1], 'VoidAI');
    expect(cooldownDecisionForError(r, refused)).toEqual({ durationMs: MODEL_FORBIDDEN_COOLDOWN_MS, source: 'tier' });

    const state = newFallbackState();
    recordRetryableFailure(r, refused, state);
    expect(isOnCooldown(r.platform, r.modelId, r.keyId)).toBe(true);
    // The account is refused, not the model: a sibling key stays in play.
    expect(state.skipKeys.has(`${r.platform}:${r.modelId}:${r.keyId}`)).toBe(true);
    expect(state.skipModels.has(r.modelDbId)).toBe(false);
    expect(getAllPenalties().find(p => p.modelDbId === r.modelDbId)).toBeUndefined();
    clearCooldownsForKey(r.keyId);
  });
});

describe('the answer', () => {
  it('names the provider, quotes it, and gives no return time', () => {
    const body = accountRefusedBody(['VoidAI API error 403: Link a Discord account.']);
    expect(body).toMatchObject({ status: 400, type: 'permission_error', code: 'provider_account_action_required' });
    expect(body.message).toContain('VoidAI says: "Link a Discord account."');
    expect(body.message).toContain('a retry does not help');
    expect(body.retryAtMs).toBeUndefined();
  });

  it('stays bounded when many providers refuse', () => {
    const body = accountRefusedBody(Array.from({ length: 40 }, (_, i) => `P${i} API error 403: ${'x'.repeat(220)}`));
    expect(body.message).toContain('(+37 more)');
    expect(body.message.length).toBeLessThan(1200);
  });

  it('is a retryable 502 when the attempt cap stopped the loop among refusals', () => {
    const attempts = [{ platform: 'voidai', modelId: 'm', keyOrdinal: 1, errorClass: 'account_refused' as const }];
    const body = exhaustedRetryError(e403(ACCOUNT_GATES[1]), 1, { attempts });
    expect(body.status).toBe(502);
    expect(body.retryAtMs).toBeUndefined();
  });

  it('keeps the mixed 502 when another provider failed', () => {
    const body = exhaustedRetryError(e403(ACCOUNT_GATES[1]), 2, {
      attempts: [
        { platform: 'voidai', modelId: 'm', keyOrdinal: 1, errorClass: 'account_refused' },
        { platform: 'groq', modelId: 'm', keyOrdinal: 2, errorClass: 'timeout' },
      ],
    });
    expect(body.status).toBe(502);
  });
});
