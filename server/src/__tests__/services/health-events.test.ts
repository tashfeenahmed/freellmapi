import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import {
  HEALTH_EVENT_DEDUPE_MS,
  noteAttemptFailure,
  __resetHealthEventsForTests,
  __setHealthEventSinkForTests,
  type AttemptFailureSignal,
} from '../../services/health-events.js';

// The fallback loop is the only caller; these tests pin the two decisions it
// out-sources — which failures are operator-worthy, and how often they may
// repeat — without standing up the loop itself.
const delivered: Array<{ type: string; data: Record<string, unknown> }> = [];

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

const sig = (over: Partial<AttemptFailureSignal> = {}): AttemptFailureSignal => ({
  platform: 'groq',
  keyId: 7,
  modelId: 'llama-3.3-70b',
  errorClass: 'transport',
  ...over,
});

// A connection that never opened: no status, undici's wording.
const hostDown = () => Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' });
// An empty wallet: key-scoped, and the platform is otherwise fine.
const noCredits = () => Object.assign(new Error('insufficient credits'), { status: 402 });
// The provider's bad minute, not an outage worth paging for.
const rateLimited = () => Object.assign(new Error('429 Too Many Requests'), { status: 429 });

beforeEach(() => {
  delivered.length = 0;
  __resetHealthEventsForTests();
  __setHealthEventSinkForTests((type, data) => { delivered.push({ type, data }); });
});

afterAll(() => { __setHealthEventSinkForTests(null); });

describe('health webhooks', () => {
  it('reports a dead provider host as provider.down, off the hot path', async () => {
    expect(noteAttemptFailure(sig(), hostDown())).toEqual(['provider.down']);
    // Nothing may run synchronously: the caller is the failed-attempt path.
    expect(delivered).toHaveLength(0);
    await flush();
    expect(delivered).toHaveLength(1);
    expect(delivered[0].type).toBe('provider.down');
    expect(delivered[0].data).toMatchObject({ platform: 'groq', model: 'llama-3.3-70b', keyId: 7 });
  });

  it('does not page on a 429 or a plain 5xx', async () => {
    expect(noteAttemptFailure(sig(), rateLimited())).toEqual([]);
    expect(noteAttemptFailure(sig(), Object.assign(new Error('502 Bad Gateway'), { status: 502 }))).toEqual([]);
    await flush();
    expect(delivered).toHaveLength(0);
  });

  it('reports a drained key as key.exhausted, keyed by the key id', async () => {
    expect(noteAttemptFailure(sig({ keyId: 12 }), noCredits())).toEqual(['key.exhausted']);
    await flush();
    expect(delivered[0]).toMatchObject({ type: 'key.exhausted', data: { keyId: 12, platform: 'groq' } });
  });

  it('dedupes per (kind, subject) inside the window and re-fires after it', async () => {
    const now = 1_000_000;
    expect(noteAttemptFailure(sig(), hostDown(), now)).toEqual(['provider.down']);
    expect(noteAttemptFailure(sig(), hostDown(), now + 1_000)).toEqual([]);
    // A burst of failures inside the window still yields exactly one delivery.
    for (let i = 0; i < 50; i++) noteAttemptFailure(sig(), hostDown(), now + i);
    await flush();
    expect(delivered).toHaveLength(1);
    expect(noteAttemptFailure(sig(), hostDown(), now + HEALTH_EVENT_DEDUPE_MS + 1)).toEqual(['provider.down']);
    await flush();
    expect(delivered).toHaveLength(2);
  });

  it('keeps one noisy provider from muting a different key on it', async () => {
    const now = 2_000_000;
    noteAttemptFailure(sig({ keyId: 1 }), noCredits(), now);
    expect(noteAttemptFailure(sig({ keyId: 2 }), noCredits(), now)).toEqual(['key.exhausted']);
    await flush();
    expect(delivered.map(d => (d.data as any).keyId)).toEqual([1, 2]);
  });

  it('never reports a custom relay host, where every relay shares one platform id', async () => {
    expect(noteAttemptFailure(sig({ platform: 'custom' }), hostDown())).toEqual([]);
    // Its drained key is still worth reporting.
    expect(noteAttemptFailure(sig({ platform: 'custom' }), noCredits())).toEqual(['key.exhausted']);
  });

  it('swallows a failing sink instead of failing the request', async () => {
    __setHealthEventSinkForTests(() => { throw new Error('alerting is down'); });
    expect(noteAttemptFailure(sig(), hostDown())).toEqual(['provider.down']);
    await expect(flush()).resolves.toBeUndefined();
  });
});
