import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { Platform } from '@freellmapi/shared/types.js';
import { getDb } from '../db/index.js';
import { getProvider, hasProvider } from '../providers/index.js';
import { deleteUnusedCustomEndpointKey } from '../lib/custom-provider-cleanup.js';
import { budgetInputSchema } from '../lib/budget-input.js';
import {
  isCatalogManagedModel,
  overriddenFieldNames,
  recordCatalogModelTombstone,
  clearCatalogModelTombstone,
  upsertModelOverrides,
  type ModelOverridePatch,
} from '../services/model-state.js';
import { pruneUnavailableSavedFusionConfig } from '../services/fusion.js';
import { getActiveProfileId, ensureModelInProfiles } from '../services/profile-models.js';
import { endpointScopeForBaseUrl, endpointScopeOfKey, qualifiedModelMemberId } from '../lib/endpoint-scope.js';
import { clearCustomModelTombstone, recordCustomModelTombstone } from '../services/custom-model-tombstone.js';
import { customModelSeed } from '../services/custom-model-seed.js';
import { routePinnedModel, diagnosePinnedModelUnavailable, failureAttributionFor } from '../services/router.js';
import { extractUpstreamStatus, logRequest } from '../lib/request-log.js';
import { proxyFetch, withKeyProxy, withModelEgress } from '../lib/proxy.js';
import { resolveModelEgressInput, setModelEgress } from '../services/model-egress.js';
import { sanitizeProviderErrorMessage } from '../lib/error-redaction.js';
import { recordRequest, recordTokens } from '../services/ratelimit.js';
import { recordMonthlyUsage } from '../services/key-budget.js';
import { contentToString } from '../lib/content.js';
import { providerTimeoutMs } from '../lib/provider-timeout.js';

export const modelsRouter = Router();

// Throttle map for model test endpoint: modelDbId -> lastTestTimestamp
const modelTestCooldowns = new Map<number, number>();
const MODEL_TEST_THROTTLE_MS = 5000;
// Fits ~30 s free providers; PROVIDER_TIMEOUT_<PLATFORM> overrides it like the gateway budget.
const MODEL_TEST_TIMEOUT_MS = 45_000;


const egressInputSchema = z.object({
  mode: z.enum(['direct', 'proxy']),
  proxyUrl: z.string().max(2048).nullable().optional(),
}).strict().nullable();

const modelUpdateSchema = z.object({
  displayName: z.string().min(1).max(200).optional(),
  intelligenceRank: z.number().int().min(1).max(1000).optional(),
  speedRank: z.number().int().min(1).max(1000).optional(),
  // '' is a legal value: size_label is TEXT NOT NULL DEFAULT '' and the empty
  // string is the canonical "unscored" tier (scores 0 on the intelligence
  // axis), so the dashboard's "None" option must be able to send it.
  sizeLabel: z.string().max(40).optional(),
  rpmLimit: z.number().int().positive().nullable().optional(),
  rpdLimit: z.number().int().positive().nullable().optional(),
  tpmLimit: z.number().int().positive().nullable().optional(),
  tpdLimit: z.number().int().positive().nullable().optional(),
  monthlyTokenBudget: z.string().max(80).optional(),
  contextWindow: z.number().int().positive().nullable().optional(),
  enabled: z.boolean().optional(),
  supportsVision: z.boolean().optional(),
  supportsTools: z.boolean().optional(),
  fallbackEnabled: z.boolean().optional(),
  // Per-model network route (#1947); null = inherit.
  egress: egressInputSchema.optional(),
}).strict();

const MODEL_FIELD_COLUMNS: Record<keyof ModelOverridePatch | 'enabled', string> = {
  displayName: 'display_name',
  intelligenceRank: 'intelligence_rank',
  speedRank: 'speed_rank',
  sizeLabel: 'size_label',
  rpmLimit: 'rpm_limit',
  rpdLimit: 'rpd_limit',
  tpmLimit: 'tpm_limit',
  tpdLimit: 'tpd_limit',
  monthlyTokenBudget: 'monthly_token_budget',
  contextWindow: 'context_window',
  supportsVision: 'supports_vision',
  supportsTools: 'supports_tools',
  enabled: 'enabled',
};

type ModelRow = {
  id: number;
  platform: string;
  model_id: string;
  key_id: number | null;
  source: string;
};

function dbValue(key: keyof typeof MODEL_FIELD_COLUMNS, value: unknown): unknown {
  if (key === 'enabled' || key === 'supportsVision' || key === 'supportsTools') return value ? 1 : 0;
  return value;
}

function fetchModelRow(id: number): ModelRow | undefined {
  return getDb()
    .prepare('SELECT id, platform, model_id, key_id, source FROM models WHERE id = ?')
    .get(id) as ModelRow | undefined;
}

const createModelSchema = z.object({
  platform: z.string().min(1).max(50),
  modelId: z.string().min(1).max(200),
  displayName: z.string().min(1).max(200).optional(),
  contextWindow: z.number().int().positive().nullable().optional(),
  rpmLimit: z.number().int().positive().nullable().optional(),
  rpdLimit: z.number().int().positive().nullable().optional(),
  tpmLimit: z.number().int().positive().nullable().optional(),
  tpdLimit: z.number().int().positive().nullable().optional(),
  monthlyTokenBudget: budgetInputSchema.optional(),
  supportsVision: z.boolean().optional(),
  supportsTools: z.boolean().optional(),
  keyId: z.number().int().positive().nullable().optional(),
  endpointScope: z.string().nullable().optional(),
}).strict();

modelsRouter.post('/', (req: Request, res: Response) => {
  const parsed = createModelSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: parsed.error.issues.map(e => e.message).join(', ') } });
    return;
  }

  const data = parsed.data;
  if (!hasProvider(data.platform as Platform) && data.platform !== 'custom') {
    res.status(400).json({ error: { message: `Invalid platform "${data.platform}"` } });
    return;
  }

  // #1741: search, speech and decision integrations are registered so their
  // keys pool and health-check like every other platform, but their adapters
  // refuse chat. A chat row here would sit in the fallback chain burning a
  // guaranteed failure on every request, so registration is rejected up front.
  // A built-in adapter whose service genuinely speaks chat stays custom-endpoint
  // territory — register the service as a custom endpoint instead.
  // Strictly false, not falsy, so test doubles that omit the flag stay usable.
  if (data.platform !== 'custom' && hasProvider(data.platform as Platform)) {
    const provider = getProvider(data.platform as Platform)!;
    if (provider.supportsChat === false) {
      res.status(400).json({
        error: { message: `${provider.name} does not support chat completions; its key serves the platform's native endpoints (e.g. search, speech), so it cannot be registered as a chat model` },
      });
      return;
    }
  }

  const db = getDb();

  let endpointScope = '';
  const boundKeyId: number | null = data.keyId ?? null;
  if (data.platform === 'custom') {
    endpointScope = endpointScopeOfKey(db, boundKeyId);
    if (!endpointScope) {
      res.status(400).json({ error: { message: 'Select an existing custom endpoint key for this model' } });
      return;
    }
    if (data.endpointScope && endpointScopeForBaseUrl(data.endpointScope) !== endpointScope) {
      res.status(400).json({ error: { message: 'The endpoint does not match the selected key' } });
      return;
    }
  } else if (boundKeyId != null || data.endpointScope) {
    res.status(400).json({ error: { message: 'Endpoint keys can only be bound to custom models' } });
    return;
  }

  const existing = db.prepare(
    'SELECT id FROM models WHERE platform = ? AND model_id = ? AND endpoint_scope = ?'
  ).get(data.platform, data.modelId, endpointScope) as { id: number } | undefined;

  if (existing) {
    res.status(409).json({ error: { message: `Model "${data.modelId}" already exists for platform "${data.platform}"` } });
    return;
  }

  const seed = customModelSeed(db);

  const insertModel = db.transaction(() => {
    // Clear any tombstone so manual re-creation brings the model back into active state
    if (data.platform === 'custom') {
      clearCustomModelTombstone(db, endpointScope, data.modelId);
    } else {
      clearCatalogModelTombstone(db, 'chat', data.platform, data.modelId);
    }

    const info = db.prepare(`
      INSERT INTO models (
        platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
        rpm_limit, rpd_limit, tpm_limit, tpd_limit, monthly_token_budget, context_window,
        enabled, supports_vision, supports_tools, key_id, source, endpoint_scope
      ) VALUES (
        @platform, @modelId, @displayName, @intelligenceRank, @speedRank, @sizeLabel,
        @rpmLimit, @rpdLimit, @tpmLimit, @tpdLimit, @monthlyTokenBudget, @contextWindow,
        1, @supportsVision, @supportsTools, @keyId, 'user', @endpointScope
      )
    `).run({
      platform: data.platform,
      modelId: data.modelId,
      displayName: data.displayName || data.modelId,
      intelligenceRank: seed.intelligenceRank,
      speedRank: seed.speedRank,
      sizeLabel: seed.sizeLabel,
      rpmLimit: data.rpmLimit ?? null,
      rpdLimit: data.rpdLimit ?? null,
      tpmLimit: data.tpmLimit ?? null,
      tpdLimit: data.tpdLimit ?? null,
      monthlyTokenBudget: data.monthlyTokenBudget?.trim() ?? '',
      contextWindow: data.contextWindow ?? null,
      supportsVision: data.supportsVision ? 1 : 0,
      supportsTools: data.supportsTools !== undefined ? (data.supportsTools ? 1 : 0) : 1,
      keyId: boundKeyId,
      endpointScope,
    });

    const modelDbId = Number(info.lastInsertRowid);

    const inChain = db.prepare('SELECT 1 FROM fallback_config WHERE model_db_id = ?').get(modelDbId);
    if (!inChain) {
      const max = db.prepare('SELECT COALESCE(MAX(priority), 0) AS m FROM fallback_config').get() as { m: number };
      db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(modelDbId, max.m + 1);
    }
    ensureModelInProfiles(db, modelDbId);

    return modelDbId;
  });

  const createdId = insertModel();

  res.status(201).json({
    success: true,
    id: createdId,
    model: {
      id: createdId,
      platform: data.platform,
      modelId: data.modelId,
      displayName: data.displayName || data.modelId,
      contextWindow: data.contextWindow ?? null,
      rpmLimit: data.rpmLimit ?? null,
      rpdLimit: data.rpdLimit ?? null,
      tpmLimit: data.tpmLimit ?? null,
      tpdLimit: data.tpdLimit ?? null,
      monthlyTokenBudget: data.monthlyTokenBudget?.trim() ?? '',
      supportsVision: Boolean(data.supportsVision),
      supportsTools: data.supportsTools ?? true,
      enabled: true,
      source: 'custom',
      endpointScope: endpointScope || null,
      keyId: boundKeyId,
    },
  });
});

modelsRouter.delete('/custom/:id', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: { message: 'Invalid id' } });
    return;
  }

  const db = getDb();
  const row = db.prepare("SELECT id, key_id, model_id FROM models WHERE id = ? AND platform = 'custom'").get(id) as { id: number; key_id: number | null; model_id: string } | undefined;
  if (!row) {
    res.status(404).json({ error: { message: `Unknown custom model ${id}` } });
    return;
  }

  const remove = db.transaction(() => {
    // #926: keep this deletion across the scheduled custom-model sync, or the
    // next daily pass re-registers a model the operator removed on purpose.
    recordCustomModelTombstone(db, endpointScopeOfKey(db, row.key_id), row.model_id);
    db.prepare('DELETE FROM fallback_config WHERE model_db_id = ?').run(id);
    db.prepare('DELETE FROM profile_models WHERE model_db_id = ?').run(id);
    db.prepare("DELETE FROM models WHERE id = ? AND platform = 'custom'").run(id);
    deleteUnusedCustomEndpointKey(db, row.key_id);
    pruneUnavailableSavedFusionConfig();
  });
  remove();
  res.json({ success: true });
});

modelsRouter.patch('/:id', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: { message: 'Invalid id' } });
    return;
  }

  const parsed = modelUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: parsed.error.issues.map(e => e.message).join(', ') } });
    return;
  }

  const db = getDb();
  const row = fetchModelRow(id);
  if (!row) {
    res.status(404).json({ error: { message: `Unknown model ${id}` } });
    return;
  }

  const modelPatch: Partial<typeof parsed.data> = { ...parsed.data };
  delete modelPatch.fallbackEnabled;
  delete modelPatch.egress;
  const modelKeys = Object.keys(modelPatch) as Array<keyof typeof modelPatch>;
  if (modelKeys.length === 0 && parsed.data.fallbackEnabled === undefined && parsed.data.egress === undefined) {
    res.status(400).json({ error: { message: 'No model fields provided' } });
    return;
  }

  // Validated before any write, so a bad proxy URL changes nothing (#1947).
  const egress = parsed.data.egress === undefined
    ? undefined
    : resolveModelEgressInput(db, id, parsed.data.egress);
  if (egress && 'error' in egress) {
    res.status(400).json({ error: { message: egress.error } });
    return;
  }

  const applyUpdate = db.transaction(() => {
    const disablesModel = modelPatch.enabled === false;
    if (egress !== undefined) setModelEgress(db, id, egress);

    if (modelKeys.length > 0) {
      // The row as it stands BEFORE the update below. For a catalog model this
      // is the catalog-applied value (stored overrides re-apply to rows only
      // after each sync), i.e. the baseline an override that returns to the
      // catalog default is recognised against (#1178).
      const preUpdateRow = isCatalogManagedModel(row)
        ? db.prepare('SELECT * FROM models WHERE id = ?').get(id) as Record<string, unknown> | undefined
        : undefined;

      const assignments: string[] = [];
      const values: unknown[] = [];
      for (const key of modelKeys) {
        assignments.push(`${MODEL_FIELD_COLUMNS[key as keyof typeof MODEL_FIELD_COLUMNS]} = ?`);
        values.push(dbValue(key as keyof typeof MODEL_FIELD_COLUMNS, modelPatch[key]));
      }
      values.push(id);
      db.prepare(`UPDATE models SET ${assignments.join(', ')} WHERE id = ?`).run(...values);

      if (isCatalogManagedModel(row)) {
        const overridePatch: ModelOverridePatch = {};
        for (const key of [
          'displayName', 'intelligenceRank', 'speedRank', 'sizeLabel',
          'rpmLimit', 'rpdLimit', 'tpmLimit', 'tpdLimit',
          'monthlyTokenBudget', 'contextWindow', 'supportsVision', 'supportsTools',
        ] as const) {
          if (Object.prototype.hasOwnProperty.call(modelPatch, key)) {
            overridePatch[key] = modelPatch[key] as never;
          }
        }
        upsertModelOverrides(db, row.platform, row.model_id, overridePatch, { baselineRow: preUpdateRow });
      }

      if (disablesModel) {
        db.prepare('UPDATE profile_models SET enabled = 0 WHERE model_db_id = ?').run(id);
        pruneUnavailableSavedFusionConfig();
      }
    }

    if (disablesModel || parsed.data.fallbackEnabled !== undefined) {
      const next = disablesModel ? 0 : parsed.data.fallbackEnabled ? 1 : 0;
      db.prepare('UPDATE fallback_config SET enabled = ? WHERE model_db_id = ?')
        .run(next, id);
      const activeProfileId = getActiveProfileId(db);
      if (activeProfileId != null) {
        db.prepare('UPDATE profile_models SET enabled = ? WHERE profile_id = ? AND model_db_id = ?')
          .run(next, activeProfileId, id);
      }
    }
  });
  applyUpdate();

  res.json({ success: true, id });
});

modelsRouter.delete('/:id', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: { message: 'Invalid id' } });
    return;
  }

  const db = getDb();
  const row = fetchModelRow(id);
  if (!row) {
    res.status(404).json({ error: { message: `Unknown model ${id}` } });
    return;
  }

  const remove = db.transaction(() => {
    if (isCatalogManagedModel(row)) {
      recordCatalogModelTombstone(db, 'chat', row.platform, row.model_id);
    } else if (row.platform === 'custom') {
      // #926: same "keep it deleted" contract for custom relay models — the
      // scheduled custom-model sync must not resurrect this row.
      recordCustomModelTombstone(db, endpointScopeOfKey(db, row.key_id), row.model_id);
    }
    db.prepare('DELETE FROM fallback_config WHERE model_db_id = ?').run(id);
    db.prepare('DELETE FROM profile_models WHERE model_db_id = ?').run(id);
    db.prepare('DELETE FROM models WHERE id = ?').run(id);
    if (row.platform === 'custom') deleteUnusedCustomEndpointKey(db, row.key_id);
    pruneUnavailableSavedFusionConfig();
  });
  remove();

  res.json({ success: true, tombstoned: isCatalogManagedModel(row) });
});

// POST /api/models/:id/egress/test — try a network route for this model
// before saving it (#1947). One GET to the provider's endpoint through the same
// dispatch path real traffic takes; any HTTP answer proves the route reaches
// the provider (a 401 without a key is still a connection). Body: { egress }
// as for PATCH; null tests what "inherit" resolves to.
const EGRESS_TEST_TIMEOUT_MS = 10_000;
const egressTestSchema = z.object({ egress: egressInputSchema }).strict();

function egressTestTarget(db: ReturnType<typeof getDb>, row: ModelRow): string | null {
  if (row.platform === 'custom') {
    const key = row.key_id != null
      ? db.prepare('SELECT base_url FROM api_keys WHERE id = ?').get(row.key_id) as { base_url: string | null } | undefined
      : undefined;
    const base = key?.base_url?.trim();
    return base ? `${base.replace(/\/+$/, '')}/models` : null;
  }
  if (!hasProvider(row.platform as Platform)) return null;
  const url = (getProvider(row.platform as Platform) as { modelsUrl?: string } | undefined)?.modelsUrl;
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null;
}

modelsRouter.post('/:id/egress/test', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: { message: 'Invalid id' } });
    return;
  }
  const parsed = egressTestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: { message: parsed.error.issues.map(e => e.message).join(', ') } });
    return;
  }
  const db = getDb();
  const row = fetchModelRow(id);
  if (!row) {
    res.status(404).json({ error: { message: `Unknown model ${id}` } });
    return;
  }
  const egress = resolveModelEgressInput(db, id, parsed.data.egress);
  if (egress && 'error' in egress) {
    res.status(400).json({ error: { message: egress.error } });
    return;
  }
  const target = egressTestTarget(db, row);
  if (!target) {
    res.status(400).json({ error: { message: 'This provider has no endpoint to test against' } });
    return;
  }
  const started = Date.now();
  try {
    const response = await withModelEgress(egress, () => proxyFetch(
      target,
      { method: 'GET', signal: AbortSignal.timeout(EGRESS_TEST_TIMEOUT_MS) },
      row.platform,
      'unknown',
      EGRESS_TEST_TIMEOUT_MS,
    ));
    await response.body?.cancel().catch(() => {});
    res.json({ ok: true, latencyMs: Date.now() - started, status: response.status, target });
  } catch (err: any) {
    res.json({ ok: false, latencyMs: Date.now() - started, target, error: sanitizeProviderErrorMessage(err?.message ?? String(err)) });
  }
});

modelsRouter.post('/:id/test', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: { message: 'Invalid id' } });
    return;
  }

  const modelRow = fetchModelRow(id);
  if (!modelRow) {
    res.status(404).json({ error: { message: `Unknown model ${id}` } });
    return;
  }

  const now = Date.now();
  for (const [modelId, testedAt] of modelTestCooldowns) {
    if (now - testedAt >= MODEL_TEST_THROTTLE_MS) modelTestCooldowns.delete(modelId);
  }
  const lastTest = modelTestCooldowns.get(id);
  if (lastTest != null) {
    const waitSec = Math.ceil((MODEL_TEST_THROTTLE_MS - (now - lastTest)) / 1000);
    res.setHeader('Retry-After', String(waitSec));
    res.status(429).json({ error: { message: `Model test is throttled. Please wait ${waitSec}s before testing again.` } });
    return;
  }
  modelTestCooldowns.set(id, now);

  // Legacy rows for non-chat platforms: explain instead of reporting a missing key.
  const platformProvider = hasProvider(modelRow.platform as Platform) ? getProvider(modelRow.platform as Platform) : undefined;
  if (platformProvider?.supportsChat === false) {
    res.json({ success: false, modelId: modelRow.model_id, latencyMs: 0,
      error: 'Platform does not support chat completions' });
    return;
  }

  // Use the same key selection, quota gates and in-flight reservations as
  // inference, pinned to this model so Test cannot silently try another one.
  const inputEstimate = 16;
  // Reasoning models spend their first tokens thinking, and OpenAI-family
  // upstreams reject max_output_tokens below 16, so a tiny cap fails live models.
  const outputLimit = 256;
  const route = routePinnedModel(id, inputEstimate + outputLimit);
  if (!route) {
    const info = diagnosePinnedModelUnavailable(id, inputEstimate + outputLimit);
    res.json({
      success: false,
      modelId: modelRow.model_id,
      latencyMs: 0,
      error: info.error,
      reason: info.reason,
      ...(info.pausedKeyCount != null ? { pausedKeyCount: info.pausedKeyCount } : {}),
      ...(info.retryAtMs != null ? { retryAtMs: info.retryAtMs } : {}),
      ...(info.allReturnSameMinute != null ? { allReturnSameMinute: info.allReturnSameMinute } : {}),
    });
    return;
  }
  const startTime = Date.now();
  try {
    const response = await withModelEgress(route.egress, () => withKeyProxy(route.proxyUrl, () => route.provider.chatCompletion(
      route.apiKey, [{ role: 'user', content: 'ping' }], route.modelId,
      { max_tokens: outputLimit, timeoutMs: providerTimeoutMs(route.platform, MODEL_TEST_TIMEOUT_MS) },
    )));
    const latencyMs = Date.now() - startTime;
    const message = response.choices?.[0]?.message;
    const outputChars = contentToString(message?.content).length + (message?.reasoning_content?.length ?? 0)
      + (message?.tool_calls ?? []).reduce((sum, call) => sum + (call.function?.arguments?.length ?? 0), 0);
    const outputTokens = response.usage?.completion_tokens ?? Math.ceil(outputChars / 4);
    const inputTokens = response.usage?.prompt_tokens ?? Math.max(0, (response.usage?.total_tokens ?? inputEstimate + outputTokens) - outputTokens);
    recordRequest(route.platform, route.modelId, route.keyId);
    recordTokens(route.platform, route.modelId, route.keyId, response.usage?.total_tokens ?? inputTokens + outputTokens);
    // Reasoning text alone still proves the model is served.
    if (!contentToString(message?.content ?? '') && !message?.reasoning_content && !message?.tool_calls?.length) {
      const error = 'Empty completion; the test output limit may be too small for this model.';
      // The upstream completed a request even though it produced no usable
      // answer. Error rows do not settle the monthly ledger automatically.
      getDb().transaction(() => {
        recordMonthlyUsage(route.keyId, response.usage?.total_tokens ?? inputTokens + outputTokens);
        if (!logRequest(route.platform, route.modelId, route.keyId, 'error', inputTokens, outputTokens,
          latencyMs, error, null, route.modelId, null, 'model-test')) {
          throw new Error('Failed to persist model test usage.');
        }
      })();
      res.json({ success: false, modelId: route.modelId, latencyMs, error });
      return;
    }
    // The request-log transaction also settles the durable monthly ledger.
    logRequest(route.platform, route.modelId, route.keyId, 'success', inputTokens, outputTokens,
      latencyMs, null, null, route.modelId, null, 'model-test');
    res.json({ success: true, modelId: route.modelId, latencyMs });
  } catch (err: unknown) {
    const latencyMs = Date.now() - startTime;
    const error = sanitizeProviderErrorMessage(err instanceof Error ? err.message : String(err));
    logRequest(route.platform, route.modelId, route.keyId, 'error', 0, 0,
      latencyMs, error, null, route.modelId, null, 'model-test', failureAttributionFor(err), extractUpstreamStatus(err));
    res.json({ success: false, modelId: route.modelId, latencyMs, error });
  } finally {
    route.release?.();
  }

});

// List all models with availability info
modelsRouter.get('/', (_req: Request, res: Response) => {
  const db = getDb();
  const activeProfileId = getActiveProfileId(db);
  // With a chain active, auto routing walks that chain's rows only
  // (profile_models): a model the chain does not hold is off for it. So the
  // flag comes from profile_models alone, as the router and GET /api/fallback
  // read it (#2375); fallback_config only orders the rows the chain lacks.
  const models = activeProfileId == null ? db.prepare(`
    SELECT m.*, fc.priority, fc.enabled as fallback_enabled,
           mo.overrides_json IS NOT NULL AS has_overrides, mo.overrides_json,
           ak.label AS key_label
    FROM models m
    LEFT JOIN fallback_config fc ON fc.model_db_id = m.id
    LEFT JOIN model_overrides mo ON mo.platform = m.platform AND mo.model_id = m.model_id
    LEFT JOIN api_keys ak ON ak.id = m.key_id
    ORDER BY COALESCE(fc.priority, m.intelligence_rank) ASC
  `).all() as any[] : db.prepare(`
    SELECT m.*, COALESCE(pm.priority, fc.priority) AS priority,
           COALESCE(pm.enabled, 0) AS fallback_enabled,
           mo.overrides_json IS NOT NULL AS has_overrides, mo.overrides_json,
           ak.label AS key_label
    FROM models m
    LEFT JOIN fallback_config fc ON fc.model_db_id = m.id
    LEFT JOIN profile_models pm ON pm.profile_id = ? AND pm.model_db_id = m.id
    LEFT JOIN model_overrides mo ON mo.platform = m.platform AND mo.model_id = m.model_id
    LEFT JOIN api_keys ak ON ak.id = m.key_id
    ORDER BY COALESCE(pm.priority, fc.priority, m.intelligence_rank) ASC
  `).all(activeProfileId) as any[];

  // Count usable keys per platform: enabled AND healthy/unknown, the key set
  // the router picks from (and GET /api/fallback counts, #456). A disabled or
  // invalid key cannot serve this model, so it adds nothing (#2375).
  const keyCounts = db.prepare(`
    SELECT platform, COUNT(*) as count
    FROM api_keys
    WHERE enabled = 1 AND status IN ('healthy', 'unknown')
    GROUP BY platform
  `).all() as { platform: string; count: number }[];

  const keyCountMap = new Map(keyCounts.map(k => [k.platform, k.count]));

  const result = models.map(m => ({
    id: m.id,
    platform: m.platform,
    modelId: m.model_id,
    displayName: m.display_name,
    intelligenceRank: m.intelligence_rank,
    speedRank: m.speed_rank,
    sizeLabel: m.size_label,
    rpmLimit: m.rpm_limit,
    rpdLimit: m.rpd_limit,
    tpmLimit: m.tpm_limit,
    tpdLimit: m.tpd_limit,
    monthlyTokenBudget: m.monthly_token_budget,
    contextWindow: m.context_window,
    enabled: m.enabled === 1,
    supportsVision: m.supports_vision === 1,
    supportsTools: m.supports_tools === 1,
    priority: m.priority,
    fallbackEnabled: m.fallback_enabled === 1,
    // Real provenance from models.source ('catalog' | 'user'). The dashboard's
    // existing vocabulary for user-added rows is 'custom', so map 1:1 here —
    // this now also flags user models on native platforms (declarative
    // config / admin adds), which the old platform/key_id heuristic missed.
    // 'discovered' (#1348) marks rows fetched from a built-in provider's own
    // /models because the catalog carries none for it.
    source: m.source === 'user' ? 'custom' : m.source === 'discovered' ? 'discovered' : 'catalog',
    keyId: m.key_id ?? null,
    keyLabel: m.key_label ?? null,
    // Endpoint identity for custom rows (#651); null for catalog models and for
    // custom rows that carry no endpoint scope.
    endpointScope: m.endpoint_scope || null,
    qualifiedModelId: qualifiedModelMemberId(m.platform, m.model_id, m.endpoint_scope),
    hasOverrides: Boolean(m.has_overrides),
    overrideFields: overriddenFieldNames(m.overrides_json),
    hasProvider: hasProvider(m.platform),
    keyCount: keyCountMap.get(m.platform) ?? 0,
  }));

  res.json(result);
});
