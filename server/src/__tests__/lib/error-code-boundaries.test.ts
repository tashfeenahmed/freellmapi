import { describe, expect, it } from 'vitest';
import { isModelAccessForbiddenError, isModelNotFoundError, isRetryableError } from '../../lib/error-classify.js';

describe('HTTP error codes in free-form provider errors', () => {
  it.each(['14041', '14100', '14290', '15000', '15030', '14130'])(
    'does not treat token count %s as an HTTP error code', count => {
      const err = Object.assign(new Error(`Requested ${count} tokens`), { status: 400 });
      expect(isModelNotFoundError(err)).toBe(false);
      expect(isRetryableError(err)).toBe(false);
      expect(isModelNotFoundError(new Error(`Requested ${count} tokens`))).toBe(false);
      expect(isRetryableError(new Error(`Requested ${count} tokens`))).toBe(false);
    },
  );

  it.each([404, 410])('treats structured status %s as model-not-found', status => {
    const err = Object.assign(new Error('upstream rejected request'), { status });
    expect(isModelNotFoundError(err)).toBe(true);
    expect(isRetryableError(err)).toBe(true);
  });

  it.each([404, 410])('recognizes standalone status %s when no status is attached', status => {
    const err = new Error(`Provider HTTP ${status}`);
    expect(isModelNotFoundError(err)).toBe(true);
    expect(isRetryableError(err)).toBe(true);
  });

  it('treats status zero as an absent HTTP status', () => {
    const err = Object.assign(new Error('Provider HTTP 404'), { status: 0 });
    expect(isModelNotFoundError(err)).toBe(true);
    expect(isRetryableError(err)).toBe(true);
  });

  it.each([404, 410])('does not override another structured status with a text code %s', code => {
    const err = Object.assign(new Error(`response mentioned ${code}`), { status: 400 });
    expect(isModelNotFoundError(err)).toBe(false);
    expect(isRetryableError(err)).toBe(false);
  });

  it.each([429, 500, 503, 413])('still recognizes a standalone retryable code %s', status => {
    expect(isRetryableError(new Error(`Provider HTTP ${status}`))).toBe(true);
  });

  it('preserves explicit model-not-found wording even on status 400', () => {
    const err = Object.assign(new Error('No model found: test-model'), { status: 400 });
    expect(isModelNotFoundError(err)).toBe(true);
  });

  it('does not treat token counts or request ids containing 403 as model-access forbidden', () => {
    expect(isModelAccessForbiddenError(new Error('Requested 14032 tokens'))).toBe(false);
    expect(isModelAccessForbiddenError(Object.assign(new Error('Requested 2403 tokens'), { status: 400 }))).toBe(false);
    expect(isModelAccessForbiddenError(Object.assign(
      new Error('Groq API error 429: Rate limit reached for model `openai/gpt-oss-120b` in organization `org_x` service tier `on_demand` on tokens per minute (TPM): Limit 300000, Used 240318, Requested 80000. Please try again in 15s.'),
      { status: 429 },
    ))).toBe(false);
    expect(isModelAccessForbiddenError(Object.assign(
      new Error('Internal server error (request_id: req_403_999)'),
      { status: 500 },
    ))).toBe(false);
  });

  it('recognizes standalone 403 when no other status is attached, and does not override 429/500', () => {
    expect(isModelAccessForbiddenError(new Error('Provider HTTP 403'))).toBe(true);
    expect(isModelAccessForbiddenError(new Error('Provider HTTP (403)'))).toBe(true);
    expect(isModelAccessForbiddenError(Object.assign(new Error('upstream error'), { status: 403 }))).toBe(true);
    expect(isModelAccessForbiddenError(Object.assign(new Error('response mentioned 403'), { status: 429 }))).toBe(false);
    expect(isModelAccessForbiddenError(Object.assign(new Error('response mentioned 403'), { status: 500 }))).toBe(false);
  });
});

describe('isModelNotFoundError gates its wording on the status (#2242)', () => {
  it.each([500, 502, 503, 429])('does not classify a structured %s whose message says not found / no endpoints', status => {
    expect(isModelNotFoundError(Object.assign(new Error('upstream route not found'), { status }))).toBe(false);
    expect(isModelNotFoundError(Object.assign(new Error('No endpoints found for this request'), { status }))).toBe(false);
    expect(isModelNotFoundError(Object.assign(new Error('model not found in cache, retry later'), { status }))).toBe(false);
  });

  it.each([500, 503, 429])('does not classify a status-less error that states %s', status => {
    expect(isModelNotFoundError(new Error(`Provider API error ${status}: backend not found`))).toBe(false);
    expect(isModelNotFoundError(new Error(`Provider API error ${status}: upstream returned 404`))).toBe(false);
    expect(isModelNotFoundError(new Error(`Provider key validation inconclusive (HTTP ${status}): not found`))).toBe(false);
  });

  it('still classifies a real 404/410 with such a message, structured or stated', () => {
    expect(isModelNotFoundError(Object.assign(new Error('Not Found'), { status: 404 }))).toBe(true);
    expect(isModelNotFoundError(Object.assign(new Error('Gone'), { status: 410 }))).toBe(true);
    expect(isModelNotFoundError(new Error('Provider API error 404: model not found'))).toBe(true);
    expect(isModelNotFoundError(new Error('Provider API error 410: Gone'))).toBe(true);
  });

  it('still classifies the 400 model-not-found phrasings, structured or stated', () => {
    expect(isModelNotFoundError(Object.assign(new Error('Groq API error 400: model not found'), { status: 400 }))).toBe(true);
    expect(isModelNotFoundError(Object.assign(new Error('unknown model'), { status: 400 }))).toBe(true);
    expect(isModelNotFoundError(new Error('API error 400: No endpoints found for x/y:free'))).toBe(true);
  });

  it('no longer reads the bare word "gone" as a removed model', () => {
    expect(isModelNotFoundError(new Error('socket gone'))).toBe(false);
    expect(isModelNotFoundError(new Error('the model has undergone maintenance'))).toBe(false);
    expect(isModelNotFoundError(Object.assign(new Error('connection gone'), { status: 400 }))).toBe(false);
    expect(isModelNotFoundError(Object.assign(new Error('upstream gone'), { status: 503 }))).toBe(false);
  });
});
