/**
 * Intelligence scores sourced from the Artificial Analysis Intelligence Index
 * (0–100 scale, composite of knowledge work, coding, science, and reasoning).
 *
 * Precedence for each model:
 *   1. 'api'       — live score fetched from Artificial Analysis API (requires
 *                    optional `ARTIFICIAL_ANALYSIS_API_KEY` env var).
 *   2. 'seed'      — verified hardcoded fallback table (used when offline or
 *                    before an API key is configured).
 *   3. 'estimated' — conservative tier-based estimate from `size_label` so every
 *                    model has a rating, always tagged 'estimated' so the UI
 *                    renders it in a distinct amber color with a `~` prefix.
 */
export const INTELLIGENCE_INDEX_SOURCE = 'Artificial Analysis Intelligence Index (0–100)';

export type IntelligenceSource = 'api' | 'seed' | 'estimated';

export interface IntelligenceRating {
  /** 0–100 scale score. */
  score: number;
  /** Provenance so the UI clearly distinguishes real AA scores from estimates. */
  source: IntelligenceSource;
}

const AA_API_BASE = 'https://artificialanalysis.ai/api/v2';
const AA_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

let liveScores = new Map<string, number>();
let lastSyncAt = 0;

/** Verified fallback scores from Artificial Analysis (used when no API key is set). */
export const INTELLIGENCE_INDEX_SCORES: Readonly<Record<string, number>> = {
  // Google Gemini
  'gemini-3-flash-preview': 71,
  'gemini-3.8-flash': 56,
  'gemini-3.5-flash': 55.3,
  'gemini-3.7-flash': 55,
  'gemini-4-hydrogen': 51,
  'gemini-3.1-flash-lite': 34,

  // Google Gemma 4
  'gemma-4-31b-it': 39,
  'google-gemma-4-31b-it': 39,
  'gemma-4-26b-a4b': 31,
  'gemma-4-26b-a4b-it': 31,
  'google-gemma-4-26b-a4b-it': 31,

  // Moonshot Kimi
  'kimi-k3': 57,
  'kimi-k3-nvidia-direct': 57,
  'kimi-k2.6': 54,

  // Alibaba Qwen
  'qwen3.7-max': 56.6,
  'qwen3.5-397b-a17b': 45,
  'qwen4-max': 39,
  'qwen3.5-9b': 32,
  'qwen3-5-9b': 32,
  'qwen-3.5-9b': 32,

  // MiniMax
  'minimax-m2.7': 50,
  'minimax-m3': 44.4,
  'minimax-m2.5': 42,
  'minimax-m3.1-flash': 28.9,
  'minimax-m3-1-flash': 28.9,

  // NVIDIA Nemotron
  'nemotron-3-ultra-550b': 48,
  'nemotron-3-ultra-550b-a55b': 48,
  'nemotron-3-super-120b': 36,
  'nemotron-3-super-120b-a12b': 36,
  'nvidia-nemotron-3-super-120b-a12b': 36,
  'nemotron-3.5-super-vl': 26,
  'nemotron-3-5-super-vl': 26,
  'nvidia-nemotron-3-5-super-vl-120b-a12b': 26,
  'nemotron-3.5-lightning': 24,
  'nemotron-3-5-lightning': 24,
  'nemotron-3.5-lightning-30b-a3b': 24,
  'nemotron-3-nano-30b': 15,
  'nemotron3-nano-30b': 15,

  // Z.ai / Zhipu GLM
  'glm-5.3': 45,
  'glm-5.2': 45,

  // DeepSeek
  'deepseek-v4-pro': 39,
  'deepseek-v4-flash': 36,
  'deepseek-v4.1-flash': 36,
  'deepseek-v4-1-flash': 36,

  // Mistral
  'mistral-small-3.2-24b-instruct-2506': 39.5,
  'mistral-small-3-2-24b-instruct-2506': 39.5,
  'mistral-large-4': 36,

  // OpenAI
  'gpt-5.4-mini': 40,
  'gpt-oss-120b': 24,
  'openai-gpt-oss-120b': 24,
  'gpt-4.1': 19.4,
  'gpt-5-mini': 19,
  'gpt-4o': 13,
  'gpt-oss-20b': 9,
  'openai-gpt-oss-20b': 9,

  // Meta Llama
  'llama-3.3-70b-instruct': 7.9,
  'meta-llama-3-3-70b-instruct': 7.9,
  'llama-3.3-70b-instruct-fp8-fast': 7.9,

  // Cohere
  'command-a-plus': 6,
  'command-a-plus-05-2026': 6,
};

/**
 * Strip provider prefixes (e.g. `openai/`, `@cf/meta/`, `cloudflare/`) and
 * serving/tier suffixes (e.g. `:free`, `:fp8`, `:fp4`, `:turbo`, `-free`) to
 * match a catalog `model_id` against AA slugs or the fallback table.
 */
function canonicalModelId(modelId: string): string {
  const lower = modelId.trim().toLowerCase();
  const base = lower.replace(/:(free|fp8|fp4|turbo)$/, '');
  const parts = base.split('/');
  const leaf = parts[parts.length - 1] ?? base;
  return leaf.replace(/-free$/, '');
}

/** Conservative tier-based estimate when no published AA score is available. */
export function estimateIntelligenceFromTier(sizeLabel?: string | null): number {
  const label = (sizeLabel ?? '').trim().toLowerCase();
  if (label === 'frontier') return 45;
  if (label === 'large') return 32;
  if (label === 'medium') return 22;
  if (label === 'small') return 12;
  return 15;
}

/**
 * Look up a published score (live API first, then verified seed table).
 * Returns `null` when neither has a score for this model.
 */
export function lookupIntelligenceIndex(modelId: string): number | null {
  if (!modelId) return null;
  const key = canonicalModelId(modelId);
  const normalized = key.replace(/_/g, '-');

  const apiVal = liveScores.get(key) ?? liveScores.get(normalized);
  if (apiVal !== undefined) return apiVal;

  if (Object.prototype.hasOwnProperty.call(INTELLIGENCE_INDEX_SCORES, key)) {
    return INTELLIGENCE_INDEX_SCORES[key];
  }
  if (Object.prototype.hasOwnProperty.call(INTELLIGENCE_INDEX_SCORES, normalized)) {
    return INTELLIGENCE_INDEX_SCORES[normalized];
  }
  return null;
}

/**
 * Resolve a model's full rating, guaranteeing every model has a score while
 * clearly tagging provenance (`'api' | 'seed' | 'estimated'`).
 */
export function resolveIntelligenceRating(modelId: string, sizeLabel?: string | null): IntelligenceRating {
  if (modelId) {
    const key = canonicalModelId(modelId);
    const normalized = key.replace(/_/g, '-');

    const apiVal = liveScores.get(key) ?? liveScores.get(normalized);
    if (apiVal !== undefined) return { score: apiVal, source: 'api' };

    if (Object.prototype.hasOwnProperty.call(INTELLIGENCE_INDEX_SCORES, key)) {
      return { score: INTELLIGENCE_INDEX_SCORES[key], source: 'seed' };
    }
    if (Object.prototype.hasOwnProperty.call(INTELLIGENCE_INDEX_SCORES, normalized)) {
      return { score: INTELLIGENCE_INDEX_SCORES[normalized], source: 'seed' };
    }
  }
  return { score: estimateIntelligenceFromTier(sizeLabel), source: 'estimated' };
}

/** Normalized [0, 1] intelligence score for routing (always includes estimate if unrated). */
export function intelligenceIndexScore(modelId: string, sizeLabel?: string | null): number {
  const { score } = resolveIntelligenceRating(modelId, sizeLabel);
  return Math.min(1, Math.max(0, score / 100));
}

/** Replace the in-memory live AA score map (for tests or manual refresh). */
export function setLiveArtificialAnalysisScores(entries: Record<string, number>, now = Date.now()): void {
  const next = new Map<string, number>();
  for (const [k, v] of Object.entries(entries)) {
    if (Number.isFinite(v) && v >= 0 && v <= 100) {
      next.set(canonicalModelId(k), v);
    }
  }
  liveScores = next;
  lastSyncAt = now;
}

/** Clear cached live API scores (for tests). */
export function resetLiveArtificialAnalysisScores(): void {
  liveScores.clear();
  lastSyncAt = 0;
}

/**
 * Fetch live Artificial Analysis Intelligence Index scores using
 * `ARTIFICIAL_ANALYSIS_API_KEY`. Gracefully no-ops when the key is unset.
 */
export async function syncArtificialAnalysisScores(opts?: { force?: boolean; apiKey?: string }): Promise<number> {
  const apiKey = (opts?.apiKey ?? process.env.ARTIFICIAL_ANALYSIS_API_KEY ?? '').trim();
  if (!apiKey) return 0;
  if (!opts?.force && liveScores.size > 0 && Date.now() - lastSyncAt < AA_CACHE_TTL_MS) {
    return liveScores.size;
  }

  const endpoints = [`${AA_API_BASE}/language/models`, `${AA_API_BASE}/language/models/free`];
  for (const url of endpoints) {
    try {
      const res = await fetch(url, {
        headers: { 'x-api-key': apiKey },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 401 || res.status === 403) continue;
      if (!res.ok) continue;

      const body = await res.json() as {
        data?: Array<{
          slug?: string;
          name?: string;
          evaluations?: { artificial_analysis_intelligence_index?: number | null };
        }>;
      };
      const next = new Map<string, number>();
      for (const item of body.data ?? []) {
        const val = item?.evaluations?.artificial_analysis_intelligence_index;
        if (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > 100) continue;
        if (item.slug) next.set(canonicalModelId(item.slug), val);
        if (item.name) {
          next.set(canonicalModelId(item.name.toLowerCase().replace(/\s+/g, '-')), val);
        }
      }
      if (next.size > 0) {
        liveScores = next;
        lastSyncAt = Date.now();
        console.log(`[intelligence] Synced ${next.size} live scores from Artificial Analysis API`);
        return next.size;
      }
    } catch {
      // Try fallback endpoint or keep existing seed/cache silently
    }
  }
  return liveScores.size;
}
