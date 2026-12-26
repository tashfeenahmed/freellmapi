import { z } from 'zod';
import { getSetting, setSetting } from '../db/index.js';

// Websites the user lets call the model API from a browser (#2502), set in the
// dashboard and read per request, so a change needs no restart. They reach the
// /v1 surfaces only; DASHBOARD_ORIGINS stays the way to open the whole API.

const ALLOWED_ORIGINS_SETTING = 'allowed_origins';

// "https://app.example.com/" becomes the origin a browser sends. No wildcard.
const originSchema = z.string().transform((value, ctx) => {
  try {
    const url = new URL(value.trim());
    // URL accepts these in a host name; as an origin they never match a site.
    if (/^https?:$/.test(url.protocol) && !/[*,]/.test(url.hostname)) return url.origin;
  } catch { /* reported below */ }
  ctx.addIssue({ code: 'custom', message: 'Enter a full website address, like https://app.example.com' });
  return z.NEVER;
});

export const allowedOriginsSchema = z.object({ origins: z.array(originSchema) });

export function getAllowedOrigins(): string[] {
  try {
    const stored = JSON.parse(getSetting(ALLOWED_ORIGINS_SETTING) ?? '[]');
    return Array.isArray(stored) ? stored : [];
  } catch {
    return [];
  }
}

export function setAllowedOrigins(origins: string[]): string[] {
  const unique = [...new Set(origins)];
  setSetting(ALLOWED_ORIGINS_SETTING, JSON.stringify(unique));
  return unique;
}

export function isAllowedWebsite(origin: string, path: string): boolean {
  return /^\/v1(beta)?(\/|$)/.test(path) && getAllowedOrigins().includes(origin);
}
