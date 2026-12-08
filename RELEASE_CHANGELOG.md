# RELEASE_CHANGELOG — upstream sync integration (fork `main` pending)

Integration branch: `upstream-sync/20261209` (base `6ce0de17` = origin/main)
Upstream: `tashfeenahmed/freellmapi` @ `cada613c` · merge-base `298a59cc`
Scope: selective port of compatible upstream improvements. No wholesale merge (204 conflict files).
Production: untouched — no deploy, no production migration, no env/secret change.

## Added

- **Security dependency bumps** (upstream #2357 deps only): `js-yaml` 4.3.3, `proxy-addr` 2.0.8
  (CVE-2026-84375 / CVE-2026-90711), `sharp` ^0.35.5, `multer` ^2.5.0, `undici` ^6.29.1,
  `compression` ^1.8.2, `cross-spawn` ^7.1.0.
- **Fail-closed URL guard & fetch hardening** (upstream #1926, async PG adaptation):
  `allowUnresolved` escape hatch at 3 save-time sites, reauth failure tracking
  (`recordReauthFailure` / `clearReauthFailures` / `passesReauth`), reveal endpoint
  60/min limiter, `fetchImageChecked` (max 3 redirects + content-length cap),
  rerank fetches routed through the proxy-aware fetch.
- **Boot-time key probe** `probeStoredSecrets()` (async): verifies the loaded
  `ENCRYPTION_KEY` can decrypt stored `api_keys` rows; one accurate diagnosis instead of
  per-provider GCM failures. Exposed via `isKeyStoreDecryptable()`.
- **14 forward-only PostgreSQL migrations** bringing the fork to parity with upstream's
  60: `model_probe_status`, custom media endpoint identity (add-column + backfill +
  duplicate precondition + unique-constraint swap — no table rebuild),
  `cloudflare_neuron_usage`, `verification_basis`, `model_monthly_usage` (PG trigger),
  `routing_strategy`, embedding rate limits / `input_type` / source provenance,
  OIDC identities (schema), media source provenance, custom `decision_format`,
  request attempts pointer, chain retirement marks (PG triggers).

## Changed

- Migration registry (`defaults.ts`) and roundtrip expectations: 46 → 60 migrations.
- Rerank tests updated for the proxy-aware fetch path.

## Excluded (see UPSTREAM_PORT_LEDGER.md §2)

- #2357 Alpine Docker rewrite + `better-sqlite3` build check (fork is Debian + PG).
- #1926 lease-backstop floor (fork uses fixed `LEASE_MAX_AGE_MS`).
- All sync-SQLite DB services/routes, OIDC application code, new providers,
  and dependency majors (`zod` 4, `vitest` 5, `openid-client`) — backlog.

## Verification

- `npm run test:migrations` (PG16): fresh up → down-to-baseline → up, 60 migrations.
- Populated 46→60 upgrade on PG16: seeded rows preserved, backfills
  (`endpoint_scope`, `source`, `media_model_db_id`, monthly rollup) correct,
  triggers fire, re-run is a no-op.
- `npm run lint` → exit 0. `npm run build` → exit 0.
- Full test suites: see FINAL_ACCEPTANCE_REPORT §12–13.
