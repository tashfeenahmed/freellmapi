import { describe, it, expect, beforeEach } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import {
  retireCatalogModelUpstream,
  reinstateUpstreamRetiredCatalogModel,
  acknowledgeUpstreamRetirements,
} from '../../services/model-state.js';
import * as retirementMark from '../../db/migrations/20261203_000001_chain_retirement_mark.js';

// #2240: lifting an upstream retirement used to run
// `UPDATE profile_models SET enabled = 1 WHERE model_db_id = ?`, which also
// switched the model back on in chains where the user had turned it off by
// hand. Only the rows the retirement itself switched off may come back on.

const PLATFORM = 'groq';

function seedCatalogModel(modelId: string): number {
  const db = getDb();
  const id = Number(db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, source)
    VALUES (?, ?, 'Retire Test', 50, 50, 1, 'catalog')
  `).run(PLATFORM, modelId).lastInsertRowid);
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 999, 1)').run(id);
  return id;
}

function addProfile(name: string, modelDbId: number, enabled: 0 | 1): number {
  const db = getDb();
  const profileId = Number(db.prepare(
    "INSERT INTO profiles (name, emoji, color, type, sort_order) VALUES (?, '', '#000', 'custom', 1)",
  ).run(name).lastInsertRowid);
  db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, 1, ?)')
    .run(profileId, modelDbId, enabled);
  return profileId;
}

function chainEnabled(profileId: number, modelDbId: number): number {
  return (getDb().prepare('SELECT enabled FROM profile_models WHERE profile_id = ? AND model_db_id = ?')
    .get(profileId, modelDbId) as { enabled: number }).enabled;
}

function globalEnabled(modelDbId: number): number {
  return (getDb().prepare('SELECT enabled FROM fallback_config WHERE model_db_id = ?')
    .get(modelDbId) as { enabled: number }).enabled;
}

function setChainEnabled(profileId: number, modelDbId: number, enabled: 0 | 1): void {
  getDb().prepare('UPDATE profile_models SET enabled = ? WHERE profile_id = ? AND model_db_id = ?')
    .run(enabled, profileId, modelDbId);
}

// A lift needs a catalog that agreed the model was gone first (catalog_ack).
function ackAndReinstate(platform: string, modelId: string): boolean {
  acknowledgeUpstreamRetirements(getDb(), new Set());
  return reinstateUpstreamRetiredCatalogModel(getDb(), platform, modelId);
}

describe('lifting an upstream retirement (#2240)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  it('switches back on only the chain rows the retirement switched off', () => {
    const id = seedCatalogModel('retire-a');
    const on = addProfile('on', id, 1);
    const offByHand = addProfile('off-by-hand', id, 0);

    expect(retireCatalogModelUpstream(getDb(), id, PLATFORM, 'retire-a', 'gone')).toBe(true);
    expect(chainEnabled(on, id)).toBe(0);
    expect(chainEnabled(offByHand, id)).toBe(0);
    expect(globalEnabled(id)).toBe(0);

    expect(ackAndReinstate(PLATFORM, 'retire-a')).toBe(true);
    expect(chainEnabled(on, id)).toBe(1);
    expect(chainEnabled(offByHand, id)).toBe(0);
    expect(globalEnabled(id)).toBe(1);
  });

  it('keeps the global chain off when the user had switched it off before the retirement', () => {
    const id = seedCatalogModel('retire-b');
    getDb().prepare('UPDATE fallback_config SET enabled = 0 WHERE model_db_id = ?').run(id);

    retireCatalogModelUpstream(getDb(), id, PLATFORM, 'retire-b', 'gone');
    ackAndReinstate(PLATFORM, 'retire-b');

    expect(globalEnabled(id)).toBe(0);
  });

  it('respects a user who switched the model on and then off again while it was retired', () => {
    const id = seedCatalogModel('retire-c');
    const chain = addProfile('chain', id, 1);
    retireCatalogModelUpstream(getDb(), id, PLATFORM, 'retire-c', 'gone');

    // The user disagrees, turns it on, then changes their mind and turns it off.
    setChainEnabled(chain, id, 1);
    setChainEnabled(chain, id, 0);

    ackAndReinstate(PLATFORM, 'retire-c');
    expect(chainEnabled(chain, id)).toBe(0);
  });

  it('switches off again, and later back on, a row the user re-enabled while retired', () => {
    const id = seedCatalogModel('retire-d');
    const chain = addProfile('chain', id, 1);
    retireCatalogModelUpstream(getDb(), id, PLATFORM, 'retire-d', 'gone');

    setChainEnabled(chain, id, 1);
    // A second 410 for a model that is already retired switches it off again.
    expect(retireCatalogModelUpstream(getDb(), id, PLATFORM, 'retire-d', 'gone')).toBe(false);
    expect(chainEnabled(chain, id)).toBe(0);

    ackAndReinstate(PLATFORM, 'retire-d');
    expect(chainEnabled(chain, id)).toBe(1);
  });

  it('existing install: rows of a model that is retired now come back on, other rows are not marked', () => {
    // Simulate a database from before the mark existed: a retired model whose
    // rows are all off, with no record of who switched them off.
    const id = seedCatalogModel('retire-f');
    const chain = addProfile('chain', id, 1);
    // A model that is not retired, switched off by hand in its chain.
    const live = seedCatalogModel('live-g');
    const liveChain = addProfile('live chain', live, 0);
    retireCatalogModelUpstream(getDb(), id, PLATFORM, 'retire-f', 'gone');
    retirementMark.down(getDb());
    retirementMark.up(getDb());

    const marked = (table: string, modelDbId: number) => (getDb()
      .prepare(`SELECT disabled_by_retirement AS m FROM ${table} WHERE model_db_id = ?`)
      .get(modelDbId) as { m: number }).m;
    expect(marked('profile_models', id)).toBe(1);
    expect(marked('fallback_config', id)).toBe(1);
    expect(marked('profile_models', live)).toBe(0);

    // A false retirement that is lifted must not leave the model off (#2242).
    ackAndReinstate(PLATFORM, 'retire-f');
    expect(chainEnabled(chain, id)).toBe(1);
    expect(globalEnabled(id)).toBe(1);
    expect(chainEnabled(liveChain, live)).toBe(0);

    // A second run of the migration over the live schema marks nothing new.
    setChainEnabled(chain, id, 0);
    retirementMark.up(getDb());
    expect(marked('profile_models', id)).toBe(0);
  });
});
