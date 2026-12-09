import { describe, it, expect, beforeAll } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { applyCatalog } from '../../services/catalog-sync.js';
import { upsertModelOverrides } from '../../services/model-state.js';

// #2260: a catalog row that leaves supportsVision / supportsTools unset (absent
// or null) means "not checked for this platform". The app fills such a flag
// from the vendor-documented table; an explicit false from the catalog stays.

type AnyCatalog = Parameters<typeof applyCatalog>[1];
type CatalogModel = AnyCatalog['models'][number];

function row(modelId: string, over: Partial<CatalogModel> = {}): CatalogModel {
  return {
    platform: 'openrouter',
    modelId,
    displayName: modelId,
    intelligenceRank: 10,
    speedRank: 5,
    sizeLabel: 'Medium',
    limits: { rpm: 20, rpd: 50, tpm: null, tpd: null },
    monthlyTokenBudget: '~1M',
    contextWindow: 131072,
    enabled: true,
    ...over,
  };
}

let version = 0;
function apply(models: CatalogModel[]): void {
  version++;
  applyCatalog(getDb(), {
    version: `2099.01.${String(version).padStart(2, '0')}`,
    generatedAt: new Date().toISOString(),
    tier: 'live',
    models,
    quirks: [],
  });
}

function flags(modelId: string): { v: number; t: number } {
  return getDb().prepare(
    "SELECT supports_vision v, supports_tools t FROM models WHERE platform = 'openrouter' AND model_id = ?",
  ).get(modelId) as { v: number; t: number };
}

const ROWS = ['anthropic/claude-haiku-4.5', 'deepseek/deepseek-v3.2', 'acme/unknown-model-7b', 'openai/gpt-4o-mini'];

describe('catalog capability flags (#2260)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  it('fills unset flags from vendor documentation on insert', () => {
    apply([
      row('anthropic/claude-haiku-4.5'),
      row('deepseek/deepseek-v3.2', { supportsVision: null, supportsTools: null }),
      row('acme/unknown-model-7b'),
      row('openai/gpt-4o-mini', { supportsVision: false, supportsTools: false }),
    ]);
    expect(flags('anthropic/claude-haiku-4.5')).toEqual({ v: 1, t: 1 });
    expect(flags('deepseek/deepseek-v3.2')).toEqual({ v: 0, t: 1 });
    // Not in the table: stays off.
    expect(flags('acme/unknown-model-7b')).toEqual({ v: 0, t: 0 });
    // Explicit false is a per-platform verdict (a relay may strip images/tools).
    expect(flags('openai/gpt-4o-mini')).toEqual({ v: 0, t: 0 });
  });

  it('an explicit true or false from the catalog always wins over the table', () => {
    apply([
      row('anthropic/claude-haiku-4.5', { supportsVision: false }),
      row('deepseek/deepseek-v3.2', { supportsVision: true, supportsTools: false }),
      row('acme/unknown-model-7b', { supportsTools: true }),
      row('openai/gpt-4o-mini', { supportsVision: false, supportsTools: false }),
    ]);
    expect(flags('anthropic/claude-haiku-4.5')).toEqual({ v: 0, t: 1 });
    expect(flags('deepseek/deepseek-v3.2')).toEqual({ v: 1, t: 0 });
    expect(flags('acme/unknown-model-7b')).toEqual({ v: 0, t: 1 });
  });

  it('corrects a stored row on the next catalog refresh that marks the flag unset', () => {
    expect(flags('openai/gpt-4o-mini')).toEqual({ v: 0, t: 0 });
    apply(ROWS.map((id) => row(id)));
    expect(flags('openai/gpt-4o-mini')).toEqual({ v: 1, t: 1 });
    expect(flags('anthropic/claude-haiku-4.5')).toEqual({ v: 1, t: 1 });
  });

  it('keeps a local dashboard override over the documented value', () => {
    upsertModelOverrides(getDb(), 'openrouter', 'openai/gpt-4o-mini', { supportsVision: false });
    apply(ROWS.map((id) => row(id)));
    expect(flags('openai/gpt-4o-mini')).toEqual({ v: 0, t: 1 });
    apply(ROWS.map((id) => row(id, { supportsTools: false })));
    expect(flags('openai/gpt-4o-mini')).toEqual({ v: 0, t: 0 });
  });
});
