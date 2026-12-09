import { describe, it, expect } from 'vitest';
import { checkAllKeys } from '../../services/health.js';

// Bug 7: checkAllKeys chained `.then(() => updateDegradationState())` onto the
// in-flight pass with no `.catch`. When the pass failed, the caller's own
// promise was handled, but that derived promise was not: it surfaced as an
// unhandledRejection, which the process safety net turned into exit(1) and
// every connected agent lost its stream at once.
describe('checkAllKeys failure path', () => {
  it('a failed health pass rejects to its caller and leaves no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      // No initDb() in this file: the pass's first DB read throws, the same
      // shape as a DB error in the middle of a scheduled pass.
      await expect(checkAllKeys()).rejects.toThrow(/Database not initialized/);
      // Give an orphaned derived promise time to be reported.
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
