# DATABASE_INTEGRITY_REPORT — Phase 2 + Phase 3 (evidence-based)

No production database was accessed, migrated, or inspected with credentials.
All tests below used a disposable local PostgreSQL 16 container
(`postgres:16-alpine` on `127.0.0.1:5433`, container `freellmapi-sync-pg`)
and a throwaway test `ENCRYPTION_KEY` supplied only via the test shell environment.

## 1. Fork database architecture (verified by inspection)

- Driver: `pg ^8.23.0` pool (`server/src/db/pg.ts`); **no SQLite runtime fallback** —
  missing `DATABASE_URL`/`POSTGRES_URL`/`PG_DATABASE_URL` throws at startup
  (`server/src/db/index.ts: resolveDatabaseUrl`).
- Contract: async `Db` (`server/src/db/types.ts`) — `get/run/all/exec`, `?` placeholders
  translated to `$n`, `RETURNING id` for inserts, transaction helper with rollback + client release.
- Migrations: `server/src/db/migrate/runner.ts` + `cli.ts` (`up/down/fresh/status/create`);
  fork migrations use `async up(db)` with `information_schema.columns` introspection
  scoped to `current_schema` (e.g. latest fork migration below).
- Legacy shims (fork-only, must preserve): `server/src/db/normalize.ts`
  (boolean→BIGINT normalization), startup credential recovery, primary-key sequence repair.
- Startup path (`initDb`): connect → `normalizeLegacyBooleanColumns` → `runMigrations(conn,'up')`
  (non-dev) → `initEncryptionKey`. Dev mode without schema exits with instructions instead of silently continuing.

## 2. Fork migration state (verified, not assumed)

46 migration files in `server/src/db/migrations/`, from
`20260101_000000_legacy_baseline.ts` through
**`20261020_000001_key_last_healthy_at.ts`** (matches prior investigation).
Example latest migration adds `api_keys.last_healthy_at TEXT` idempotently via
`information_schema` check — the template PG ports must follow.

Baseline verification (fork HEAD `6ce0de17`, integration branch = same commit):

```
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5433/freellmapi npm run test:migrations
→ Test Files 1 passed (1), Tests 3 passed (3), exit 0
  (fresh up → down to baseline → up to same schema; legacy-baseline replay)
```

This proves the **current fork** migration chain round-trips on PG16. It proves
nothing about upstream's 14 missing migrations (not yet ported).

## 3. Missing migrations: upstream 60 vs fork 46 (PG port required for each)

All 14 are sync SQLite (`db.prepare/exec`, `PRAGMA table_info`, `sqlite_sequence`,
`AUTOINCREMENT`, `datetime('now')`, SQLite trigger syntax). **None may be copied
verbatim into the fork.** Port notes per migration:

| Migration | Upstream effect | PG port approach / risk |
|---|---|---|
| `20261007_000001_model_probe_status` | New table `model_probe_status` + index. Present at merge-base; **deleted in fork** during PG rewrite (`88b1cfcd`). | Additive `CREATE TABLE IF NOT EXISTS` (BIGSERIAL n/a; composite PK as upstream). Low risk. Decide explicitly whether fork wants proactive probing restored. |
| `20261028_000001_custom_media_endpoint_identity` | **Table rebuild**: recreate `media_models` with `endpoint_scope`, backfill from `api_keys.base_url` for custom platform, swap UNIQUE(platform,model_id)→(+endpoint_scope); add `requests.media_model_db_id` + backfill; `sqlite_sequence` fixup. | **Highest risk.** PG equivalent must be: add column → backfill → drop old unique → add new unique → add requests column/index/backfill. Never DROP/recreate the live table in prod. Needs duplicate-detection precondition that fails visibly. |
| `20261104_000001_cloudflare_neuron_usage` | New table `cloudflare_neuron_usage`. | Additive. Low risk. Pairs with new `cloudflare-neurons.ts` service (port together). |
| `20261105_000001_key_verification_basis` | `api_keys.verification_basis TEXT`. | Additive column. Low risk. |
| `20261111_000001_model_monthly_usage` | New table + SQLite `AFTER INSERT` trigger on `requests`. | PG needs trigger function + trigger; test incremental rollup vs backfill. Medium risk. |
| `20261111_000002_profile_routing_strategy` | `profiles.routing_strategy TEXT`. | Additive. Low risk. |
| `20261117_000001_embedding_rate_limits` | Adds columns to `embedding_models`. | Additive (inspect each column/nullability in upstream file before porting). |
| `20261117_000002_custom_embedding_input_type` | `embedding_models.input_type TEXT`. | Additive. |
| `20261118_000001_embedding_source_provenance` | `embedding_models.source TEXT NOT NULL DEFAULT 'catalog'`. | Additive with default; verify existing rows get `'catalog'`. |
| `20261124_000001_oidc_identities` | New `user_oidc_identities` table; `users.has_local_password`, `sessions.auth_source`, `sessions.reauthenticated_at_ms`. | Additive, but depends on OIDC app code + `openid-client` dep. Port schema and auth code as one reviewed unit; auth regressions are a stop-condition. |
| `20261125_000001_media_source_provenance` | `media_models.source TEXT NOT NULL DEFAULT 'catalog'`. | Additive. Note ordering interaction with `20261028` port. |
| `20261130_000001_custom_decision_format` | Upstream file adds column to `media_models`named `decision_format` (verify target table in file before porting — do not trust filename). | Additive. |
| `20261201_000001_request_attempts_pointer` | `requests.attempts_request_id INTEGER`. | Additive. |
| `20261203_000001_chain_retirement_mark` | `disabled_by_retirement` on `fallback_config`+`profile_models`, one-time backfill from `catalog_model_tombstones`, SQLite `AFTER UPDATE OF enabled` triggers clearing the mark. | PG trigger-function equivalent required; backfill must run **only** on column-add run (idempotency trap documented upstream). Medium risk; test hand-switched-off rows stay off. |

Timestamp note (mission-flagged `updated_at_ms`/`created_at` legacy issues): fork
already handles these in its ported baseline + normalizers; each ported migration
must re-check column types against the **fork's** baseline (`20260101`) rather than
upstream's SQLite baseline — schema may differ where fork changed types/defaults.

## 4. API-key & credential preservation (Phase 3)

- Algorithm identical both sides: **AES-256-GCM**, 32-byte hex key (`ENCRYPTION_KEY`),
  16-byte IV, hex authTag (`server/src/lib/crypto.ts`). Fork diff vs upstream is
  async conversion + key-file path (repo-root `.encryption-key` instead of next-to-DB),
  **not** an algorithm/key-format change. Existing ciphertext remains decryptable
  under the same `ENCRYPTION_KEY`; no re-encryption is required by an upstream sync.
- Fork-only gap vs upstream: upstream added `probeStoredSecrets(db)` boot probe
  (detect key-file/ciphertext mismatch loudly). Fork lacks it → **port candidate**
  (async version: `await db.get(...)` one-row decrypt probe). Until ported, a wrong
  key file presents as per-provider auth failures — noted, not silent-feared: prod
  currently requires `ENCRYPTION_KEY` in production, which mitigates this class.
- No production keys, hashes, or env values were read or printed in this session
  (no local `.env`/`DATABASE_URL` exists here). Preservation evidence for **prod**
  rows therefore remains an open gate requiring owner-provided read-only prod access
  or a prod-side verification script run by the owner. Local evidence: baseline
  migration roundtrip preserves schema; fork test suite contains API-key persistence
  test (`7e74e50c`) — full suite not re-run in this discovery pass (see §5).
- Rules for the port: never regenerate/replace `ENCRYPTION_KEY`; never run
  `rotate-encryption-key` as part of sync; migration tests must seed a legacy-schema
  fixture DB with encrypted rows and assert decrypt-after-upgrade (mission §2.10).

## 5. Baseline test/build state on fork HEAD

- `npm ci` exit 0. `npm audit`: 41 vulnerabilities (19 moderate, 17 high, 5 critical)
  in **baseline fork** deps — upstream #2357 dep patch should be ported/tested, `npm audit fix` must not be run blindly.
- `npm run test:migrations`: **3/3 passed** on PG16 (command in §2).
- Full `npm test`, lint, build: **not run in this discovery pass** — required before
  any integration commit is declared ready (Phase 5). No claim is made about them.

## 6. Verdict for Phase 2

Fork DB baseline: **verified healthy locally** (46 migrations round-trip on PG16).
Upstream delta: 14 SQLite migrations requiring deliberate PG ports (1 high-risk,
2 medium, rest additive/low). Migration history itself is **not irreconcilable** —
fork kept all 46 shared names/order; ports must be new forward-only files, never
edits to applied fork migrations. Production schema: **unverified** (no prod access);
do not run any ported migration against production without the §3 tests + explicit approval.
