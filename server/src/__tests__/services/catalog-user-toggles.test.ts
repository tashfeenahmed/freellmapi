import { describe, it, expect, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, setSetting } from '../../db/index.js';
import { applyCatalog, reapplyCachedCatalog } from '../../services/catalog-sync.js';
import { mintDashboardToken } from '../helpers/auth.js';

// #2518: the user's own model on/off choice must survive a catalog apply that
// has nothing new to say about the row (the boot re-apply of the cached
// document, or a newer version that still lists the row the same way). A
// catalog that newly turns a row off (410 end-of-life, paid-only) still wins.

type AnyCatalog = Parameters<typeof applyCatalog>[1];
type CatalogModel = AnyCatalog['models'][number];

const DAY_MS = 24 * 60 * 60 * 1000;

function row(platform: string, modelId: string, over: Partial<CatalogModel> = {}): CatalogModel {
  return {
    platform,
    modelId,
    displayName: modelId,
    intelligenceRank: 10,
    speedRank: 5,
    sizeLabel: 'Large',
    limits: { rpm: 30, rpd: 1000, tpm: null, tpd: null },
    monthlyTokenBudget: '~1M',
    contextWindow: 131072,
    enabled: true,
    supportsVision: false,
    supportsTools: true,
    ...over,
  };
}

const OLD = '2026-01-01T00:00:00.000Z';
const baseRows = (): CatalogModel[] => [
  row('groq', 'llama-3.3-70b-versatile', { premiumSince: OLD } as Partial<CatalogModel>),
  row('ollama', 'gpt-oss:120b', { enabled: false }),
  row('ollama', 'nemotron-3-ultra', { enabled: false }),
  row('nvidia', 'nvidia/old-eol-model'),
];

function doc(version: string, models: CatalogModel[], tier: 'live' | 'monthly' = 'live', extra: Partial<AnyCatalog> = {}): AnyCatalog {
  return { version, generatedAt: new Date().toISOString(), tier, models, quirks: [], ...extra };
}

/** What syncCatalog does after a fetched catalog moves the install forward. */
function sync(catalog: AnyCatalog) {
  applyCatalog(getDb(), catalog);
  setSetting('catalog_applied_version', catalog.version);
  setSetting('catalog_applied_tier', catalog.tier);
  setSetting('catalog_applied_json', JSON.stringify(catalog));
}

/** A desktop restart: the boot hook re-applies the cached document. */
function reboot() {
  expect(reapplyCachedCatalog().reapplied).toBe(true);
}

function model(platform: string, modelId: string) {
  return getDb().prepare(`
    SELECT m.id, m.enabled, f.enabled AS fallback_enabled
      FROM models m LEFT JOIN fallback_config f ON f.model_db_id = m.id
     WHERE m.platform = ? AND m.model_id = ?
  `).get(platform, modelId) as { id: number; enabled: number; fallback_enabled: number } | undefined;
}

let app: Express;
let token = '';

async function toggle(platform: string, modelId: string, enabled: boolean) {
  const target = model(platform, modelId);
  if (!target) return 404;
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const res = await fetch(`http://127.0.0.1:${port}/api/models/${target.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ enabled }),
  });
  server.close();
  return res.status;
}

beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  app = createApp();
  token = mintDashboardToken();
});

describe('user model toggles across catalog applies (#2518)', () => {
  it('keeps a model the user turned on when the cached catalog is re-applied on boot', async () => {
    sync(doc('2099.12.20.a', baseRows()));
    expect(model('ollama', 'gpt-oss:120b')?.enabled).toBe(0);

    expect(await toggle('ollama', 'gpt-oss:120b', true)).toBe(200);
    expect(model('ollama', 'gpt-oss:120b')?.enabled).toBe(1);

    reboot();
    expect(model('ollama', 'gpt-oss:120b')?.enabled).toBe(1);
    reboot();
    expect(model('ollama', 'gpt-oss:120b')?.enabled).toBe(1);
    // The other catalog-disabled row the user did not touch stays off.
    expect(model('ollama', 'nemotron-3-ultra')?.enabled).toBe(0);
  });

  it('keeps it on when a newer catalog still lists the row disabled', async () => {
    sync(doc('2099.12.20.a', baseRows()));
    expect(await toggle('ollama', 'gpt-oss:120b', true)).toBe(200);

    sync(doc('2099.12.21.b', baseRows()));
    expect(model('ollama', 'gpt-oss:120b')?.enabled).toBe(1);
    reboot();
    expect(model('ollama', 'gpt-oss:120b')?.enabled).toBe(1);
  });

  it('keeps a model the user turned off, across reboots and newer catalogs', async () => {
    sync(doc('2099.12.20.a', baseRows()));
    expect(await toggle('groq', 'llama-3.3-70b-versatile', false)).toBe(200);

    reboot();
    expect(model('groq', 'llama-3.3-70b-versatile')?.enabled).toBe(0);
    sync(doc('2099.12.21.b', baseRows()));
    expect(model('groq', 'llama-3.3-70b-versatile')?.enabled).toBe(0);
  });

  it('still turns a model off when the catalog newly disables it (end-of-life)', async () => {
    sync(doc('2099.12.15.a', baseRows()));
    expect(model('nvidia', 'nvidia/old-eol-model')?.enabled).toBe(1);

    const eol = baseRows().map((m) => (m.modelId === 'nvidia/old-eol-model' ? { ...m, enabled: false } : m));
    sync(doc('2099.12.16.b', eol));
    expect(model('nvidia', 'nvidia/old-eol-model')?.enabled).toBe(0);
    reboot();
    expect(model('nvidia', 'nvidia/old-eol-model')?.enabled).toBe(0);

    // The user turns it back on after the disable: their later choice stands.
    expect(await toggle('nvidia', 'nvidia/old-eol-model', true)).toBe(200);
    reboot();
    expect(model('nvidia', 'nvidia/old-eol-model')?.enabled).toBe(1);
  });

  it('turns off a model the user had turned on once the catalog lists it on and then off again', async () => {
    sync(doc('2099.12.20.a', baseRows()));
    expect(await toggle('ollama', 'gpt-oss:120b', true)).toBe(200);

    const relisted = baseRows().map((m) => (m.modelId === 'gpt-oss:120b' ? { ...m, enabled: true } : m));
    sync(doc('2099.12.21.b', relisted));
    expect(model('ollama', 'gpt-oss:120b')?.enabled).toBe(1);

    sync(doc('2099.12.22.c', baseRows()));
    expect(model('ollama', 'gpt-oss:120b')?.enabled).toBe(0);
  });

  it('forces a catalog-disabled row off on a first apply with no cached document', () => {
    // Fresh install: nothing applied before, so every catalog "off" is news.
    getDb().prepare("DELETE FROM settings WHERE key = 'catalog_applied_json'").run();
    const seeded = model('ollama', 'gpt-oss:120b');
    if (seeded) getDb().prepare('UPDATE models SET enabled = 1 WHERE id = ?').run(seeded.id);
    else {
      getDb().prepare(`
        INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, source)
        VALUES ('ollama', 'gpt-oss:120b', 'gpt-oss:120b', 10, 5, 'Large', 1, 'catalog')
      `).run();
    }
    expect(model('ollama', 'gpt-oss:120b')?.enabled).toBe(1);
    sync(doc('2099.12.20.a', baseRows()));
    expect(model('ollama', 'gpt-oss:120b')?.enabled).toBe(0);
  });

  it('applies the same rule to embedding rows', () => {
    const embedding = (enabled: boolean) => ({
      family: 'test-embed', platform: 'nvidia', modelId: 'nvidia/test-embed', displayName: 'Test Embed',
      dimensions: 1024, maxInputTokens: 512, priority: 1, enabled, quotaLabel: '',
    });
    const embedOn = () => (getDb().prepare("SELECT enabled FROM embedding_models WHERE model_id = 'nvidia/test-embed'")
      .get() as { enabled: number }).enabled;

    sync(doc('2099.12.20.a', baseRows(), 'live', { embeddings: [embedding(false)] }));
    expect(embedOn()).toBe(0);
    getDb().prepare("UPDATE embedding_models SET enabled = 1 WHERE model_id = 'nvidia/test-embed'").run();
    reboot();
    expect(embedOn()).toBe(1);

    sync(doc('2099.12.21.b', baseRows(), 'live', { embeddings: [embedding(true)] }));
    sync(doc('2099.12.22.c', baseRows(), 'live', { embeddings: [embedding(false)] }));
    expect(embedOn()).toBe(0);
  });
});

// CATALOG RULE (owner, 21 Dec 2026): Premium gets a new catalog row at once;
// Free gets it only when the row is 30 days old. The catalog server enforces
// that by leaving young rows out of the free (monthly) document, so the app
// must never keep or revive a row the applied document does not list.
describe('Premium-now / Free-after-30-days gate is unchanged (#2518)', () => {
  const NOW = Date.parse('2099.12.21'.replace(/\./g, '-'));
  const young = new Date(NOW - 2 * DAY_MS).toISOString();

  /** Mirror of promote-monthly's freeRows: enabled rows at least 30 days old. */
  function freeFeed(live: CatalogModel[], now: number): CatalogModel[] {
    return live
      .filter((m) => {
        const since = (m as { premiumSince?: string }).premiumSince;
        return m.enabled && (!since || now - Date.parse(since) >= 30 * DAY_MS);
      })
      .map((m) => ({ ...m, enabled: true }));
  }

  const liveRows = (): CatalogModel[] => [
    ...baseRows(),
    row('ollama', 'minimax-m3.1-flash', { premiumSince: young } as Partial<CatalogModel>),
    row('ollama', 'gemma4:31b', { enabled: false, premiumSince: young } as Partial<CatalogModel>),
  ];

  it('gives Premium a new row at once, before and after a reboot', () => {
    sync(doc('2099.12.21.a', liveRows(), 'live'));
    expect(model('ollama', 'minimax-m3.1-flash')).toMatchObject({ enabled: 1, fallback_enabled: 1 });
    reboot();
    expect(model('ollama', 'minimax-m3.1-flash')).toMatchObject({ enabled: 1, fallback_enabled: 1 });
  });

  it('keeps a young row away from Free until day 30, before and after a reboot', async () => {
    sync(doc('2099.12.21.m', freeFeed(liveRows(), NOW), 'monthly'));
    expect(model('ollama', 'minimax-m3.1-flash')).toBeUndefined();
    expect(model('groq', 'llama-3.3-70b-versatile')?.enabled).toBe(1);
    reboot();
    expect(model('ollama', 'minimax-m3.1-flash')).toBeUndefined();
    // There is no row to toggle on, so a Free user cannot unlock it.
    expect(await toggle('ollama', 'minimax-m3.1-flash', true)).toBe(404);

    // The row is 2 days old now. At 29 days it is still out; at 30 it is in.
    sync(doc('2100.01.17.m', freeFeed(liveRows(), NOW + 27 * DAY_MS), 'monthly'));
    expect(model('ollama', 'minimax-m3.1-flash')).toBeUndefined();
    sync(doc('2100.01.18.m', freeFeed(liveRows(), NOW + 28 * DAY_MS), 'monthly'));
    expect(model('ollama', 'minimax-m3.1-flash')?.enabled).toBe(1);
  });

  it('does not let a toggle made on Premium carry a young row into a Free install', async () => {
    sync(doc('2099.12.21.a', liveRows(), 'live'));
    // Premium user turns on a young catalog-disabled row and a young enabled one stays on.
    expect(await toggle('ollama', 'gemma4:31b', true)).toBe(200);
    reboot();
    expect(model('ollama', 'gemma4:31b')?.enabled).toBe(1);

    // License lapses: the free document does not list either young row.
    sync(doc('2099.12.22.m', freeFeed(liveRows(), NOW + DAY_MS), 'monthly'));
    expect(model('ollama', 'gemma4:31b')).toBeUndefined();
    expect(model('ollama', 'minimax-m3.1-flash')).toBeUndefined();
    reboot();
    expect(model('ollama', 'gemma4:31b')).toBeUndefined();
    expect(model('ollama', 'minimax-m3.1-flash')).toBeUndefined();
    expect(await toggle('ollama', 'gemma4:31b', true)).toBe(404);
  });
});
