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
