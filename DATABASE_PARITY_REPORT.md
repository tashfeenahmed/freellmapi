# DATABASE_PARITY_REPORT.md

Date: 2026-12-09
Branch: `upstream-sync/20261209`
Database Engine: PostgreSQL 16 (`postgres:16-alpine` on `localhost:5433/freellmapi`)

## 1. Migration Inventory & Parity

- Fork baseline (`6ce0de17`): 46 migrations
- Upstream (`cada613c`): 60 migrations
- Ported in `9120638d`: 14 PostgreSQL-native migrations (all 46 historical migrations preserved untouched).
- `server/src/db/migrate/defaults.ts` order verified against `roundtrip.test.ts` (`KEY_LAST_HEALTHY_AT_FILENAME` followed by `MODEL_PROBE_STATUS_FILENAME`).

## 2. PostgreSQL 16 Acceptance Test Results

Command: `TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/freellmapi npm run test:migrations`

- `src/__tests__/db/migrate/roundtrip.test.ts`: **3/3 passed** (174.37s)
  - `connectDb opens a connection without applying migrations` — PASS
  - `runs the legacy baseline against existing legacy DBs so rebased legacy changes apply` — PASS
  - `runs all migrations up, down to baseline, then up to the same schema` — PASS

## 3. Architectural Preservation

- Async PostgreSQL (`pg` pool, `await db.get/run/all`, `RETURNING id`, `$n` placeholders, `information_schema` introspection) is 100% preserved.
- No SQLite (`better-sqlite3`) runtime replacement was introduced.
- Production database was never touched.
