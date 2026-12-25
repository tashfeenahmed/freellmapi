import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { routeRequest, setRoutingStrategy } from '../../services/router.js';
import { resolveEffectiveModelId, effectiveGoogleTarget } from '@freellmapi/shared/google-aliases.js';

describe('Google Gemini redirected alias deduplication (#2622)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  beforeEach(() => {
    const db = getDb();
    setRoutingStrategy('priority');
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM fallback_config').run();
    db.prepare('DELETE FROM models').run();
    db.prepare("DELETE FROM settings WHERE key = 'active_profile_id'").run();

    const { encrypted, iv, authTag } = encrypt('google-test-key');
    db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('google', 'test', ?, ?, ?, 'healthy', 1)
    `).run(encrypted, iv, authTag);
  });

  function addGoogleModel(modelId: string, displayName: string, priority: number): number {
    const db = getDb();
    const res = db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, context_window)
      VALUES ('google', ?, ?, ?, 1, 'Large', 1, 1048576)
    `).run(modelId, displayName, priority);
    const id = Number(res.lastInsertRowid);
    db.prepare(`
      INSERT INTO fallback_config (model_db_id, priority, enabled)
      VALUES (?, ?, 1)
    `).run(id, priority);
    return id;
  }

  it('maps documented Google Gemini redirects and leaves other platforms untouched', () => {
    expect(resolveEffectiveModelId('google', 'gemini-3.5-flash')).toBe('gemini-3.6-flash');
    expect(resolveEffectiveModelId('google', 'gemini-3.7-flash')).toBe('gemini-3.8-flash');
    expect(resolveEffectiveModelId('google', 'gemini-2.5-flash')).toBe('gemini-3.5-flash-lite');
    expect(resolveEffectiveModelId('google', 'gemini-3.6-flash')).toBeUndefined();
    expect(resolveEffectiveModelId('openrouter', 'gemini-3.5-flash')).toBeUndefined();

    expect(effectiveGoogleTarget('google', 'gemini-3.5-flash')).toBe('gemini-3.6-flash');
    expect(effectiveGoogleTarget('google', 'gemini-3.6-flash')).toBe('gemini-3.6-flash');
    expect(effectiveGoogleTarget('google', 'gemini-3.5-flash-lite')).toBe('gemini-3.5-flash-lite');
    expect(effectiveGoogleTarget('openrouter', 'gemini-3.5-flash')).toBeUndefined();
  });

  it('skips the redirected alias target during automatic fallback while keeping distinct models eligible', () => {
    const id35 = addGoogleModel('gemini-3.5-flash', 'Gemini 3.5 Flash', 1);
    const id36 = addGoogleModel('gemini-3.6-flash', 'Gemini 3.6 Flash', 2);
    const idLite = addGoogleModel('gemini-3.5-flash-lite', 'Gemini 3.5 Flash Lite', 3);

    // First pick honors priority and preserves explicit modelId.
    const first = routeRequest();
    expect(first.modelId).toBe('gemini-3.5-flash');
    expect(first.modelDbId).toBe(id35);

    // Once gemini-3.5-flash is ruled out, automatic fallback skips gemini-3.6-flash
    // (same effective Google target) and lands on the distinct model.
    const second = routeRequest(1000, undefined, undefined, false, false, new Set([id35]));
    expect(second.modelId).toBe('gemini-3.5-flash-lite');
    expect(second.modelDbId).toBe(idLite);

    // Explicit pinning of gemini-3.6-flash still works even if gemini-3.5-flash was skipped.
    const pinned = routeRequest(1000, undefined, id36, false, false, new Set([id35]));
    expect(pinned.modelId).toBe('gemini-3.6-flash');
    expect(pinned.modelDbId).toBe(id36);
  });

  it('also deduplicates in reverse order (target ruled out skips source alias)', () => {
    addGoogleModel('gemini-3.8-flash', 'Gemini 3.8 Flash', 1);
    addGoogleModel('gemini-3.7-flash', 'Gemini 3.7 Flash', 2);
    const idLite = addGoogleModel('gemini-3.5-flash-lite', 'Gemini 3.5 Flash Lite', 3);

    const first = routeRequest();
    expect(first.modelId).toBe('gemini-3.8-flash');

    const second = routeRequest(1000, undefined, undefined, false, false, new Set([first.modelDbId]));
    expect(second.modelId).toBe('gemini-3.5-flash-lite');
    expect(second.modelDbId).toBe(idLite);
  });
});
