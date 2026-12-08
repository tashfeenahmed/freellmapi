# APPLICATION_PARITY_REPORT.md

Date: 2026-12-09
Branch: `upstream-sync/20261209`

## Summary of Application Subsystems

| Subsystem | Upstream Ref | Status | Notes |
|---|---|---|---|
| Stored-secret boot probe (`probeStoredSecrets`) | `crypto.ts` | ADAPTED (`88b36de6`) | Adapted to async PostgreSQL (`pg` pool) and existing encryption |
| Fail-closed URL guard, reveal throttle, checked fetches | PR #1926 (`a5c49a82`) | INTEGRATED (`3653e2e1`) | Security hardening ported and verified |
| OIDC identity linking (`services/oidc.ts`) | `20261124_000001_oidc_identities` | PARTIAL (DB schema ported, service pending) | Schema migrated; `services/oidc.ts` requires async PG adaptation |
| Cloudflare neuron usage (`services/cloudflare-neurons.ts`) | `20261104_000001_cloudflare_neuron_usage` | PARTIAL (DB schema ported, service pending) | Schema migrated; service requires async PG adaptation |
| New providers (Munito #2354, VoidAI/MegaNova #2345, HF Spaces/Apify/AI Horde #2333, STT.ai/Puter #2321) | `2ef10455`..`e780babf` | PENDING | Catalog/provider adapters require async PG & route integration |
| Docker local-only setup code (`#2295`) | `9d6440bd` | PENDING | Optional Docker Compose loopback enhancement |
