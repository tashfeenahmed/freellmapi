# UPSTREAM_FEATURE_PARITY_MATRIX.md

Date: 2026-12-09
Upstream HEAD: `cada613cc1fcf62ac5d00f21487ef8d8cdd1d593`
Fork Base: `6ce0de17215f7954b928626f5e35d738acf9835b`
Integration Branch: `upstream-sync/20261209`

## Disposition Summary

- **Total upstream commits reviewed:** 324 (since merge base `298a59cc`)
- **Database migrations:** 14/14 missing migrations **ADAPTED** to PostgreSQL-native equivalents (`9120638d`)
- **Security fixes:** #1926, CVE-2026-84375, CVE-2026-90711, #2357 deps **INTEGRATED** (`dc49a830`, `3653e2e1`); `probeStoredSecrets` **ADAPTED** (`88b36de6`)
- **Dockerfile Alpine base (#2357):** **INTENTIONALLY EXCLUDED** (fork uses PostgreSQL `pg`, not `better-sqlite3`)
- **Application-layer provider/service ports (OIDC, Cloudflare neurons, Munito, VoidAI, MegaNova, HF Spaces/Apify/AI Horde media, STT.ai/Puter transcription, #2295):** **PARTIAL / PENDING** (DB schemas ported; service/provider code requires dedicated async PG porting)
