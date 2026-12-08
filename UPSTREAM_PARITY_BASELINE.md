# UPSTREAM_PARITY_BASELINE.md

Date: 2026-12-09
Repository: `/home/ashutoshsahoo/Downloads/freellmapi`

## Repository Identification

| Item | Value |
|---|---|
| Fork Remote (`origin`) | `https://github.com/johan-droid/freellmapi.git` |
| Upstream Remote (`upstream`) | `https://github.com/tashfeenahmed/freellmapi.git` |
| Target Branch | `origin/main` (`6ce0de17215f7954b928626f5e35d738acf9835b`) |
| Integration Branch | `upstream-sync/20261209` |
| Upstream `main` | `cada613cc1fcf62ac5d00f21487ef8d8cdd1d593` |
| Merge Base (`origin/main` ∩ `upstream/main`) | `298a59cc4258a2efee3ad6121568a365ce14a966` |
| Fork-only commits | 67 |
| Upstream-only commits | 324 |

## Existing Integration Commits on `upstream-sync/20261209`

- `dc49a830` — `fix(deps): port upstream security dependency bumps (CVE-2026-84375, CVE-2026-90711, #2357 deps)`
- `3653e2e1` — `fix(security): port upstream #1926 fail-closed URL guard, reveal throttle, checked fetches`
- `88b36de6` — `feat(crypto): port probeStoredSecrets boot probe (async PG adaptation)`
- `9120638d` — `feat(db): port 14 upstream migrations to PostgreSQL-native equivalents`

## Uncommitted / Untracked Files at Phase 0

- `server/src/__tests__/helpers/dns.ts` (untracked)
- `UPSTREAM_DISCOVERY_REPORT.md`, `DATABASE_INTEGRITY_REPORT.md`, `FINAL_ACCEPTANCE_REPORT.md`, `UPSTREAM_PORT_LEDGER.md`, `RELEASE_CHANGELOG.md` (untracked)
- `server/src/db/migrate/defaults.ts` (restored to committed order so `roundtrip.test.ts` matches `LEGACY_BASELINE_FILENAME`..`MODEL_PROBE_STATUS_FILENAME`)
