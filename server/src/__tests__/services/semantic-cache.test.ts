import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import {
  embedText, cosineSimilarity, semanticEligibility, storeSemanticEntry, findSemanticMatch,
  removeSemanticEntry, clearSemanticCache, getSemanticCacheStats, __resetSemanticForTests,
  resumeSemanticCache, __clearSemanticMemoryForTests, recordSimilarity,
  SEMANTIC_DIMENSIONS,
} from '../../services/semantic-cache.js';
import { initDb } from '../../db/index.js';
import type { ChatMessage } from '@freellmapi/shared/types.js';

const ORIGINAL_FLAG = process.env.RESPONSE_CACHE_SEMANTIC;

function user(text: string): ChatMessage { return { role: 'user', content: text } as ChatMessage; }

describe('semantic cache', () => {
  beforeEach(() => {
    process.env.RESPONSE_CACHE_SEMANTIC = 'true';
    __resetSemanticForTests();
  });
  afterEach(() => {
    if (ORIGINAL_FLAG === undefined) delete process.env.RESPONSE_CACHE_SEMANTIC;
    else process.env.RESPONSE_CACHE_SEMANTIC = ORIGINAL_FLAG;
  });

  it('embeds deterministically into a sparse, bounded vector', () => {
    const a = embedText('Explain how TCP handshakes work');
    const b = embedText('Explain how TCP handshakes work');
    expect([...a.entries()]).toEqual([...b.entries()]);
    expect(a.size).toBeGreaterThan(5);
    for (const bucket of a.keys()) {
      expect(bucket).toBeGreaterThanOrEqual(0);
      expect(bucket).toBeLessThan(SEMANTIC_DIMENSIONS);
    }
    expect(embedText('   ').size).toBe(0);
  });

  it('scores an identical prompt 1 and unrelated prompts well below it', () => {
    const base = embedText('Summarize the French Revolution in three bullet points');
    expect(cosineSimilarity(base, embedText('Summarize the French Revolution in three bullet points'))).toBeCloseTo(1, 10);
    const unrelated = cosineSimilarity(base, embedText('Write a Rust function that parses CSV'));
    expect(unrelated).toBeLessThan(0.6);
  });

  it('is off by default and refuses multi-turn, image and hot requests', () => {
    delete process.env.RESPONSE_CACHE_SEMANTIC;
    expect(semanticEligibility({ messages: [user('hi')] })).toEqual({ ok: false, reason: 'disabled' });
    process.env.RESPONSE_CACHE_SEMANTIC = 'true';
    expect(semanticEligibility({ messages: [user('a'), { role: 'assistant', content: 'b' } as ChatMessage, user('c')] }))
      .toEqual({ ok: false, reason: 'multi_turn' });
    expect(semanticEligibility({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] } as ChatMessage] }))
      .toEqual({ ok: false, reason: 'image' });
    expect(semanticEligibility({ messages: [user('hi')], temperature: 1 })).toEqual({ ok: false, reason: 'hot' });
    expect(semanticEligibility({ messages: [user('hi')], temperature: 0 }).ok).toBe(true);
  });

  it('matches a reworded duplicate and misses an unrelated prompt', () => {
    const prompt = 'What is the difference between a process and a thread?';
    storeSemanticEntry('exact-key', prompt);
    const now = Date.now();
    const hit = findSemanticMatch('What is the difference between a process and a thread?', { ttlMs: 60_000, now });
    expect(hit).toEqual({ cacheKey: 'exact-key', similarity: expect.closeTo(1, 5) });
    expect(findSemanticMatch('Design a database schema for a bookstore', { ttlMs: 60_000, now })).toBeNull();
  });

  it('drops expired entries and honours removal + clear', () => {
    storeSemanticEntry('k1', 'How do I reverse a linked list in Python?', 0);
    expect(findSemanticMatch('How do I reverse a linked list in Python?', { ttlMs: 1_000, now: 5_000 })).toBeNull();
    storeSemanticEntry('k2', 'How do I reverse a linked list in Python?');
    expect(findSemanticMatch('How do I reverse a linked list in Python?', { ttlMs: 60_000 })).not.toBeNull();
    removeSemanticEntry('k2');
    expect(findSemanticMatch('How do I reverse a linked list in Python?', { ttlMs: 60_000 })).toBeNull();
    // 'k1' is still indexed (its TTL is checked at lookup, not at store), so
    // clear() reports it alongside 'k3'.
    storeSemanticEntry('k3', 'hello world');
    expect(clearSemanticCache()).toBe(2);
    expect(getSemanticCacheStats().entries).toBe(0);
  });

  it('skips candidates the caller marks stale (their exact entry is gone)', () => {
    storeSemanticEntry('gone', 'Explain the CAP theorem simply');
    expect(findSemanticMatch('Explain the CAP theorem simply', { ttlMs: 60_000, isExpired: () => true })).toBeNull();
    expect(findSemanticMatch('Explain the CAP theorem simply', { ttlMs: 60_000, isExpired: () => false })).not.toBeNull();
  });

  it('reports hit rate over semantic lookups only', () => {
    storeSemanticEntry('k', 'List the planets in order of distance');
    findSemanticMatch('List the planets in order of distance', { ttlMs: 60_000 });
    findSemanticMatch('Write a haiku about winter', { ttlMs: 60_000 });
    const stats = getSemanticCacheStats();
    expect(stats.lookups).toBe(2);
    expect(stats.hits).toBe(1);
    expect(stats.hitRate).toBeCloseTo(0.5, 10);
    expect(stats.enabled).toBe(true);
  });
});

// The ring used to be memory-only, so every restart started cold. These tests
// cover the two things that changed: prompts are mirrored into SQLite and
// re-embedded at boot, and the similarity scores are reported so an operator
// can move SEMANTIC_THRESHOLD with evidence instead of guessing.
describe('semantic cache persistence and calibration', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    try {
      initDb(':memory:');
    } catch {
      // Already initialised by another suite in this worker: reuse it.
    }
  });

  beforeEach(() => {
    process.env.RESPONSE_CACHE_SEMANTIC = 'true';
    __resetSemanticForTests();
  });

  it('resumes stored prompts after a restart, vectors rebuilt from the text', () => {
    storeSemanticEntry('cache:k1', 'What is the capital of Poland?', 1_000);
    // A restart: memory is gone, the rows are not.
    __clearSemanticMemoryForTests();
    expect(resumeSemanticCache()).toBe(1);
    const hit = findSemanticMatch('What is the capital of Poland?', { ttlMs: 60_000, now: 2_000 });
    expect(hit?.cacheKey).toBe('cache:k1');
    expect(hit?.similarity).toBeCloseTo(1, 6);
  });

  it('does not resurrect an entry that was explicitly removed', () => {
    storeSemanticEntry('cache:k2', 'How do I rotate an API key?', 1_000);
    removeSemanticEntry('cache:k2');
    __clearSemanticMemoryForTests();
    expect(resumeSemanticCache()).toBe(0);
  });

  it('flushes the persisted rows together with the in-memory ring', () => {
    storeSemanticEntry('cache:k3', 'Koliko je 2+2?', 1_000);
    expect(clearSemanticCache()).toBe(1);
    __clearSemanticMemoryForTests();
    expect(resumeSemanticCache()).toBe(0);
  });

  it('reports the similarity distribution so the threshold can be calibrated', () => {
    storeSemanticEntry('cache:k4', 'Summarise the attached contract', 1_000);
    findSemanticMatch('Summarise the attached contract', { ttlMs: 60_000, now: 2_000 });
    findSemanticMatch('Write a haiku about the sea', { ttlMs: 60_000, now: 3_000 });
    const { similarity } = getSemanticCacheStats();
    expect(similarity.samples).toBe(2);
    // The exact match lands in the top bucket, and only it is a hit.
    expect(similarity.buckets).toHaveLength(20);
    expect(similarity.buckets[19].count).toBe(1);
    // The unrelated prompt is a near-miss far below the threshold.
    expect(similarity.closestMiss).toBeGreaterThan(0);
    expect(similarity.closestMiss).toBeLessThan(similarity.threshold);
  });

  it('buckets a recorded score by 5% and keeps the highest miss', () => {
    recordSimilarity(0.934, false);
    recordSimilarity(0.5, false);
    recordSimilarity(0.94, true);
    const { similarity } = getSemanticCacheStats();
    // 0.934 and 0.94 both fall in [0.90, 0.95): the bucket is the floor.
    expect(similarity.buckets[18].count).toBe(2);
    expect(similarity.buckets[10].count).toBe(1); // 0.50–0.55
    expect(similarity.buckets[19].count).toBe(0);
    expect(similarity.closestMiss).toBeCloseTo(0.934, 6);
    expect(similarity.samples).toBe(3);
  });
});
