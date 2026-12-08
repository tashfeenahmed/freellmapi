# UPSTREAM_DISCOVERY_REPORT — Phase 0 + Phase 1 (evidence-based)

Date of inspection: 2026-12-09 (local clock). No merge, push, deploy, or
production migration was performed during discovery.

## 1. Repository state (Phase 0)

| Item | Observed value |
|---|---|
| Working directory | `/home/ashutoshsahoo/Downloads/freellmapi` |
| Current branch at start | `main`, clean working tree (no staged/untracked changes) |
| Fork HEAD (`main`, `origin/main`) | `6ce0de17215f7954b928626f5e35d738acf9835b` |
| `origin` | `https://github.com/johan-droid/freellmapi.git` (fetch = push, no pushurl override) |
| Fork verification | `git-fork-guard --audit`: exit 0, `johan-droid/freellmapi` verified as fork of `tashfeenahmed/freellmapi`; authenticated gh user `johan-droid`; HEAD vs `origin/main` ahead 0 / behind 0. One non-blocking WARN: `push.default` unset. |
| `upstream` remote | **Was not configured.** Added fetch-only config for `https://github.com/tashfeenahmed/freellmapi.git` and fetched (`git fetch upstream --prune`). No push URL for upstream; never push to it. |
| Upstream HEAD | `cada613cc1fcf62ac5d00f21487ef8d8cdd1d593` |
| Merge base (`HEAD` ∩ `upstream/main`) | `298a59cc4258a2efee3ad6121568a365ce14a966` |
| Divergence | Fork-only: **67 commits**; upstream-only: **324 commits**. Neither is ancestor of the other. |
| Local branches | `main`; remote: `origin/main`, `origin/fork`, `origin/forked`, `origin/modernize/legacy-web-patterns`, `origin/restore/upstream-baseline-03eb4089` |
| Recovery checkpoint | Branch `upstream-sync/20261209` created at fork HEAD `6ce0de17`. `main` untouched. Integration work must happen only on this branch. |
| Runtime | Node `v24.22.1`, npm `12.2.3` locally; `engines: >=20.18.0 <25.0.0`. npm workspaces: `shared`, `server`, `client`, `cli` (+ `desktop`). Lockfile present (`package-lock.json`). `npm ci` on fork HEAD: exit 0 (823 packages; audit reported 19 moderate / 17 high / 5 critical in baseline — see DATABASE_INTEGRITY_REPORT §5). |
| Local env files | No `.env` present locally. `.env.example` key names only were inspected; no secret values exist in this workspace to leak. |
| Deployment config in repo | No `render.yaml`. `Dockerfile` (node:20-bookworm-slim build stages, `CMD ["node","server/dist/index.js"]`, healthcheck `GET /api/ping`), `docker-compose.yml`, `docker-entrypoint.sh`. Render service config therefore lives in the Render dashboard, not the repo — Phase 6 cannot audit dashboard-only settings from git alone. |

## 2. Trial merge evidence (why a blind merge is NO-GO)

On `upstream-sync/20261209`, a trial `git merge --no-commit --no-ff upstream/main` was run and then **aborted** (`git merge --abort`; working tree verified clean at `6ce0de17` afterwards). No `git reset --hard` was used.

- Total upstream diff vs merge-base: **885 files** (346 added, 536 modified, 3 deleted).
- Files changed on **both** sides since merge-base: **309**.
- Files with actual textual conflicts in trial merge: **204** (196 UU + related), spanning server routes/services/providers/tests, client i18n (60 locale files), CLI, desktop, docs, CI, `package-lock.json`, and `server/src/db/migrations/20260101_000000_legacy_baseline.ts`.

Root cause of most conflicts is architectural, not textual noise: the fork rewrote the
database layer to async PostgreSQL (`pg` pool, `await db.get/run/all`, `RETURNING id`,
`$n` placeholders internally, `information_schema` introspection), while upstream
remains synchronous SQLite (`better-sqlite3`, `db.prepare(...).get()`, `PRAGMA`,
`AUTOINCREMENT`, `datetime('now')`). Almost every upstream feature commit since
`298a59cc` touches DB-backed code, so each must be **ported** to the async PG idiom,
not merged textually. This is the same porting work the previous reconciliation
(`UPSTREAM_RECONCILIATION_AND_POSTGRESQL_MIGRATION_REPORT.md`, `POSTGRESQL_PERSISTENCE_AND_RENDER_HARDENING_REPORT.md`)
performed against baseline `298a59cc`.

## 3. Phase 1 audit — upstream changes since merge-base (summary)

Full lists: `git diff --name-status 298a59cc..upstream/main` (885 files);
both-changed subset (309) enumerated in the investigation transcript.

### A. New upstream functionality (selected, by commit subject)
- OIDC identity linking (`openid-client` dep, `services/oidc.ts`, migration `20261124_000001_oidc_identities`).
- New/changed providers & media routes: Munito, VoidAI, MegaNova BYOK, STT.ai/Puter transcription, Apify media/embeddings, Hugging Face Spaces, AI Horde media, Cloudflare neuron usage accounting (`services/cloudflare-neurons.ts`, migration `20261104_000001`).
- Embeddings: client `input_type`, embedding rate limits, source provenance (migrations `20261117_*`, `20261118_*`).
- Routing/retirement: profile routing strategy, chain retirement marks with SQLite triggers (migrations `20261111_000002`, `20261203_000001`), model monthly usage rollup trigger (`20261111_000001`), key verification basis (`20261105_000001`), request attempts pointer (`20261201_000001`).
- Media endpoint identity rebuild (`20261028_000001`), media/embedding source provenance, custom decision format (`20261125_000001`, `20261130_000001`).
- Playground reasoning controls, Dyad agent setup, bare-`/v1` POST handling, tool-call streaming fixes, catalog capability export preservation.

### B. Bug fixes (selected)
Numerous routing/cooldown, streaming tool-call, provider-status, compression/dedup,
backup atomicity, and client/CLI fixes (324 commits total; subjects in
`git log --oneline 298a59cc..upstream/main`).

### C. Security fixes (must be prioritized in any port)
- `84a553d5` Patch dependencies and harden the Docker image (Alpine base) (#2357)
- `a5c49a82` fix(security): fail-closed URL guard, checked rerank/Gemini image fetches, reveal throttle (#1926)
- `73e3f058` fix: CVE-2026-84375 (#1750); `a5f722c4` fix: CVE-2026-90711 (#1749)
- `9d4*`/`9d9ef767`-era auth changes, e.g. no setup code from local-only Docker host (#2295) — **requires fork-auth compatibility review before porting**.
- Upstream missing-from-fork hardening in crypto: `probeStoredSecrets()` boot probe (fork `server/src/lib/crypto.ts` lacks it; see DATABASE_INTEGRITY_REPORT §4).

### D. Database modifications
13 new migrations since merge-base + 1 migration present at merge-base but deleted
in the fork's PG rewrite = **14 migrations upstream has that the fork lacks**
(60 upstream vs 46 fork). Detailed per-migration PG-port analysis in
`DATABASE_INTEGRITY_REPORT.md`. Only `20260101_000000_legacy_baseline.ts` exists on
both sides with divergent (already-ported) content — historical migrations must not
be rewritten; new PG-port migrations must be forward-only additions.

### E. Breaking / incompatible changes
- Dependency majors: `zod ^3.24.4 → ^4.6.7`, `vitest ^3.1.3 → ^5.0.5`, new `openid-client ^6.9.1`; Docker base change in #2357. Each needs isolated verification (fork code was written against zod 3 / vitest 3).
- Upstream deletions: `.claude/settings.local.json` (fork also lacks? tracked-file hygiene), `client/dev/mockApi.ts`, `client/src/components/ui/separator.tsx` (both still present in fork).

### F. Incompatible with fork as-is
All upstream DB-touching code (sync SQLite API). Non-DB upstream additions
(pure providers without DB calls, client UI, CLI, docs) are the only candidates for
near-verbatim integration, and even those need conflict review (204 conflict files).

### G. Independent fork features (must preserve)
PostgreSQL-only async architecture (pool, `PgDb`, placeholder translation, legacy
normalizers in `server/src/db/normalize.ts`, sequence repair), `key_last_healthy_at`
observability, cascade-delete/duplicate-key fixes (`32f988c7`), IteraCompute +
Onomeo providers, async graceful shutdown + `/api/ready` probe, PG CI service,
legacy boolean→BIGINT normalization, credential recovery isolation.

### H. Removed/renamed upstream
See §E deletions; no public API route removals were identified in subjects, but a
route-by-route diff is required before porting (Phase 4 task).

## 4. Integration strategy (recommended, per-mission incremental order)

1. **Do not merge `upstream/main` wholesale.** Work on `upstream-sync/20261209` in small reversible commits.
2. Port the 14 missing migrations to forward-only PG migrations first (additive; `20261028` via column-add + backfill + constraint swap, never table-drop rebuild in PG). Test fresh + upgrade + re-run against local PG16 (see DATABASE_INTEGRITY_REPORT).
3. Port security fixes (C) individually with regression tests.
4. Port non-DB upstream files subsystem-by-subsystem (providers → client → cli → docs), running that subsystem's tests each time.
5. Port DB-backed services/routes last, one service at a time, converting sync→async at the shared `Db` boundary (root-cause location), never by adding sync shims.
6. Dependency upgrades (zod 4, vitest 5, openid-client) as isolated, separately-tested commits.
7. Full test/build/lint/CI parity, then Phase 6/7 production gates. **No deploy without explicit approval.**

## 5. Phase 6 spot-check (read-only, no secrets)

- `GET https://freellmapi-uqzq.onrender.com/api/ping` → 200 `{"status":"ok",...}` (after one initial timeout, likely cold start).
- `GET https://freellmapi-uqzq.onrender.com/api/ready` → 200 `{"status":"ready","database":"connected",...}`.
- Conclusion: current fork deployment is alive and DB-connected. Nothing was changed in production.
- Unverified: Render dashboard build/start commands, env var names/values, PG TLS settings, prod schema version — no local `DATABASE_URL`/Render access in this workspace. These gates remain **open** (see FINAL_ACCEPTANCE_REPORT).
