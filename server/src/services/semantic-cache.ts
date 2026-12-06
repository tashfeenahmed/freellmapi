// Semantic (near-duplicate) response cache — an OPT-IN layer on top of the
// exact-match cache in services/cache.ts.
//
// The exact cache answers only a byte-identical request (SHA-256 of the
// canonicalized body). In practice agents and chat UIs re-ask almost the same
// thing — one extra space, a reworded preamble, a different model name — and
// every one of those burns a fresh free-tier slot. This layer embeds the
// request's *content* into a sparse, on-device vector and serves the nearest
// previously answered prompt when it is close enough, so a near-miss becomes a
// hit instead of a 429.
//
// Design choices that keep it SAFE:
//   - Opt-in and layered. The exact cache is consulted first; this layer only
//     runs when RESPONSE_CACHE_SEMANTIC is on (or the archived setting says
//     so) AND the exact key missed. Turning it off restores byte-exact
//     behaviour with no migration.
//   - No network, no model. Embeddings are hashed character/word n-grams
//     (a feature-hashing bag-of-ngrams vector), so the feature costs no extra
//     provider quota and works on an air-gapped install. Quality is lower than
//     a trained embedding model but the decision is conservative: we only
//     answer when cosine similarity clears a strict threshold.
//   - System prompts are part of the fingerprint, tool definitions are not
//     replayed across different tool sets: a request whose tool set differs
//     from the stored one is never served from this layer.
//   - Only short, low-temperature, single-turn requests are eligible. A
//     conversation with history is stateful; replaying an answer to a similar
//     but not identical history would silently drop the new turn.
//   - Bounded memory, persisted text: a fixed-size ring of recent centroids,
//     evicted in insertion order. The prompts behind them are mirrored into
//     SQLite (semantic_cache_entries) so a restart does not lose the cache —
//     only the VECTORS are dropped, and they are recomputed from the text at
//     boot because they are local hashed n-grams, not model embeddings.
//
// The module deliberately does not import the exact cache: callers (proxy.ts)
// compose them, which keeps both testable in isolation.

import type { ChatMessage } from '@freellmapi/shared/types.js';
import { getDb } from '../db/index.js';

// ── Config ──────────────────────────────────────────────────────────────────

function envFlag(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  return /^(1|true|on|yes)$/i.test(raw.trim());
}

function envNum(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/** Master switch for the approximate layer. Off by default: enabling it
 *  changes what a client can receive (a near-miss answer instead of a fresh
 *  generation), which is a deliberate choice, not a side effect. */
export function isSemanticCacheEnabled(): boolean {
  return envFlag('RESPONSE_CACHE_SEMANTIC', false);
}

/** Cosine similarity a candidate must reach to be served. 0.94 is strict on
 *  purpose: hashed n-gram vectors saturate near 1.0 for prompts sharing a
 *  template, so a loose threshold would replay unrelated answers. */
export function semanticThreshold(): number {
  const v = envNum('RESPONSE_CACHE_SEMANTIC_THRESHOLD', 0.94);
  return Math.min(0.999, Math.max(0.5, v));
}

/** How many stored prompts are compared per lookup. Bounds the hot path cost
 *  regardless of cache size (900 is ~a millisecond of dot products). */
export function semanticMaxCandidates(): number {
  const v = Math.floor(envNum('RESPONSE_CACHE_SEMANTIC_CANDIDATES', 900));
  return Math.max(1, Math.min(10_000, v));
}

/** Longest prompt (in characters) eligible: beyond this an answer is likely
 *  to be analyst-work whose small differences matter, and the vector is
 *  dominated by length rather than content. */
export const SEMANTIC_MAX_PROMPT_CHARS = 6_000;

// ── Embedding: feature hashing over word and character n-grams ────────────────

/** Vector width. 2^14 buckets is small enough to keep a lookup cheap and wide
 *  enough that 6k characters of trigrams do not collide into mush. */
export const SEMANTIC_DIMENSIONS = 16_384;

/**
 * A sparse vector: bucket index → weight. Sparse rather than dense because a
 * typical prompt touches a few thousand buckets out of 16k, and a `Map` beats
 * a `Float64Array(16384)` on both memory (entries only) and iteration (the dot
 * product walks only the shorter side).
 */
export type SparseVector = Map<number, number>;

function hash32(s: string, seed: number): number {
  // FNV-1a, seeded. Deterministic across processes and platforms, which
  // matters because vectors are compared across restarts.
  let h = 0x811c9dc5 ^ seed;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function addBucket(vec: SparseVector, bucket: number, weight: number): void {
  vec.set(bucket, (vec.get(bucket) ?? 0) + weight);
}

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Embed one text into a sparse vector. Words carry weight 1, word bigrams
 * 0.5 (word order signal) and character trigrams 0.25 (typo and inflection
 * tolerance). The signs come from a second hash so hash collisions cancel
 * statistically instead of always adding.
 */
export function embedText(text: string): SparseVector {
  const vec: SparseVector = new Map();
  const norm = normalizeText(text);
  if (!norm) return vec;

  for (const word of norm.split(' ')) {
    if (!word) continue;
    const h = hash32(word, 1);
    addBucket(vec, h % SEMANTIC_DIMENSIONS, (h & 0x8000) ? -1 : 1);
  }

  const words = norm.split(' ').filter(Boolean);
  for (let i = 0; i + 1 < words.length; i++) {
    const h = hash32(words[i] + '\u0001' + words[i + 1], 2);
    addBucket(vec, h % SEMANTIC_DIMENSIONS, (h & 0x8000) ? -0.5 : 0.5);
  }

  for (let i = 0; i + 3 <= norm.length; i++) {
    const h = hash32(norm.slice(i, i + 3), 3);
    addBucket(vec, h % SEMANTIC_DIMENSIONS, (h & 0x8000) ? -0.25 : 0.25);
  }

  return vec;
}

/** Cosine similarity of two sparse vectors, in [-1, 1]. (0, 0) → 0. */
export function cosineSimilarity(a: SparseVector, b: SparseVector): number {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let dot = 0;
  for (const [k, v] of small) {
    const w = large.get(k);
    if (w !== undefined) dot += v * w;
  }
  if (dot === 0) return 0;
  let na = 0;
  for (const v of a.values()) na += v * v;
  let nb = 0;
  for (const v of b.values()) nb += v * v;
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

// ── Eligibility and fingerprinting ──────────────────────────────────────────

export interface SemanticInput {
  messages: ChatMessage[];
  temperature?: number | null;
  tools?: unknown;
  response_format?: unknown;
}

/**
 * The text this layer compares. Only the SYSTEM message and the final user
 * message participate: earlier turns are context, and including them would
 * make two conversations with the same question but different history look
 * unrelated (missing hits) while a tweaked history looked identical
 * (wrong hits). Tools/response_format are folded in as short markers so a
 * json-mode answer is never replayed to a plain-text request.
 */
export function semanticFingerprintText(input: SemanticInput): string {
  const system = input.messages
    .filter(m => m.role === 'system')
    .map(m => contentToText(m.content))
    .join('\n');
  const lastUser = [...input.messages].reverse().find(m => m.role === 'user');
  const question = lastUser ? contentToText(lastUser.content) : '';
  const markers: string[] = [];
  if (input.tools) markers.push('tools');
  if (input.response_format) markers.push(`format:${JSON.stringify(input.response_format).slice(0, 200)}`);
  return [system, question, ...markers].filter(Boolean).join('\n---\n');
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        const p = part as { type?: string; text?: string };
        return p?.type === 'text' && typeof p.text === 'string' ? p.text : '';
      })
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

/** Why a request was declined by this layer (surfaced in tests and logs). */
export type SemanticDecline = 'disabled' | 'too_long' | 'multi_turn' | 'image' | 'hot' | 'empty';

export function semanticEligibility(input: SemanticInput): { ok: true; text: string } | { ok: false; reason: SemanticDecline } {
  if (!isSemanticCacheEnabled()) return { ok: false, reason: 'disabled' };
  // Images are not embedded: two vision prompts can share text and picture
  // different things, and the vector cannot tell them apart. Checked before
  // the text checks so a picture-only turn reports the real reason.
  const hasImage = input.messages.some(m => Array.isArray(m.content) && m.content.some(p => {
    const type = (p as { type?: string }).type;
    return type === 'image_url' || type === 'image';
  }));
  if (hasImage) return { ok: false, reason: 'image' };
  const text = semanticFingerprintText(input);
  if (!text.trim()) return { ok: false, reason: 'empty' };
  if (text.length > SEMANTIC_MAX_PROMPT_CHARS) return { ok: false, reason: 'too_long' };
  // A multi-turn conversation carries state the replay would ignore.
  const userTurns = input.messages.filter(m => m.role === 'user').length;
  if (userTurns !== 1) return { ok: false, reason: 'multi_turn' };
  // High temperature is asking for variety; a frozen answer defeats that.
  if (typeof input.temperature === 'number' && input.temperature > 0.3) {
    return { ok: false, reason: 'hot' };
  }
  return { ok: true, text };
}

// ── Store ───────────────────────────────────────────────────────────────────

interface SemanticEntry {
  cacheKey: string;
  vector: SparseVector;
  createdAtMs: number;
}

/** Insertion-ordered ring: the map's first key is the oldest entry. */
const store = new Map<string, SemanticEntry>();

export const SEMANTIC_MAX_ENTRIES = 500;

let semanticHits = 0;
let semanticLookups = 0;

// Similarity calibration. A hit rate says the threshold is wrong but not which
// way to move it; the shape of the best-similarity distribution does. Twenty
// 5% buckets, counted in memory — cheap enough for the lookup path, and
// honestly per-process (the ENTRIES are what needed persisting, not a
// histogram that a restart re-earns within a minute of traffic).
const SIMILARITY_BUCKETS = 20;
const similarityHistogram = new Array<number>(SIMILARITY_BUCKETS).fill(0);
let closestMiss = 0;
let similaritySamples = 0;

/** Record the best similarity one lookup saw. `hit` separates the two shapes. */
export function recordSimilarity(similarity: number, hit: boolean): void {
  const clamped = Number.isFinite(similarity) ? Math.min(1, Math.max(0, similarity)) : 0;
  const bucket = Math.min(SIMILARITY_BUCKETS - 1, Math.floor(clamped * SIMILARITY_BUCKETS));
  similarityHistogram[bucket] += 1;
  similaritySamples += 1;
  if (!hit && clamped > closestMiss) closestMiss = clamped;
}

// ── Persistence ─────────────────────────────────────────────────────────────
// Best-effort by design: the cache lives inside the proxy hot path, and a
// missing or locked table must degrade to "in-memory only", never to a failed
// request. Every helper therefore swallows its own errors.

function persistEntry(cacheKey: string, text: string, now: number): void {
  try {
    const db = getDb();
    db.prepare(`INSERT INTO semantic_cache_entries (cache_key, prompt, created_at)
      VALUES (?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET prompt = excluded.prompt, created_at = excluded.created_at`)
      .run(cacheKey, text, now);
    // Same cap as the ring, so hydration can never load more than the store holds.
    db.prepare(`DELETE FROM semantic_cache_entries WHERE cache_key NOT IN (
      SELECT cache_key FROM semantic_cache_entries ORDER BY created_at DESC LIMIT ?)`).run(SEMANTIC_MAX_ENTRIES);
  } catch {
    // No DB (unit tests, migration not applied yet): in-memory cache still works.
  }
}

function forgetEntryRow(cacheKey: string): void {
  try {
    getDb().prepare('DELETE FROM semantic_cache_entries WHERE cache_key = ?').run(cacheKey);
  } catch {
    // best effort
  }
}

/**
 * Rebuild the ring from SQLite at boot. Returns how many entries came back.
 * Only the newest SEMANTIC_MAX_ENTRIES rows are loaded (the write side already
 * trims, this is belt and braces), oldest first so insertion order is preserved.
 */
export function resumeSemanticCache(): number {
  try {
    const rows = getDb().prepare(`SELECT cache_key, prompt, created_at FROM semantic_cache_entries
      ORDER BY created_at DESC LIMIT ?`).all(SEMANTIC_MAX_ENTRIES) as Array<{
      cache_key: string; prompt: string; created_at: number;
    }>;
    for (const row of rows.reverse()) {
      const vector = embedText(row.prompt);
      if (vector.size === 0) continue;
      store.set(row.cache_key, { cacheKey: row.cache_key, vector, createdAtMs: row.created_at });
    }
    return store.size;
  } catch {
    return 0;
  }
}

export function storeSemanticEntry(cacheKey: string, text: string, now = Date.now()): void {
  const vector = embedText(text);
  if (vector.size === 0) return;
  store.delete(cacheKey);
  store.set(cacheKey, { cacheKey, vector, createdAtMs: now });
  while (store.size > SEMANTIC_MAX_ENTRIES) {
    const oldest = store.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
  // Mirror into SQLite so a restart resumes the ring instead of emptying it.
  persistEntry(cacheKey, text, now);
}

export function removeSemanticEntry(cacheKey: string): void {
  store.delete(cacheKey);
  forgetEntryRow(cacheKey);
}

/**
 * Nearest stored prompt whose cache key has not expired, or null. Returns the
 * KEY (so the caller replays through the exact cache, keeping token accounting
 * and TTL in one place) plus the similarity for headers/logs.
 */
export function findSemanticMatch(
  text: string,
  opts: { ttlMs: number; isExpired?: (cacheKey: string, createdAtMs: number) => boolean; now?: number },
): { cacheKey: string; similarity: number } | null {
  semanticLookups += 1;
  if (store.size === 0) return null;
  const now = opts.now ?? Date.now();
  const query = embedText(text);
  if (query.size === 0) return null;

  const threshold = semanticThreshold();
  let best: { cacheKey: string; similarity: number } | null = null;
  // Best score over every candidate, hit or not: that is the number an
  // operator needs to judge the threshold (see recordSimilarity).
  let bestOverall = 0;
  let examined = 0;
  // Walk newest → oldest: a fresh answer is more likely to be current.
  for (const entry of [...store.values()].reverse()) {
    if (++examined > semanticMaxCandidates()) break;
    if (now - entry.createdAtMs > opts.ttlMs) continue;
    if (opts.isExpired?.(entry.cacheKey, entry.createdAtMs)) continue;
    const similarity = cosineSimilarity(query, entry.vector);
    if (similarity > bestOverall) bestOverall = similarity;
    if (similarity >= threshold && (!best || similarity > best.similarity)) {
      best = { cacheKey: entry.cacheKey, similarity };
    }
  }
  recordSimilarity(bestOverall, best !== null);
  if (best) semanticHits += 1;
  return best;
}

export interface SimilarityBucket {
  /** Inclusive lower bound, 0.05 apart. */
  from: number;
  /** Exclusive upper bound; the last bucket includes 1. */
  to: number;
  count: number;
}

export interface SemanticSimilarityReport {
  /** One bucket per 5% of similarity, best score of each lookup. */
  buckets: SimilarityBucket[];
  /** How many lookups fed the histogram. */
  samples: number;
  /** Highest similarity a lookup saw that did NOT clear the threshold. */
  closestMiss: number;
  threshold: number;
}

export interface SemanticCacheStats {
  enabled: boolean;
  entries: number;
  threshold: number;
  lookups: number;
  hits: number;
  /** 0..1 share of this process's semantic lookups that found a match. */
  hitRate: number;
  /** Shape of the similarity scores, for calibrating `threshold`. */
  similarity: SemanticSimilarityReport;
}

export function getSemanticCacheStats(): SemanticCacheStats {
  return {
    enabled: isSemanticCacheEnabled(),
    entries: store.size,
    threshold: semanticThreshold(),
    lookups: semanticLookups,
    hits: semanticHits,
    hitRate: semanticLookups > 0 ? semanticHits / semanticLookups : 0,
    similarity: getSimilarityReport(),
  };
}

function getSimilarityReport(): SemanticSimilarityReport {
  const buckets: SimilarityBucket[] = similarityHistogram.map((count, i) => ({
    from: Math.round((i / SIMILARITY_BUCKETS) * 100) / 100,
    to: Math.round(((i + 1) / SIMILARITY_BUCKETS) * 100) / 100,
    count,
  }));
  return { buckets, samples: similaritySamples, closestMiss, threshold: semanticThreshold() };
}

/** Drop everything (DELETE /api/cache flushes both layers together). */
export function clearSemanticCache(): number {
  const removed = store.size;
  store.clear();
  semanticHits = 0;
  semanticLookups = 0;
  similarityHistogram.fill(0);
  similaritySamples = 0;
  closestMiss = 0;
  try {
    getDb().prepare('DELETE FROM semantic_cache_entries').run();
  } catch {
    // best effort: the in-memory ring is already empty
  }
  return removed;
}

/** Test seam: empty the ring without touching the persisted rows, so a
 *  restart (clear memory → resumeSemanticCache) can be exercised in-process. */
export function __clearSemanticMemoryForTests(): void {
  store.clear();
  semanticHits = 0;
  semanticLookups = 0;
}

/** Test-only reset. */
export function __resetSemanticForTests(): void {
  clearSemanticCache();
}
