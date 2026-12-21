import { describe, it, expect } from 'vitest';
import { isPaymentRequiredError } from '../../lib/error-classify.js';

function upstream(status: number, body: string): Error {
  const err = new Error(`Custom (OpenAI-compatible) API error ${status}: ${body}`);
  (err as Error & { status?: number }).status = status;
  return err;
}

describe('empty-wallet wordings behind an HTTP 403', () => {
  it('classifies the new-api/Agnes "用户额度不足" body as payment-required', () => {
    // Real production line (freellmapi, 2026-12-12):
    // [Proxy] ... err="Custom (OpenAI-compatible) API error 403:
    //   用户额度不足，剩余额度: ￥0.000000 (request id: ...)"
    expect(
      isPaymentRequiredError(
        upstream(403, '用户额度不足，剩余额度: ￥0.000000 (request id: 20261212165553929386388gkd5taZA)'),
      ),
    ).toBe(true);
  });

  it('keeps Zhipu\'s "余额不足" wording classified as payment-required', () => {
    expect(isPaymentRequiredError(upstream(429, '余额不足或无可用资源包,请充值。'))).toBe(true);
  });

  it('does not turn a generic 403 Forbidden into a credit verdict', () => {
    expect(
      isPaymentRequiredError(upstream(403, 'Forbidden. (request id: 20261212165721869420820gaBqxBMx)')),
    ).toBe(false);
  });
});
