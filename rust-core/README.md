# freellmapi-core

Transport-independent Rust engine for FreeLLMAPI, aligned with the BQP
architecture: local-first, privacy-first, secure-by-default, modular and
dependency-inverted.

This crate is a **product module**. It has no dependency on BQP and does not
need BQP to compile or run.

## Layout

```
src/
  domain/          pure business types (no outward dependencies)
    chat.rs        messages, requests, responses, streaming chunks, request context
    provider.rs    provider identity, capabilities, auth, key validation result
    model.rs       model identity, metadata, capabilities, pricing, state
    quota.rs       quota metric/state/observation
    health.rs      provider health and cooldown
    error.rs       error taxonomy, classification, domain errors
    retry.rs       retry policy and configuration
  providers/       pluggable adapters
    adapter.rs     ProviderAdapter trait, request/response/stream types
    registry.rs    deterministic (BTreeMap) provider registry
    openai_compat.rs  /chat/completions + /models + SSE decoding
  services/        application services
    router.rs      provider selection, explicit model routes, round-robin
    fallback.rs    retry with exponential backoff and jitter
    rate_limit.rs  per-key request budgets and cooldown
    quota.rs       quota observation store
    health.rs      periodic health checks and availability
  infrastructure/  technical concerns
    http.rs        reqwest client with bounded timeouts
    persistence.rs SQLite (owned by Rust) + versioned migration runner
    crypto.rs      AES-256-GCM credential sealing
    logging.rs     tracing setup + secret redaction
  interfaces/      the only types that cross a process boundary
    api.rs         EngineApi - single entry point, EngineApi::build wiring
    dto.rs         versioned DTOs + domain->DTO conversions
    tauri.rs       Tauri 2 command handlers
    http.rs        axum REST compatibility adapter
```

Dependencies point inward only: `interfaces -> services -> providers -> domain`,
with `infrastructure` reachable from the outer layers but never from `domain`.

## Validation

The crate is validated by `.github/workflows/rust-core.yml`, which runs:

```sh
cargo fmt --all -- --check
cargo check --all-targets --all-features
cargo test  --all-targets --all-features
cargo clippy --all-targets --all-features -- -D warnings
```

on `ubuntu-24.04`, plus `cargo check` / `cargo test` on `windows-latest`.
The workflow is the authoritative result; run the same commands locally with
`cargo` to reproduce.

**Status: all three jobs pass** on `961a1a1` (run `51991101177`) —
`check, test and clippy`, `Windows check and test`, and `rustfmt --check`.
That covers 43 tests, including the 8 redaction tests and the routing,
fallback, quota, persistence and crypto suites.

Two notes on how this is kept green without a local toolchain:

- `rustfmt.toml` sets `use_small_heuristics = "Max"`, so 100 columns is the
  only formatting limit. rustfmt's defaults also cap call arguments and method
  chains at 60 columns, which forces vertical layouts that cannot be reproduced
  by hand.
- When `cargo fmt --check` fails, the workflow runs `cargo fmt --all` and emits
  the resulting patch as gzip+base64 annotations. GitHub caps an annotation at
  4096 characters and a job at 10 annotations, so a plain patch does not fit;
  the compressed form does. Reconstruct it with
  `base64 -d | gunzip > fmt.patch && git apply fmt.patch`.

## What is implemented

- Domain model for chat, providers, models, quota, health, errors and retry.
- One working provider adapter (`OpenAiCompatAdapter`) covering
  `/chat/completions`, `/models`, key validation, rate-limit header extraction
  and incremental server-sent-event decoding (including payloads split across
  network chunks and the `[DONE]` sentinel).
- Router with explicit per-model routes, caller provider preference and
  round-robin; deterministic candidate ordering.
- Fallback orchestrator with exponential backoff, jitter and a max-delay cap.
- Per-key rate limiting with cooldown, and a quota observation store.
- SQLite access owned exclusively by Rust, with explicit transactions and a
  forward-only, idempotent migration runner that records applied files.
- AES-256-GCM credential sealing with random per-message nonces.
- Log redaction for bearer tokens, `api_key=`/`token=` style assignments and
  bare `sk-…` keys.
- `EngineApi::build`, which wires one registry through router, health and API.
- Tauri command handlers and an axum REST adapter, both returning versioned
  DTOs and never a credential.
- Unit and integration tests covering all of the above, with no network access
  and no real provider quota consumed.

## What is not implemented

Be precise about this: the engine compiles and is tested, but it is **not** a
completed migration of FreeLLMAPI.

- **Provider coverage is 1 of 81.** Only the generic OpenAI-compatible adapter
  exists. The other 80 providers (Google, Anthropic, Cohere, Zhipu, Cloudflare,
  AI Horde, Tavily and the rest) are not migrated, and no provider-specific
  quirks from the TypeScript implementation have been ported.
- **No HTTP API route parity.** The axum adapter exposes four endpoints; the
  TypeScript service exposes 32.
- **No middleware stack.** Host guard, CORS, helmet, compression, body limits,
  client context, auth gate and rate-limit middleware are not ported.
- **No database schema parity.** The migration runner is real and tested, but
  the 66 existing migrations have not been ported and no FreeLLMAPI tables
  exist yet.
- **No OS keychain integration.** `EncryptionService::with_key` accepts a key
  supplied by the caller, but Windows Credential Manager / DPAPI and the
  macOS/Linux keychains are not wired up.
- **No Tauri registration.** `TauriAdapter` provides handlers; registering them
  on a Tauri `Builder` is left to the desktop application crate.
- **No frontend.** React 19 / TypeScript / Vite 7 work is out of scope here.
- **Unverified against BQP.** The BQP repository was not readable from this
  environment, so contract compatibility with BQP is designed from the mission
  specification and remains unverified against BQP source.

The existing TypeScript implementation in `server/` is untouched and remains
the production code path.
