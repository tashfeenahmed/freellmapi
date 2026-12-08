# SECURITY_PARITY_REPORT.md

Date: 2026-12-09
Branch: `upstream-sync/20261209`

## 1. Upstream Security Fixes Verified

| Item | Upstream Ref | Fork Commit | Status | Notes |
|---|---|---|---|---|
| PR #2357 (dependency bumps) | `84a553d5` | `dc49a830` | INTEGRATED | `sharp`, `multer`, `undici`, `compression`, `cross-spawn` bumped |
| PR #2357 (Dockerfile Alpine base) | `84a553d5` | — | INTENTIONALLY EXCLUDED | Fork uses PostgreSQL (`pg`), not `better-sqlite3`; existing `bookworm-slim` Dockerfile preserved |
| PR #1926 (fail-closed URL guard, reveal throttle, checked fetches) | `a5c49a82` | `3653e2e1` | INTEGRATED | SSRF/URL guard, reveal rate-limiting, checked rerank/Gemini image fetches |
| CVE-2026-84375 | `73e3f058` | `dc49a830` | INTEGRATED | Dependency remediation applied |
| CVE-2026-90711 | `a5f722c4` | `dc49a830` | INTEGRATED | Dependency remediation applied |
| `probeStoredSecrets()` boot probe | upstream `crypto.ts` | `88b36de6` | ADAPTED | Adapted to async PostgreSQL (`pg` pool) and existing credential encryption |
| PR #2295 (Docker local-only setup code) | `9d6440bd` | — | PENDING / OPTIONAL | Loopback/gateway check for `FREELLMAPI_HOST_BIND` |

## 2. `npm audit` Summary

- Baseline (`6ce0de17`): 19 moderate, 17 high, 5 critical (41 total)
- Current (`upstream-sync/20261209`): 19 moderate, 12 high, 4 critical (35 total)
- Remaining vulnerabilities are in transitive dev/build/optional dependencies without breaking-free upstream patches.
