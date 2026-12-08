# UPSTREAM_PORT_LEDGER — johan-droid/freellmapi ← tashfeenahmed/freellmapi

Branch: `upstream-sync/20261209` · Base (fork HEAD / origin/main): `6ce0de17`
Upstream HEAD: `cada613c` · Merge-base: `298a59cc` · Divergence: 67 fork / 324 upstream commits
Method: selective port (wholesale merge = NO-GO, 204 conflict files; see UPSTREAM_DISCOVERY_REPORT §2)

## 1. Ported (this integration)

| # | Commit | Upstream origin | Scope | Notes |
|---|--------|-----------------|-------|-------|
| P1a | `dc49a830` | #2357 (deps only) + #1750 (CVE-2026-84375) + #1749 (CVE-2026-90711) | `js-yaml` 4.3.3, `proxy-addr` 2.0.8, `sharp` ^0.35.5, `multer` ^2.5.0, `undici` ^6.29.1, `compression` ^1.8.2, `cross-spawn` ^7.1.0 (package.json ×4 + lockfile) | Alpine Docker rewrite **excluded** (see §2) |
| P1b | `3653e2e1` | #1926 `a5c49a82` | url-guard fail-closed + `allowUnresolved`, `recordReauthFailure`/`clearReauthFailures`/`passesReauth`, reveal 60/min limiter, `fetchImageChecked` (≤3 redirects + content-length cap), rerank via `proxyFetch` | Lease-backstop floor **excluded** (see §2) |
| P2 | `88b36de6` | crypto boot probe | async `probeStoredSecrets(db)` + `initDb` wiring + `isKeyStoreDecryptable()` | 10/10 crypto tests |
| P3 | `9120638d` | 14 upstream migrations (60 vs 46) | PG-native forward-only ports, registered in `defaults.ts`; roundtrip expectations → 60 | verified fresh + populated upgrade + triggers + idempotent re-run on PG16 |
| P4 | — | remaining upstream | **not ported this pass** (see §3) | — |

### P3 migration detail

| Upstream migration | PG port form |
|---|---|
| `20261007_000001_model_probe_status` | `CREATE TABLE` (PK 4-col) |
| `20261028_000001_custom_media_endpoint_identity` | add-column + backfill from custom key base_url + **duplicate precondition** + unique-constraint swap + `requests.media_model_db_id` backfill — *never a table rebuild*; one transaction, guarded re-run |
| `20261104_000001_cloudflare_neuron_usage` | `CREATE TABLE` (REAL→DOUBLE PRECISION, INTEGER→BIGINT) |
| `20261105_000001_key_verification_basis` | add-column (guarded) |
| `20261111_000001_model_monthly_usage` | table + shape-guarded backfill (`created_at ~ 'YYYY-MM-'`) + PG trigger function |
| `20261111_000002_profile_routing_strategy` | add-column (guarded) |
| `20261117_000001_embedding_rate_limits` | 4 add-columns (guarded) |
| `20261117_000002_custom_embedding_input_type` | add-column (guarded) |
| `20261118_000001_embedding_source_provenance` | add-column + heuristic + `catalog_applied_json` backfill (corrupt-catalog tolerant) |
| `20261124_000001_oidc_identities` | table + index + `users.has_local_password`, `sessions.auth_source/reauthenticated_at_ms` (schema only — OIDC app code NOT ported, see §3) |
| `20261125_000001_media_source_provenance` | add-column + per-modality backfill |
| `20261130_000001_custom_decision_format` | add-column (guarded) |
| `20261201_000001_request_attempts_pointer` | add-column (guarded, no FK/index per upstream retention reasoning) |
| `20261203_000001_chain_retirement_mark` | add-column + **one-time** backfill (only on the adding run) + 2 PG trigger functions clearing the mark |

## 2. Deliberately excluded (with reason)

| Item | Reason |
|---|---|
| #2357 Alpine Docker rewrite + `better-sqlite3` build check | PG fork has no `better-sqlite3`; fork keeps Debian image (DATABASE_INTEGRITY_REPORT). **Only dependency bumps ported.** |
| #1926 lease-backstop floor | Fork uses fixed `LEASE_MAX_AGE_MS` model, no backstop logic. |
| `20261028` upstream table-rebuild form | Data-destructive pattern in PG; replaced with add-column + precondition + constraint swap. |
| 46 historical migrations | Never rewritten — forward-only additions only. |

## 3. Not ported this pass (backlog)

- **All DB-backed upstream services/routes** (sync SQLite API): routing/cooldown, provider-status, streaming tool-call fixes, backup atomicity, catalog export preservation — each needs sync→async conversion at the shared `Db` boundary (DISCOVERY §4.5). ~300 upstream commits.
- **OIDC application code** (`services/oidc.ts`, `openid-client`): migration schema ported only; app code + dependency not ported.
- **New providers/media routes** (Munito, VoidAI, MegaNova BYOK, STT.ai/Puter, Apify, HF Spaces, AI Horde, Cloudflare neuron service code): no DB writes, candidate for later near-verbatim port with conflict review.
- **Dependency majors**: `zod ^3→^4` (breaking; `npm audit` still flags zod <4.6.6), `vitest ^3→^5`, `openid-client ^6`. Upstream is on zod 4; fork code written against zod 3 → isolated upgrade required.
- **Auth change #2295** (no setup code from local-only Docker host): requires fork-auth compatibility review before porting.
- **Client/CLI/docs fixes**, playground reasoning controls, Dyad agent setup, bare-`/v1` POST handling: non-DB candidates for a later pass.
- **Upstream deletions** (`client/dev/mockApi.ts`, `client/src/components/ui/separator.tsx`): still present in fork; not deleted.

## 4. Fork features preserved (must not regress)

Async PostgreSQL architecture (pool, `PgDb`, placeholder translation, `db/normalize.ts`, sequence repair), `key_last_healthy_at`, cascade-delete/duplicate-key fixes, IteraCompute + Onomeo providers, async graceful shutdown + `/api/ready`, PG CI service, legacy boolean→BIGINT normalization, credential recovery isolation.
