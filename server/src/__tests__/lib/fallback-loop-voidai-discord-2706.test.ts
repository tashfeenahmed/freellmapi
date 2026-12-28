import { describe, it, expect, beforeAll } from 'vitest';
import { initDb } from '../../db/index.js';
import {
  isAccountVerificationError,
  isAccountSuspendedError,
  isKeyAuthError,
  isKeyScopedFailure,
  isModelAccessForbiddenError,
  isDailyQuotaExhaustedError,
} from '../../lib/error-classify.js';
import {
  classifyAttemptError,
  cooldownDecisionForError,
  recordRetryableFailure,
  newFallbackState,
  exhaustedRetryError,
} from '../../lib/fallback-loop.js';
import { blockCause } from '../../lib/block-cause.js';
import { isOnCooldown, clearCooldownsForKey, MODEL_FORBIDDEN_COOLDOWN_MS } from '../../services/ratelimit.js';
import { getAllPenalties, type RouteResult } from '../../services/router.js';

// Observed VoidAI free-tier gate (#2706): HTTP 403 because the account has not
// linked a Discord identity that is ≥90 days old with a verified email. Credits
// can still be positive; waiting until the daily reset cannot satisfy this.

const VOIDAI_DISCORD_403 = () => Object.assign(
  new Error('VoidAI API error 403: Your Discord account must be at least 90 days old with a verified email. Link Discord in the dashboard.'),
  { status: 403 },
);
const VOIDAI_ACCESS_DENIED_DISCORD = () => Object.assign(
  new Error('VoidAI API error 403: access_denied. This model requires a linked Discord account (90+ days, verified email).'),
  { status: 403 },
);
const TOKENREPLY_DISCORD_403 = () => Object.assign(
  new Error('TokenReply API error 403: access_denied. Link a Discord account to use this free model.'),
  { status: 403 },
);
const GENERIC_VERIFY_403 = () => Object.assign(
  new Error('API error 403: Account verification required. Please verify your email.'),
  { status: 403 },
);

const TIER_403 = () => Object.assign(
  new Error('Groq API error 403: model llama-guard is not available on the free tier'),
  { status: 403 },
);
const SUSPENDED = () => Object.assign(
  new Error('NavyAI API error 403: The Free plan is temporarily disabled due to abuse. You can purchase a plan at [redacted-url] to continue using the API.'),
  { status: 403 },
);
const INVALID_KEY_403 = () => Object.assign(
  new Error('LLMTR API error 403: Invalid API key'),
  { status: 403 },
);
const BARE_403 = () => Object.assign(new Error('API error 403: Forbidden'), { status: 403 });
const DAILY_QUOTA = () => Object.assign(
  new Error('Cloudflare API error 429: you have used up your daily free allocation of 10,000 neurons'),
  { status: 429 },
);

const route = (platform = 'voidai'): RouteResult => ({
  provider: {} as any,
  platform,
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

describe('isAccountVerificationError (Discord / account-verification 403, #2706)', () => {
  it('matches VoidAI and TokenReply Discord-eligibility 403s and generic account-verification wording', () => {
    expect(isAccountVerificationError(VOIDAI_DISCORD_403())).toBe(true);
    expect(isAccountVerificationError(VOIDAI_ACCESS_DENIED_DISCORD())).toBe(true);
    expect(isAccountVerificationError(TOKENREPLY_DISCORD_403())).toBe(true);
    expect(isAccountVerificationError(GENERIC_VERIFY_403())).toBe(true);
    expect(isAccountVerificationError(new Error('API error 403: Please link your Discord account'))).toBe(true);
  });

  it('is status-gated: wording on a 429/402 never counts, and existing 403 families stay theirs', () => {
    expect(isAccountVerificationError(DAILY_QUOTA())).toBe(false);
    expect(isAccountVerificationError(Object.assign(new Error('Discord account required'), { status: 429 }))).toBe(false);
    expect(isAccountVerificationError(TIER_403())).toBe(false);
    expect(isAccountVerificationError(SUSPENDED())).toBe(false);
    expect(isAccountVerificationError(INVALID_KEY_403())).toBe(false);
    expect(isAccountVerificationError(BARE_403())).toBe(false);
    expect(isAccountSuspendedError(VOIDAI_DISCORD_403())).toBe(false);
    expect(isKeyAuthError(VOIDAI_DISCORD_403())).toBe(false);
    expect(isDailyQuotaExhaustedError(VOIDAI_DISCORD_403())).toBe(false);
  });
});

describe('VoidAI Discord 403 is not a daily-quota 429 / key_quota lockout', () => {
  it('classifies as account_verification, not forbidden or daily_quota_exhausted', () => {
    expect(classifyAttemptError(VOIDAI_DISCORD_403())).toBe('account_verification');
    expect(classifyAttemptError(VOIDAI_ACCESS_DENIED_DISCORD())).toBe('account_verification');
    expect(classifyAttemptError(TOKENREPLY_DISCORD_403())).toBe('account_verification');
    expect(classifyAttemptError(TIER_403())).toBe('forbidden');
    expect(classifyAttemptError(SUSPENDED())).toBe('forbidden');
    expect(classifyAttemptError(INVALID_KEY_403())).toBe('auth');
    expect(classifyAttemptError(DAILY_QUOTA())).toBe('daily_quota_exhausted');
  });

  it('is key/account-scoped: the model is still reachable on a sibling key', () => {
    expect(isKeyScopedFailure(VOIDAI_DISCORD_403())).toBe(true);
    expect(isModelAccessForbiddenError(VOIDAI_DISCORD_403())).toBe(true);
    expect(isKeyScopedFailure(TIER_403())).toBe(false);
  });

  it('does not infer a 24h key-wide quota or tier lockout', () => {
    const r = route();
    const decision = cooldownDecisionForError(r, VOIDAI_DISCORD_403());
    expect(decision.durationMs).toBe(0);
    expect(decision.durationMs).toBeLessThan(MODEL_FORBIDDEN_COOLDOWN_MS);

    const state = newFallbackState();
    recordRetryableFailure(r, VOIDAI_DISCORD_403(), state);
    expect(isOnCooldown(r.platform, r.modelId, r.keyId)).toBe(false);
    expect(state.skipKeys.has(`${r.platform}:${r.modelId}:${r.keyId}`)).toBe(true);
    expect(state.skipModels.has(r.modelDbId)).toBe(false);
    expect(state.skipPlatforms.has(r.platform)).toBe(false);
    expect(getAllPenalties().find(p => p.modelDbId === r.modelDbId)).toBeUndefined();
    clearCooldownsForKey(r.keyId);
  });

  it('surfaces an actionable 403 account-verification body instead of HTTP 429 key_quota', () => {
    const err = VOIDAI_DISCORD_403();
    const attempts = [{
      platform: 'voidai',
      modelId: 'deepseek-v3.2',
      keyOrdinal: 1,
      errorClass: classifyAttemptError(err),
    }];
    const body = exhaustedRetryError(err, 1, { attempts });
    expect(body.status).toBe(403);
    expect(body.type).toBe('permission_error');
    expect(body.code).toBe('provider_account_verification_required');
    expect(body.retryAtMs).toBeUndefined();
    expect(body.cause).toBeUndefined();
    expect(body.message.toLowerCase()).toMatch(/discord|verif/);
    expect(body.message.toLowerCase()).toMatch(/not a depleted daily quota|waiting for the next reset will not/);
    expect(body.code).not.toBe('rate_limit_exceeded');
    expect(blockCause({ status: body.status, requireVision: false, attempts })).toBeUndefined();
  });

  it('keeps a mixed trail from promising recovery-by-waiting', () => {
    const body = exhaustedRetryError(VOIDAI_DISCORD_403(), 2, {
      attempts: [
        { platform: 'voidai', modelId: 'deepseek-v3.2', keyOrdinal: 1, errorClass: 'account_verification' },
        { platform: 'groq', modelId: 'llama', keyOrdinal: 2, errorClass: 'timeout' },
      ],
    });
    expect(body.status).toBe(502);
    expect(body.code).not.toBe('rate_limit_exceeded');
  });
});
