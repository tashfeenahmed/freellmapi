import { createHash } from 'node:crypto';
import { getDb, getSetting, setSetting } from '../db/index.js';

// Reserve before dispatch, including ambiguous timeouts. This caps local usage,
// not activity on another installation or on the provider's own dashboard.
export function reserveMonthlyCalls(provider: 'nyckel' | 'cloudinary', account: string, units: number) {
  const name = provider + '_usage_' + createHash('sha256').update(account).digest('hex');
  const month = new Date().toISOString().slice(0, 7);
  const limit = provider === 'nyckel' ? 100 : 50;
  return getDb().transaction(() => {
    const [period, count] = (getSetting(name) ?? '').split(':');
    const used = period === month ? Number(count) : 0;
    if (!Number.isSafeInteger(used) || used < 0 || used + units > limit) return false;
    setSetting(name, month + ':' + (used + units));
    return true;
  })();
}
