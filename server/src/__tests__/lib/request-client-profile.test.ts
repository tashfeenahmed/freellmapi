import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';

// The request log names the client profile a request authenticated as:
// resolveAuth() records the profile id in the request-scoped context and
// logRequest() writes it to requests.client_profile_id. The unified key,
// rejected keys and work outside a request scope all write NULL.

vi.mock('../../services/request-retention.js', () => ({
  pruneRequestAnalytics: vi.fn(),
}));

import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { logRequest } from '../../lib/request-log.js';
import { clientContextMiddleware } from '../../lib/client-context.js';
import { resolveAuth, mintClientProfileKey, hashClientProfileKey } from '../../lib/system-prompt.js';

function insertProfile(name: string, enabled = 1): { id: number; key: string } {
  const key = mintClientProfileKey();
  const { encrypted, iv, authTag } = encrypt(key);
  const result = getDb().prepare(`
    INSERT INTO client_profiles (name, token_hash, encrypted_key, iv, auth_tag, system_prompt, enabled)
    VALUES (?, ?, ?, ?, ?, NULL, ?)
  `).run(name, hashClientProfileKey(key), encrypted, iv, authTag, enabled);
  return { id: Number(result.lastInsertRowid), key };
}

// Run fn inside a request scope, the way the express middleware does.
function inRequest(fn: () => void): void {
  const req = { headers: { 'user-agent': 'test' }, socket: { remoteAddress: '10.0.0.1' }, ip: '10.0.0.1' } as unknown as Request;
  clientContextMiddleware(req, {} as Response, fn as NextFunction);
}

function lastProfileId(): number | null {
  const row = getDb().prepare('SELECT client_profile_id FROM requests ORDER BY id DESC LIMIT 1').get() as { client_profile_id: number | null };
  return row.client_profile_id;
}

function log(): void {
  logRequest('groq', 'llama-3.3-70b', 7, 'success', 10, 5, 120, null, null, null, null, 'http');
}

describe('requests.client_profile_id', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });
  afterEach(() => {
    delete process.env.REQUEST_ANALYTICS_LOG_CLIENT;
  });

  it('records the profile id for a request made with a client-profile key', () => {
    insertProfile('first');
    const { id, key } = insertProfile('second');
    inRequest(() => {
      expect(resolveAuth(key)).toMatchObject({ kind: 'profile', profileId: id });
      log();
    });
    expect(lastProfileId()).toBe(id);
  });

  it('writes NULL for the unified key', () => {
    inRequest(() => {
      expect(resolveAuth(getUnifiedApiKey())?.kind).toBe('unified');
      log();
    });
    expect(lastProfileId()).toBeNull();
  });

  it('writes NULL for a disabled profile or an unknown key', () => {
    const { key } = insertProfile('off', 0);
    inRequest(() => {
      expect(resolveAuth(key)).toBeNull();
      expect(resolveAuth('sk-cp-' + '0'.repeat(48))).toBeNull();
      log();
    });
    expect(lastProfileId()).toBeNull();
  });

  it('writes NULL when logging happens outside a request scope', () => {
    const { key } = insertProfile('bg');
    resolveAuth(key); // no request scope: nothing to record into
    log();
    expect(lastProfileId()).toBeNull();
  });

  it('does not leak a profile id into a later request', () => {
    const { id, key } = insertProfile('one');
    inRequest(() => { resolveAuth(key); log(); });
    expect(lastProfileId()).toBe(id);
    inRequest(() => { resolveAuth(getUnifiedApiKey()); log(); });
    expect(lastProfileId()).toBeNull();
  });

  it('still records the profile id when client IP/UA logging is turned off', () => {
    process.env.REQUEST_ANALYTICS_LOG_CLIENT = 'false';
    const { id, key } = insertProfile('private');
    inRequest(() => { resolveAuth(key); log(); });
    const row = getDb().prepare('SELECT client_ip, client_profile_id FROM requests ORDER BY id DESC LIMIT 1').get() as { client_ip: string | null; client_profile_id: number | null };
    expect(row.client_ip).toBeNull();
    expect(row.client_profile_id).toBe(id);
  });
  it('clears the profile id when a later key in the same request is rejected', () => {
    const { key } = insertProfile('a');
    inRequest(() => {
      expect(resolveAuth(key)?.kind).toBe('profile');
      expect(resolveAuth('sk-cp-' + 'f'.repeat(48))).toBeNull();
      expect(resolveAuth(undefined)).toBeNull();
      log();
    });
    expect(lastProfileId()).toBeNull();
  });

  it('keeps concurrent requests apart across awaits, including several rows per request', async () => {
    const a = insertProfile('a');
    const b = insertProfile('b');
    const tick = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const run = (key: string, model: string, delays: number[]) => new Promise<void>((resolve, reject) => {
      const req = { headers: {}, socket: { remoteAddress: '10.0.0.9' }, ip: '10.0.0.9' } as unknown as Request;
      clientContextMiddleware(req, {} as Response, (async () => {
        try {
          resolveAuth(key);
          for (const ms of delays) {
            await tick(ms); // interleave with the other request
            logRequest('groq', model, 7, 'error', 1, 1, 1, 'x', null, null, null, 'http');
          }
          resolve();
        } catch (err) { reject(err); }
      }) as unknown as NextFunction);
    });
    await Promise.all([run(a.key, 'model-a', [5, 1, 8]), run(b.key, 'model-b', [1, 6, 2])]);
    const rows = getDb().prepare(
      "SELECT model_id, client_profile_id FROM requests WHERE model_id IN ('model-a', 'model-b')",
    ).all() as { model_id: string; client_profile_id: number | null }[];
    expect(rows).toHaveLength(6);
    for (const row of rows) {
      expect(row.client_profile_id).toBe(row.model_id === 'model-a' ? a.id : b.id);
    }
  });
});
