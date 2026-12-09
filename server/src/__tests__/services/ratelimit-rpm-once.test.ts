import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb } from '../../db/index.js';
import {
  canMakeRequest, canUseProviderMinute, recordRequest, acquireLease, releaseLease, resetLeases,
} from '../../services/ratelimit.js';
import { recordUpstreamSuccess } from '../../lib/fallback-loop.js';

/**
 * A provider counts a request once, in the minute it was SENT. A long stream
 * used to take that slot twice: as an in-flight lease for the whole stream,
 * then again as a request recorded when it ended. On a low-RPM free model the
 * slot stayed busy for the stream's length plus a minute.
 */
const RPM1 = { rpm: 1, rpd: null, tpm: null, tpd: null };
const RPM2 = { rpm: 2, rpd: null, tpm: null, tpd: null };
const RPD1 = { rpm: null, rpd: 1, tpm: null, tpd: null };

let keyId = 71000;

function leasedRoute(ageMs: number) {
  const leasedAt = Date.now() - ageMs;
  const leaseId = acquireLease('groq', 'rpm-model', keyId, 100, leasedAt);
  return {
    provider: {} as any,
    modelId: 'rpm-model',
    modelDbId: 990001,
    apiKey: 'k',
    keyId,
    keyLabel: null,
    platform: 'groq',
    displayName: 'RPM Model',
    contextWindow: null,
    endpointScope: '',
    rpdLimit: null,
    tpdLimit: null,
    leasedAt,
    release: () => releaseLease(leaseId),
  };
}

describe('RPM slot counted once', () => {
  beforeEach(() => {
    initDb(':memory:');
    resetLeases();
    keyId++;
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    resetLeases();
    vi.restoreAllMocks();
    delete process.env.PROVIDER_MINUTE_REQUEST_CAP_GROQ;
  });

  it('records a finished request in the minute it was sent', () => {
    recordRequest('groq', 'rpm-model', keyId, Date.now() - 90_000);
    expect(canMakeRequest('groq', 'rpm-model', keyId, RPM1)).toBe(true);
    // Still one of today's requests.
    expect(canMakeRequest('groq', 'rpm-model', keyId, RPD1)).toBe(false);
  });

  it('a request still in flight holds its minute slot only for its first minute', () => {
    leasedRoute(5_000);
    expect(canMakeRequest('groq', 'rpm-model', keyId, RPM1)).toBe(false);
    resetLeases();
    leasedRoute(61_000);
    expect(canMakeRequest('groq', 'rpm-model', keyId, RPM1)).toBe(true);
    expect(canMakeRequest('groq', 'rpm-model', keyId, RPD1)).toBe(false);
  });

  it('a 2-minute stream frees its minute slot as soon as it ends', () => {
    const route = leasedRoute(120_000);
    recordUpstreamSuccess(route as any, 100);
    route.release();
    expect(canMakeRequest('groq', 'rpm-model', keyId, RPM1)).toBe(true);
    expect(canMakeRequest('groq', 'rpm-model', keyId, RPD1)).toBe(false);
  });

  it('a short request is counted exactly once for the rest of its minute', () => {
    const route = leasedRoute(5_000);
    recordUpstreamSuccess(route as any, 100);
    route.release();
    expect(canMakeRequest('groq', 'rpm-model', keyId, RPM1)).toBe(false);
    expect(canMakeRequest('groq', 'rpm-model', keyId, RPM2)).toBe(true);
  });

  it('the provider-wide minute cap ages in-flight requests out the same way', () => {
    process.env.PROVIDER_MINUTE_REQUEST_CAP_GROQ = '1';
    leasedRoute(5_000);
    expect(canUseProviderMinute('groq', keyId)).toBe(false);
    resetLeases();
    leasedRoute(61_000);
    expect(canUseProviderMinute('groq', keyId)).toBe(true);
  });
});
