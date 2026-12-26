import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// #2350: "When the key is suspended, no other provider is rotated in."
// Providers word a suspended key in ways the NavyAI-only matcher missed:
// Google answers a banned AI Studio key with 403 "Permission denied: Consumer
// 'api_key:...' has been suspended." and Groq a restricted organization with a
// 400. Read as a model-tier 403 (or a request-shape 400), the loop benched one
// model per hop and the next hop picked the SAME dead key on the platform's
// next model, so the request spent its hops on one suspended key before any
// other provider was tried. One hop must be enough: the key is benched on every
// model of its platform, and the next hop goes to another provider.

vi.mock('../../services/health.js', () => ({
  checkKeyHealth: vi.fn(),
  markKeyHealthyFromRequest: vi.fn(),
}));

import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import {
  runFallbackLoop,
  newFallbackState,
  classifyAttemptError,
  resetModelFailureWindows,
  type AttemptRecord,
  type FallbackHooks,
  type FallbackState,
} from '../../lib/fallback-loop.js';
import { isAccountSuspendedError, isKeyScopedFailure } from '../../lib/error-classify.js';
import { isOnCooldown, clearCooldownsForKey, resetKeyLocalityCache } from '../../services/ratelimit.js';
import type { RouteResult } from '../../services/router.js';

const GOOGLE_SUSPENDED = () => Object.assign(
  new Error("Google API error 403: Permission denied: Consumer 'api_key:AIzaSyDUMMY' has been suspended."),
  { status: 403, providerRejection: 'upstream' as const },
);
const GROQ_RESTRICTED = () => Object.assign(
  new Error('Groq API error 400: Organization has been restricted. Please reach out to support if you believe this was in error.'),
  { status: 400, providerRejection: 'upstream' as const },
);

let googleKey = 0;
let groqKey = 0;
let mistralKey = 0;

function insertKey(platform: string, label: string): number {
  const { encrypted, iv, authTag } = encrypt(`test-${label}`);
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, ?, ?, ?, ?, 'healthy', 1)
  `).run(platform, label, encrypted, iv, authTag).lastInsertRowid);
}

function routesFor(platform: string, keyId: number): RouteResult[] {
  const rows = getDb().prepare(
    'SELECT id, model_id FROM models WHERE platform = ? AND enabled = 1 ORDER BY id',
  ).all(platform) as { id: number; model_id: string }[];
  return rows.map(r => ({
    provider: {} as any,
    modelId: r.model_id,
    modelDbId: r.id,
    apiKey: 'k',
    keyId,
    platform,
    displayName: r.model_id,
    rpdLimit: null,
    tpdLimit: null,
  }));
}

/** A small router over a fixed candidate order that honours what the loop
 *  books: request-scoped skips and persisted cooldowns. */
function pick(candidates: RouteResult[], state: FallbackState): RouteResult {
  const next = candidates.find(r =>
    !state.skipPlatforms.has(r.platform) &&
    !state.skipModels.has(r.modelDbId) &&
    !state.skipKeys.has(`${r.platform}:${r.modelId}:${r.keyId}`) &&
    !isOnCooldown(r.platform, r.modelId, r.keyId));
  if (!next) throw Object.assign(new Error('All models exhausted'), { status: 429 });
  return next;
}

async function runOnce(candidates: RouteResult[], failing: string, err: () => Error) {
  const state = newFallbackState();
  const attempts: AttemptRecord[] = [];
  const served: string[] = [];
  let fatal = false;
  let exhausted = false;
  const hooks: FallbackHooks = {
    state,
    attemptLog: attempts,
    timeBudgetMs: 0,
    route: () => pick(candidates, state),
    dispatch: async (r) => {
      if (r.platform === failing) throw err();
      served.push(`${r.platform}/${r.modelId}`);
      return 'done';
    },
    logFailure: () => {},
    onFatal: () => { fatal = true; },
    onRoutingExhausted: () => { exhausted = true; },
    onExhausted: () => { exhausted = true; },
  };
  await runFallbackLoop(hooks);
  return { attempts, served, fatal, exhausted };
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  getDb().prepare('DELETE FROM api_keys').run();
  googleKey = insertKey('google', 'google-suspended');
  groqKey = insertKey('groq', 'groq-restricted');
  mistralKey = insertKey('mistral', 'mistral-ok');
  resetKeyLocalityCache();
});

beforeEach(() => {
  for (const k of [googleKey, groqKey, mistralKey]) clearCooldownsForKey(k);
  resetModelFailureWindows();
});

describe('suspended-key wordings (#2350)', () => {
  it('reads the provider wordings of a suspended key or account as key-scoped', () => {
    const yes: Array<[string, number]> = [
      ["Google API error 403: Permission denied: Consumer 'api_key:AIzaSyDUMMY' has been suspended.", 403],
      ['API error 403: Your API key has been suspended. Contact support.', 403],
      ['API error 403: This API key is disabled', 403],
      ['API error 403: Your organization has been disabled.', 403],
      ['API error 403: {"error":{"code":"CONSUMER_SUSPENDED"}}', 403],
      ['Groq API error 400: Organization has been restricted. Please reach out to support.', 400],
      ['API error 400: {"code":"organization_restricted"}', 400],
    ];
    for (const [message, status] of yes) {
      const err = Object.assign(new Error(message), { status });
      expect(isAccountSuspendedError(err), message).toBe(true);
      expect(isKeyScopedFailure(err), message).toBe(true);
      expect(classifyAttemptError(err), message).toBe('forbidden');
    }
  });

  it('never condemns a key on a model-tier 403, an ordinary 400 or a soft 400 wording', () => {
    const no: Array<[string, number]> = [
      ['Groq API error 403: model llama-guard is not available on the free tier', 403],
      ['API error 403: This model is disabled for your account', 403],
      ['API error 403: Requests from this referer are blocked. API key restrictions apply.', 403],
      ['API error 400: max_tokens must be at most 8192', 400],
      // The soft present-tense wording stays 403-only (existing rule).
      ['API error 400: The Free plan is temporarily disabled due to abuse', 400],
      ['API error 429: Your account has been suspended for 60 seconds of burst traffic', 429],
    ];
    for (const [message, status] of no) {
      expect(isAccountSuspendedError(Object.assign(new Error(message), { status })), message).toBe(false);
    }
  });
});

describe('a suspended key fails over to another provider in one hop (#2350)', () => {
  it('Google CONSUMER_SUSPENDED 403: one Google hop, then the next provider serves', async () => {
    const google = routesFor('google', googleKey);
    expect(google.length).toBeGreaterThan(2);
    const candidates = [...google, ...routesFor('mistral', mistralKey)];

    const first = await runOnce(candidates, 'google', GOOGLE_SUSPENDED);
    expect(first.fatal).toBe(false);
    expect(first.exhausted).toBe(false);
    expect(first.served).toHaveLength(1);
    expect(first.served[0]).toMatch(/^mistral\//);
    expect(first.attempts.filter(a => a.platform === 'google')).toHaveLength(1);

    // The key is benched on every Google model, so the next request does not
    // pay the dead key again.
    for (const r of google) expect(isOnCooldown('google', r.modelId, googleKey), r.modelId).toBe(true);
    const second = await runOnce(candidates, 'google', GOOGLE_SUSPENDED);
    expect(second.attempts).toHaveLength(0);
    expect(second.served[0]).toMatch(/^mistral\//);
  });

  it('Groq organization_restricted 400: one Groq hop, not one per Groq model', async () => {
    const groq = routesFor('groq', groqKey);
    expect(groq.length).toBeGreaterThan(2);
    const candidates = [...groq, ...routesFor('mistral', mistralKey)];

    const run = await runOnce(candidates, 'groq', GROQ_RESTRICTED);
    expect(run.fatal).toBe(false);
    expect(run.served[0]).toMatch(/^mistral\//);
    const groqHops = run.attempts.filter(a => a.platform === 'groq');
    expect(groqHops).toHaveLength(1);
    expect(groqHops[0].errorClass).toBe('forbidden');
    for (const r of groq) expect(isOnCooldown('groq', r.modelId, groqKey), r.modelId).toBe(true);
  });
});
