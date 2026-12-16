import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app.js';
import { getDb, getUnifiedApiKey, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { hashClientProfileKey } from '../../lib/system-prompt.js';
import { getProvider } from '../../providers/index.js';
import { runSpeech } from '../../services/media.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';

const model = 'replicavox-signature-v1';
const key = 'sk_' + 'fake'.repeat(7);
const speech = { input: 'Hello' };
const usage = () => Response.json({ plan_slug: 'free', char_remaining: 500 });
function mp3() {
  const bytes = new Uint8Array(384);
  for (const offset of [0, 192]) bytes.set([255, 0xf3, 0x84, 0xc0], offset);
  return new Response(bytes, { headers: { 'Content-Type': 'audio/mpeg' } });
}
beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  clearAllCooldowns(Number.MAX_SAFE_INTEGER);
  const k = encrypt(key);
  getDb().prepare("INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES ('replicavox','test',?,?,?,'unknown',1)")
    .run(k.encrypted, k.iv, k.authTag);
  getDb().prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled) VALUES ('replicavox',?,'Signature','audio',1,1)").run(model);
});
afterEach(() => { vi.restoreAllMocks(); getDb().close(); });

describe('Replicavox personal speech', () => {
  it('requires explicit selection by the local owner and never participates in auto', async () => {
    const upstream = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected'));
    expect(getProvider('replicavox')?.supportsChat).toBe(false);
    await expect(runSpeech(model, speech)).rejects.toMatchObject({ status: 403 });
    for (const id of ['auto', undefined]) await expect(runSpeech(id, speech, true)).rejects.toMatchObject({ status: 503 });
    await expect(runSpeech(model, { ...speech, voice: 'clone' }, true)).rejects.toThrow();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('rejects forwarded and profile requests, permits direct unified requests', async () => {
    const profile = 'sk-cp-' + 'a'.repeat(48);
    const k = encrypt(profile);
    getDb().prepare("INSERT INTO client_profiles (name, token_hash, encrypted_key, iv, auth_tag, enabled) VALUES ('p', ?, ?, ?, ?, 1)")
      .run(hashClientProfileKey(profile), k.encrypted, k.iv, k.authTag);
    const server = createApp().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const send = globalThis.fetch;
    const upstream = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(usage()).mockResolvedValueOnce(mp3());
    try {
      const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/v1/audio/speech';
      const post = (token: string, extra = {}) => send(url, {
        method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...extra },
        body: JSON.stringify({ model, ...speech, localOwner: true }),
      });
      const owner = getUnifiedApiKey();
      expect((await post(profile)).status).toBe(403);
      for (const h of ['X-Forwarded-For', 'Forwarded', 'X-Real-IP', 'Via']) {
        expect((await post(owner, { [h]: '127.0.0.1' })).status).toBe(403);
      }
      expect(upstream).not.toHaveBeenCalled();
      const res = await post(owner);
      expect(res.status).toBe(200);
      expect((await res.arrayBuffer()).byteLength).toBe(384);
      expect(upstream.mock.calls.map(c => c[0])).toEqual(['https://api.replicavox.com/v1/usage', 'https://api.replicavox.com/v1/audio/speech']);
      for (const [, init] of upstream.mock.calls) {
        expect(init?.redirect).toBe('error');
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + key);
      }
      expect(JSON.parse(String(upstream.mock.calls[1][1]?.body))).toEqual({ model, ...speech, response_format: 'mp3', voice: 'Archer' });
    } finally { server.close(); }
  });

  it.each([{ plan_slug: 'paid', char_remaining: 100 }, { plan_slug: 'free', char_remaining: 2 }, {}])('fails closed on usage %j', async plan => {
    const upstream = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(plan));
    await expect(runSpeech(model, speech, true)).rejects.toThrow();
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed audio and does not echo secrets', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(usage()).mockResolvedValueOnce(new Response(key, { headers: { 'Content-Type': 'audio/wav' } }));
    await expect(runSpeech(model, { ...speech, format: 'wav' }, true)).rejects.toThrow(/Invalid Replicavox audio/);
    expect(JSON.stringify(getDb().prepare('SELECT error FROM requests').all())).not.toContain(key);
  });
});
