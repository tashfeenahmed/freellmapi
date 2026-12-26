import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { MODEL_PRICING } from '../../db/model-pricing.js';

// The paid-equivalent price map (db/model-pricing.ts) drives the analytics
// "Est. savings" stat. It was written to be re-applied on every boot so that a
// release which changes the map updates existing installs, but since the move
// to file-per-migration it only ran inside the one-shot legacy baseline, so
// installs kept the prices from their first boot (#2243).

const ORIGINAL_NODE_ENV = process.env.NODE_ENV;
const ORIGINAL_ENCRYPTION_KEY = process.env.ENCRYPTION_KEY;

let tempDir: string | undefined;

function restoreEnv() {
  if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  if (ORIGINAL_ENCRYPTION_KEY === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = ORIGINAL_ENCRYPTION_KEY;
}

async function boot(dbPath: string, nodeEnv = 'test') {
  process.env.NODE_ENV = nodeEnv;
  vi.resetModules();
  const dbModule = await import('../../db/index.js');
  return dbModule.initDb(dbPath);
}

// A priced row whose model the baseline seeds, so the UPDATE has a row to hit.
function pricedSeededRow(db: Awaited<ReturnType<typeof boot>>) {
  for (const [platform, modelId, input, output] of MODEL_PRICING) {
    if (input === null || output === null) continue;
    const row = db.prepare('SELECT id FROM models WHERE platform = ? AND model_id = ?').get(platform, modelId);
    if (row) return { platform, modelId, input, output };
  }
  throw new Error('no seeded model has a price in MODEL_PRICING');
}

function priceOf(db: Awaited<ReturnType<typeof boot>>, platform: string, modelId: string) {
  return db.prepare(
    'SELECT paid_input_per_m AS input, paid_output_per_m AS output FROM models WHERE platform = ? AND model_id = ?',
  ).get(platform, modelId) as { input: number | null; output: number | null };
}

describe('paid-equivalent pricing on boot (#2243)', () => {
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-pricing-'));
    process.env.ENCRYPTION_KEY = 'd'.repeat(64);
  });

  afterEach(() => {
    restoreEnv();
    vi.resetModules();
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it('refreshes a stale stored price from the map on the next boot', async () => {
    const dbPath = path.join(tempDir!, 'freeapi.db');
    const first = await boot(dbPath);
    const target = pricedSeededRow(first);
    expect(priceOf(first, target.platform, target.modelId)).toEqual({ input: target.input, output: target.output });

    // An install that booted on an older release: its stored price differs
    // from the map this release ships.
    first.prepare('UPDATE models SET paid_input_per_m = 99, paid_output_per_m = 99 WHERE platform = ? AND model_id = ?')
      .run(target.platform, target.modelId);
    first.close();

    const second = await boot(dbPath);
    expect(priceOf(second, target.platform, target.modelId)).toEqual({ input: target.input, output: target.output });
    second.close();
  });

  it('fills a price the map gained after the install first booted', async () => {
    const dbPath = path.join(tempDir!, 'freeapi.db');
    const first = await boot(dbPath);
    const target = pricedSeededRow(first);
    first.prepare('UPDATE models SET paid_input_per_m = NULL, paid_output_per_m = NULL WHERE platform = ? AND model_id = ?')
      .run(target.platform, target.modelId);
    first.close();

    const second = await boot(dbPath);
    expect(priceOf(second, target.platform, target.modelId)).toEqual({ input: target.input, output: target.output });
    second.close();
  });

  it('also refreshes on a dev boot, where migrations are run separately', async () => {
    const dbPath = path.join(tempDir!, 'freeapi.db');
    const first = await boot(dbPath);
    const target = pricedSeededRow(first);
    first.prepare('UPDATE models SET paid_input_per_m = 99, paid_output_per_m = 99 WHERE platform = ? AND model_id = ?')
      .run(target.platform, target.modelId);
    first.close();

    const second = await boot(dbPath, 'development');
    expect(priceOf(second, target.platform, target.modelId)).toEqual({ input: target.input, output: target.output });
    second.close();
  });

  it('leaves models the map does not list alone (custom relays, new catalog models)', async () => {
    const dbPath = path.join(tempDir!, 'freeapi.db');
    const first = await boot(dbPath);
    first.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, paid_input_per_m, paid_output_per_m, source)
      VALUES ('custom', 'my-model', 'My model', 50, 50, 1.25, 2.5, 'custom')
    `).run();
    first.close();

    const second = await boot(dbPath);
    expect(priceOf(second, 'custom', 'my-model')).toEqual({ input: 1.25, output: 2.5 });
    second.close();
  });
});
