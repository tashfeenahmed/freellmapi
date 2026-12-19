// #2234: SerpApi and Serper.dev search dispatch. Both are no-probe platforms —
// no health path spends a search on them; a real search is what confirms the key.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { runSearch, SEARCH_ENGINE_PLATFORMS } from '../../services/search.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';
import { checkAllKeys, checkKeyHealth, probeKeyValidity } from '../../services/health.js';

const json = (body: unknown, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
function seed(platform: string, id: string, modality: string) {
  const { encrypted, iv, authTag } = encrypt('unit-test-key');
  getDb().prepare(`INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES (?, 'test', ?, ?, ?, 'healthy', 1)`)
    .run(platform, encrypted, iv, authTag);
  getDb().prepare(`INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label) VALUES (?, ?, ?, ?, 0, 1, 'test')`)
    .run(platform, id, id, modality);
}
beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  clearAllCooldowns(Number.MAX_SAFE_INTEGER);
});
afterEach(() => vi.restoreAllMocks());

// Neither documents a no-cost usage endpoint, so no health path may send a
// request; a real search is what marks the key working (like SerpSearch).
describe.each([
  { platform: 'serpapi', engine: 'serpapi-search' },
  { platform: 'serper', engine: 'serper-search' },
])('never spends a search to check a $platform key', ({ platform, engine }) => {
  it('skips all health paths and a real search marks the key healthy', async () => {
    seed(platform, engine, 'search');
    const db = getDb();
    db.prepare('UPDATE api_keys SET status = ? WHERE platform = ?').run('unknown', platform);
    const { id } = db.prepare('SELECT id FROM api_keys WHERE platform = ?').get(platform) as { id: number };
    const fetch = vi.spyOn(global, 'fetch');
    vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await checkKeyHealth(id)).toBe('unknown');
    await checkAllKeys({ force: true, manual: true });
    expect(await probeKeyValidity(id)).toBe('error');
    expect(fetch).not.toHaveBeenCalled();

    // Both adapters parse different field names; feed both so whichever engine
    // runs finds a hit.
    fetch.mockResolvedValue(json({
      organic_results: [{ title: 'Cats', link: 'https://example.com/cats', snippet: 'Cats.' }],
      organic: [{ title: 'Cats', link: 'https://example.com/cats', snippet: 'Cats.' }],
    }));
    await runSearch('cats', { engine, maxResults: 1 });
    expect(db.prepare('SELECT status FROM api_keys WHERE id = ?').get(id)).toEqual({ status: 'healthy' });
  });
});

describe('SerpApi dispatch', () => {
  beforeEach(() => seed('serpapi', 'serpapi-search', 'search'));

  it('sends the key as a query param and normalizes organic_results', async () => {
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(json({ organic_results: [
      { title: 'A &amp; B', link: 'https://example.com/a', snippet: 'snippet' },
      { title: 'Unsafe', link: 'javascript:alert(1)' },
      { title: 'C', link: 'https://example.com/c' },
    ] }));
    const result = await runSearch('cats & dogs #1', { engine: 'serpapi-search', maxResults: 1 });
    expect(SEARCH_ENGINE_PLATFORMS.has('serpapi')).toBe(true);
    expect(result.results).toEqual([{ title: 'A & B', url: 'https://example.com/a', content: 'snippet', score: 1 }]);
    const [url, init] = fetch.mock.calls[0];
    const parsed = new URL(String(url));
    expect(parsed.origin + parsed.pathname).toBe('https://serpapi.com/search');
    expect(parsed.searchParams.get('api_key')).toBe('unit-test-key');
    expect(parsed.searchParams.get('engine')).toBe('google');
    expect(parsed.searchParams.get('q')).toBe('cats & dogs #1');
    expect(init?.method).toBe('GET');
    expect(init?.body).toBeUndefined();
  });

  it('passes an empty SERP to the existing no-hits fallback policy', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(json({ organic_results: [] }));
    await expect(runSearch('no results', { engine: 'serpapi-search' })).rejects.toThrow('upstream returned no valid search hits');
  });
});

describe('Serper dispatch', () => {
  beforeEach(() => seed('serper', 'serper-search', 'search'));

  it('posts the query with X-API-Key and normalizes organic hits', async () => {
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(json({ organic: [
      { title: 'A &amp; B', link: 'https://example.com/a', snippet: 'snippet' },
      { title: 'Unsafe', link: 'javascript:alert(1)' },
      { title: 'C', link: 'https://example.com/c' },
    ] }));
    const result = await runSearch('cats & dogs #1', { engine: 'serper-search', maxResults: 1 });
    expect(SEARCH_ENGINE_PLATFORMS.has('serper')).toBe(true);
    expect(result.results).toEqual([{ title: 'A & B', url: 'https://example.com/a', content: 'snippet', score: 1 }]);
    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toBe('https://google.serper.dev/search');
    expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get('x-api-key')).toBe('unit-test-key');
    expect(JSON.parse(String(init?.body))).toEqual({ q: 'cats & dogs #1', num: 1 });
  });

  it('passes an empty SERP to the existing no-hits fallback policy', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(json({ organic: [] }));
    await expect(runSearch('no results', { engine: 'serper-search' })).rejects.toThrow('upstream returned no valid search hits');
  });
});
