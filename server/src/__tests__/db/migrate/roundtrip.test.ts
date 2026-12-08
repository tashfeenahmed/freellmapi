import { describe, expect, it } from 'vitest';
import type { Db } from '../../../db/types.js';
import { closeDb, connectDb } from '../../../db/index.js';
import { getMigrationStatuses, runMigrations } from '../../../db/migrate/runner.js';
import { up as runLegacyBaseline } from '../../../db/migrations/20260101_000000_legacy_baseline.js';
import { createEmptyTestDb } from '../../helpers/test-db.js';

const LEGACY_BASELINE_FILENAME = '20260101_000000_legacy_baseline.ts';
const CUSTOM_PROVIDER_MODALITIES_FILENAME = '20260627_000001_custom_provider_modalities.ts';
const CATALOG_MODEL_STATE_FILENAME = '20260627_000002_catalog_model_state.ts';
const REQUEST_AGGREGATES_FILENAME = '20260628_120000_request_aggregates.ts';
const GITHUB_GPT41_CONTEXT_FILENAME = '20260630_000001_github_gpt41_context.ts';
const REQUEST_CLIENT_INFO_FILENAME = '20260706_000001_request_client_info.ts';
const CUSTOM_MODEL_TOOL_SUPPORT_FILENAME = '20260706_000002_custom_model_tool_support.ts';
const PROFILE_CHAIN_BACKFILL_FILENAME = '20260714_000001_profile_chain_backfill.ts';
const KEY_HEALTH_ERROR_FILENAME = '20260720_000001_key_health_error.ts';
const COOLDOWN_PROBE_PROVENANCE_FILENAME = '20260726_000001_cooldown_probe_provenance.ts';
const REQUEST_ATTEMPTS_FILENAME = '20260726_000002_request_attempts.ts';
const MODEL_SOURCE_PROVENANCE_FILENAME = '20260726_000003_model_source_provenance.ts';
const MEDIA_MODEL_META_FILENAME = '20260726_000004_media_model_meta.ts';
const REQUEST_SERVED_MODEL_FILENAME = '20260726_000005_request_served_model.ts';
const ATTEMPT_ERROR_SUMMARY_FILENAME = '20260726_000006_attempt_error_summary.ts';
const AGENT_COMPATIBILITY_FILENAME = '20260727_000001_agent_compatibility.ts';
const TOMBSTONE_PROVENANCE_FILENAME = '20260728_000001_tombstone_provenance.ts';
const CUSTOM_MODEL_ENDPOINT_IDENTITY_FILENAME = '20260729_000001_custom_model_endpoint_identity.ts';
const CUSTOM_ENDPOINT_HOST_LABELS_FILENAME = '20260802_000001_custom_endpoint_host_labels.ts';
const KEY_MODEL_SCOPE_FILENAME = '20260805_000001_key_model_scope.ts';
const CLIENT_PROFILES_FILENAME = '20260805_000002_client_profiles.ts';
const API_KEY_PROXY_FILENAME = '20260810_000001_api_key_proxy.ts';
const PLAYGROUND_CONVERSATIONS_FILENAME = '20260820_000001_playground_conversations.ts';
const CUSTOM_MODEL_TOMBSTONES_FILENAME = '20260819_000001_custom_model_tombstones.ts';
const SERVER_LOGS_FILENAME = '20260823_000001_server_logs.ts';
const BACKUPS_TABLE_FILENAME = '20260823_000002_backups_table.ts';
const ATTEMPT_KEY_LABEL_FILENAME = '20260823_000003_attempt_key_label.ts';
const PROFILE_AUTO_INCLUDE_FILENAME = '20260823_000004_profile_auto_include.ts';
const IDEMPOTENCY_CLAIMS_FILENAME = '20260901_000001_idempotency_claims.ts';
const QUOTA_OBSERVATION_LOOKUP_FILENAME = '20260901_000002_quota_observation_lookup.ts';
const REQUEST_CALLER_FILENAME = '20260901_000003_request_caller.ts';
const ANALYTICS_LATENCY_PERCENTILE_INDEX_FILENAME = '20260902_000001_analytics_latency_percentile_index.ts';
const MCP_ENABLED_DEFAULT_FILENAME = '20260903_000001_mcp_enabled_default.ts';
const RESPONSE_CACHE_FILENAME = '20260903_000002_response_cache.ts';
const KEY_MONTHLY_BUDGET_FILENAME = '20260904_000001_key_monthly_budget.ts';
const REQUEST_MODEL_ATTRIBUTION_FILENAME = '20260913_000001_request_model_attribution.ts';
const KEY_MONTHLY_USAGE_FILENAME = '20260914_000001_key_monthly_usage.ts';
const QUOTA_SNAPSHOT_FRESHNESS_FILENAME = '20260915_000001_quota_snapshot_freshness.ts';
const CUSTOM_ENDPOINT_GROUP_LABEL_FILENAME = '20260930_000001_custom_endpoint_group_label.ts';
const SEARCH_ENGINES_FILENAME = '20261013_000001_search_engines.ts';
const DECISION_REQUESTS_FILENAME = '20261016_000001_decision_requests.ts';
const LLMTR_REENABLE_KEYS_FILENAME = '20261017_000001_llmtr_reenable_keys.ts';
const REMOVE_GITHUB_PROVIDER_FILENAME = '20261017_000002_remove_github_provider.ts';
const REQUEST_FAILURE_ATTRIBUTION_FILENAME = '20261017_233153_request_failure_attribution.ts';
const REMOVE_AURAY_PROVIDER_FILENAME = '20261019_000001_remove_auray_provider.ts';
const KEY_LAST_HEALTHY_AT_FILENAME = '20261020_000001_key_last_healthy_at.ts';
const MODEL_PROBE_STATUS_FILENAME = '20261007_000001_model_probe_status.ts';
const CUSTOM_MEDIA_ENDPOINT_IDENTITY_FILENAME = '20261028_000001_custom_media_endpoint_identity.ts';
const CLOUDFLARE_NEURON_USAGE_FILENAME = '20261104_000001_cloudflare_neuron_usage.ts';
const KEY_VERIFICATION_BASIS_FILENAME = '20261105_000001_key_verification_basis.ts';
const MODEL_MONTHLY_USAGE_FILENAME = '20261111_000001_model_monthly_usage.ts';
const PROFILE_ROUTING_STRATEGY_FILENAME = '20261111_000002_profile_routing_strategy.ts';
const EMBEDDING_RATE_LIMITS_FILENAME = '20261117_000001_embedding_rate_limits.ts';
const CUSTOM_EMBEDDING_INPUT_TYPE_FILENAME = '20261117_000002_custom_embedding_input_type.ts';
const EMBEDDING_SOURCE_PROVENANCE_FILENAME = '20261118_000001_embedding_source_provenance.ts';
const OIDC_IDENTITIES_FILENAME = '20261124_000001_oidc_identities.ts';
const MEDIA_SOURCE_PROVENANCE_FILENAME = '20261125_000001_media_source_provenance.ts';
const CUSTOM_DECISION_FORMAT_FILENAME = '20261130_000001_custom_decision_format.ts';
const REQUEST_ATTEMPTS_POINTER_FILENAME = '20261201_000001_request_attempts_pointer.ts';
const CHAIN_RETIREMENT_MARK_FILENAME = '20261203_000001_chain_retirement_mark.ts';

// PG: every case runs on an EMPTY scratch database (the old throwaway
// `new Database(':memory:')` equivalent). The schema snapshot is taken from
// the PG catalogs (columns + indexes + constraints) instead of sqlite_master.

interface DatabaseSnapshot {
  schema: unknown[];
  rows: Record<string, unknown[]>;
}

describe('migration round trip', () => {
  it('connectDb opens a connection without applying migrations', async () => {
    const scratch = await createEmptyTestDb();
    // connectDb installs the process-global connection; closeDb clears it so
    // the rest of this file keeps using its own scratch databases.
    const db = await connectDb(scratch.url);

    try {
      expect(await hasTable(db, 'models')).toBe(false);
      expect(await hasTable(db, 'migrations')).toBe(false);
    } finally {
      await closeDb();
      await scratch.cleanup();
    }
  });

  it('runs the legacy baseline against existing legacy DBs so rebased legacy changes apply', async () => {
    const { db, cleanup } = await createEmptyTestDb();

    try {
      await runLegacyBaseline(db);
      (await db.run(`
        UPDATE models
           SET enabled = 1
         WHERE platform = 'opencode'
           AND model_id IN ('nemotron-3-super-free', 'minimax-m3-free')
      `));

      expect(await getEnabledZenDeadPromoCount(db)).toBe(2);

      await runMigrations(db, 'up');

      expect(await getEnabledZenDeadPromoCount(db)).toBe(0);
      expect(await getAppliedMigrationNames(db)).toEqual([
        LEGACY_BASELINE_FILENAME,
        CUSTOM_PROVIDER_MODALITIES_FILENAME,
        CATALOG_MODEL_STATE_FILENAME,
        REQUEST_AGGREGATES_FILENAME,
        GITHUB_GPT41_CONTEXT_FILENAME,
        REQUEST_CLIENT_INFO_FILENAME,
        CUSTOM_MODEL_TOOL_SUPPORT_FILENAME,
        PROFILE_CHAIN_BACKFILL_FILENAME,
        KEY_HEALTH_ERROR_FILENAME,
        COOLDOWN_PROBE_PROVENANCE_FILENAME,
        REQUEST_ATTEMPTS_FILENAME,
        MODEL_SOURCE_PROVENANCE_FILENAME,
        MEDIA_MODEL_META_FILENAME,
        REQUEST_SERVED_MODEL_FILENAME,
        ATTEMPT_ERROR_SUMMARY_FILENAME,
        AGENT_COMPATIBILITY_FILENAME,
        TOMBSTONE_PROVENANCE_FILENAME,
        CUSTOM_MODEL_ENDPOINT_IDENTITY_FILENAME,
        CUSTOM_ENDPOINT_HOST_LABELS_FILENAME,
        KEY_MODEL_SCOPE_FILENAME,
        CLIENT_PROFILES_FILENAME,
        API_KEY_PROXY_FILENAME,
        CUSTOM_MODEL_TOMBSTONES_FILENAME,
        PLAYGROUND_CONVERSATIONS_FILENAME,
        SERVER_LOGS_FILENAME,
        BACKUPS_TABLE_FILENAME,
        ATTEMPT_KEY_LABEL_FILENAME,
        PROFILE_AUTO_INCLUDE_FILENAME,
        IDEMPOTENCY_CLAIMS_FILENAME,
        QUOTA_OBSERVATION_LOOKUP_FILENAME,
        REQUEST_CALLER_FILENAME,
        ANALYTICS_LATENCY_PERCENTILE_INDEX_FILENAME,
        MCP_ENABLED_DEFAULT_FILENAME,
        RESPONSE_CACHE_FILENAME,
        KEY_MONTHLY_BUDGET_FILENAME,
        REQUEST_MODEL_ATTRIBUTION_FILENAME,
        KEY_MONTHLY_USAGE_FILENAME,
        QUOTA_SNAPSHOT_FRESHNESS_FILENAME,
        CUSTOM_ENDPOINT_GROUP_LABEL_FILENAME,
        SEARCH_ENGINES_FILENAME,
        DECISION_REQUESTS_FILENAME,
        LLMTR_REENABLE_KEYS_FILENAME,
        REMOVE_GITHUB_PROVIDER_FILENAME,
        REQUEST_FAILURE_ATTRIBUTION_FILENAME,
        REMOVE_AURAY_PROVIDER_FILENAME,
        KEY_LAST_HEALTHY_AT_FILENAME,
        MODEL_PROBE_STATUS_FILENAME,
        CUSTOM_MEDIA_ENDPOINT_IDENTITY_FILENAME,
        CLOUDFLARE_NEURON_USAGE_FILENAME,
        KEY_VERIFICATION_BASIS_FILENAME,
        MODEL_MONTHLY_USAGE_FILENAME,
        PROFILE_ROUTING_STRATEGY_FILENAME,
        EMBEDDING_RATE_LIMITS_FILENAME,
        CUSTOM_EMBEDDING_INPUT_TYPE_FILENAME,
        EMBEDDING_SOURCE_PROVENANCE_FILENAME,
        OIDC_IDENTITIES_FILENAME,
        MEDIA_SOURCE_PROVENANCE_FILENAME,
        CUSTOM_DECISION_FORMAT_FILENAME,
        REQUEST_ATTEMPTS_POINTER_FILENAME,
        CHAIN_RETIREMENT_MARK_FILENAME,
      ]);
    } finally {
      await cleanup();
    }
  });

  it('runs all migrations up, down to baseline, then up to the same schema', async () => {
    const { db, cleanup } = await createEmptyTestDb();

    try {
      await runMigrations(db, 'up');
      expect(await getPendingMigrationNames(db)).toEqual([]);

      // The catalog seed has no custom models, so the custom-model tool-support
      // backfill only alters state once a user endpoint exists. Seed one (in its
      // post-migration state, tools = 1) so the round trip actually exercises
      // that migration's down (tools -> 0) and up (tools -> 1).
      (await db.run(`
        INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, supports_tools, supports_vision, enabled, source)
        VALUES ('custom', 'roundtrip-custom', 'Roundtrip Custom', 50, 50, 1, 0, 1, 'user') RETURNING id`));

      // Same reasoning for the endpoint-label rename (#704): it only touches
      // custom api_keys rows, so seed one in its post-migration state (labelled
      // with its host) for the down (host -> 'Custom') and up to exercise.
      (await db.run(`
        INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, base_url)
        VALUES ('custom', '127.0.0.1:11434', 'x', 'x', 'x', 'http://127.0.0.1:11434/v1') RETURNING id`));

      // Same again for the /mcp lifecycle seed (#925): it reads api_keys, and
      // with the key above present its post-migration state is enabled ('1').
      // The first up ran against an empty api_keys and wrote '0', so pin the
      // post-seed value here for down (row removed) and up (row rewritten) to
      // round trip.
      (await db.run(`
        INSERT INTO settings (key, value) VALUES ('enable_mcp', '1')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `));

      const fullState = await snapshotAppState(db);
      await runDownToBaseline(db);

      expect(await getAppliedMigrationNames(db)).toEqual([LEGACY_BASELINE_FILENAME]);

      await runMigrations(db, 'up');
      expect(await getPendingMigrationNames(db)).toEqual([]);
      expect(await snapshotAppState(db)).toEqual(fullState);
    } finally {
      await cleanup();
    }
  }, 120_000); // 47 down-steps, each snapshotting every table
});

async function runDownToBaseline(db: Db): Promise<void> {
  while ((await getAppliedMigrationNames(db)).length > 1) {
    const migrationName = await getLatestAppliedMigrationName(db);
    const before = await snapshotAppState(db);

    await runMigrations(db, 'down');

    expect(await snapshotAppState(db), `${migrationName} down() must alter app DB state or throw irreversible`)
      .not.toEqual(before);
  }
}

async function getLatestAppliedMigrationName(db: Db): Promise<string> {
  const row = (await db.get(`
    SELECT filename
      FROM migrations
     ORDER BY id DESC
     LIMIT 1
  `)) as { filename: string } | undefined;

  if (!row) throw new Error('No applied migrations found');
  return row.filename;
}

async function getAppliedMigrationNames(db: Db): Promise<string[]> {
  return (await getMigrationStatuses(db))
    .filter(status => status.status === 'applied')
    .map(status => status.filename);
}

async function getPendingMigrationNames(db: Db): Promise<string[]> {
  return (await getMigrationStatuses(db))
    .filter(status => status.status === 'pending')
    .map(status => status.filename);
}

async function getEnabledZenDeadPromoCount(db: Db): Promise<number> {
  const row = (await db.get(`
    SELECT COUNT(*) AS count
      FROM models
     WHERE platform = 'opencode'
       AND model_id IN ('nemotron-3-super-free', 'minimax-m3-free')
       AND enabled = 1
  `)) as { count: number };

  return row.count;
}

/**
 * Schema snapshot from the PG catalogs: every column (type, nullability,
 * identity, default), every index, every constraint. Triggers are omitted —
 * the app creates none.
 */
async function snapshotSchema(db: Db): Promise<unknown[]> {
  const columns = (await db.all(`
    SELECT table_name, column_name, data_type,
           COALESCE(column_default, '') AS column_default,
           is_nullable, is_identity, COALESCE(identity_generation, '') AS identity_generation
      FROM information_schema.columns
     WHERE table_schema = 'public'
     ORDER BY table_name, ordinal_position
  `));
  const indexes = (await db.all(`
    SELECT tablename, indexname, indexdef
      FROM pg_indexes
     WHERE schemaname = 'public'
     ORDER BY tablename, indexname
  `));
  const constraints = (await db.all(`
    SELECT conrelid::regclass::text AS table_name, conname, pg_get_constraintdef(oid) AS def
      FROM pg_constraint
     WHERE connamespace = 'public'::regnamespace
     ORDER BY 1, conname
  `));
  return [...columns, ...indexes, ...constraints];
}

async function snapshotAppState(db: Db): Promise<DatabaseSnapshot> {
  const tableNames = await getAppTableNames(db);
  const rows: Record<string, unknown[]> = {};

  for (const tableName of tableNames) {
    rows[tableName] = await snapshotTableRows(db, tableName);
  }

  return {
    schema: await snapshotSchema(db),
    rows,
  };
}

async function getAppTableNames(db: Db): Promise<string[]> {
  const rows = (await db.all(`
    SELECT table_name
      FROM information_schema.tables
     WHERE table_schema = 'public'
       AND table_type = 'BASE TABLE'
       AND table_name <> 'migrations'
     ORDER BY table_name
  `)) as { table_name: string }[];

  return rows.map(row => row.table_name);
}

async function snapshotTableRows(db: Db, tableName: string): Promise<unknown[]> {
  const columns = (await db.all(
    'SELECT column_name FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position',
    ['public', tableName],
  )) as { column_name: string }[];
  const orderBy = columns.map(column => quoteIdentifier(column.column_name)).join(', ');

  return (await db.all(`
    SELECT *
      FROM ${quoteIdentifier(tableName)}
     ORDER BY ${orderBy}
  `)) as unknown[];
}

async function hasTable(db: Db, tableName: string): Promise<boolean> {
  const row = (await db.get('SELECT to_regclass(?) AS reg', [tableName])) as { reg: string | null };
  return row.reg !== null;
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}
