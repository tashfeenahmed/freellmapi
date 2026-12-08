import { describe, expect, it, vi } from 'vitest';
import { getWrappedStatus } from '../../lib/wrapped-status.js';

describe('getWrappedStatus', () => {
  const now = new Date('2026-12-08T12:00:00.000Z');

  it('defaults to active when WRAPPED_ENABLED, WRAPPED_START, and WRAPPED_END are unset', () => {
    const status = getWrappedStatus({}, now);
    expect(status).toEqual({
      active: true,
      enabled: true,
      start: null,
      end: null,
      reason: 'active',
    });
  });

  it('with no dates set, is active only in December (UTC)', () => {
    expect(getWrappedStatus({}, new Date('2026-12-01T00:00:00.000Z')).active).toBe(true);
    expect(getWrappedStatus({}, new Date('2026-12-31T23:59:59.000Z')).active).toBe(true);
    expect(getWrappedStatus({}, new Date('2026-11-30T23:59:59.000Z'))).toMatchObject({ active: false, reason: 'not_december' });
    expect(getWrappedStatus({}, new Date('2027-01-01T00:00:00.000Z'))).toMatchObject({ active: false, reason: 'not_december' });
    expect(getWrappedStatus({}, new Date('2026-06-15T12:00:00.000Z')).active).toBe(false);
  });

  it('an explicit WRAPPED_START / WRAPPED_END window replaces the December default', () => {
    const june = new Date('2026-06-15T12:00:00.000Z');
    expect(getWrappedStatus({ WRAPPED_START: '2026-06-01', WRAPPED_END: '2026-06-30' }, june).active).toBe(true);
    expect(getWrappedStatus({ WRAPPED_START: '2026-06-01' }, june).active).toBe(true);
  });

  it('turns off when WRAPPED_ENABLED is false/0/no/off', () => {
    for (const val of ['false', '0', 'no', 'off', 'FALSE']) {
      const status = getWrappedStatus({ WRAPPED_ENABLED: val }, now);
      expect(status.active).toBe(false);
      expect(status.enabled).toBe(false);
      expect(status.reason).toBe('disabled');
    }
  });

  it('treats WRAPPED_START and WRAPPED_END as inclusive UTC YYYY-MM-DD bounds', () => {
    expect(getWrappedStatus({ WRAPPED_START: '2026-12-08', WRAPPED_END: '2026-12-08' }, now).active).toBe(true);
    expect(getWrappedStatus({ WRAPPED_START: '2026-12-09' }, now)).toMatchObject({ active: false, reason: 'before_start' });
    expect(getWrappedStatus({ WRAPPED_END: '2026-12-07' }, now)).toMatchObject({ active: false, reason: 'after_end' });
  });

  it('rejects invalid dates and inverted ranges with a clear warning and keeps Wrapped off', () => {
    const warn = vi.fn();

    const badStart = getWrappedStatus({ WRAPPED_START: '2026-02-30' }, now, warn);
    expect(badStart.active).toBe(false);
    expect(badStart.reason).toBe('invalid_date');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('WRAPPED_START'));

    warn.mockClear();
    const badEnd = getWrappedStatus({ WRAPPED_END: '12/08/2026' }, now, warn);
    expect(badEnd.active).toBe(false);
    expect(badEnd.reason).toBe('invalid_date');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('WRAPPED_END'));

    warn.mockClear();
    const inverted = getWrappedStatus({ WRAPPED_START: '2026-12-10', WRAPPED_END: '2026-12-01' }, now, warn);
    expect(inverted.active).toBe(false);
    expect(inverted.reason).toBe('invalid_date');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('after WRAPPED_END'));
  });
});
