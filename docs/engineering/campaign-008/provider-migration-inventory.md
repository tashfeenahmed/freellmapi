# Mission 008D — Provider migration inventory

**Commit:** `a4125528d500865f52295ce08501157d28581328`
**CI:** run `51998557745`, all three jobs green (`check, test and clippy`, `Windows check and test`, `rustfmt --check`)

Every number in this file comes from `scripts/gen_provider_catalog.py`, which
reads `server/src/providers/index.ts` and the provider class files. Regenerate
with:

```
python3 scripts/gen_provider_catalog.py > rust-core/src/providers/catalog_data.rs
```

## What the brief said versus what is there

The mission brief counts 81 providers. That number counts files. The registry
actually calls `register()` **122 times**:

| Registration class | Instances |
|---|---:|
| `OpenAICompatProvider` (bare) | 36 |
| `SpecialistProvider` | 4 |
| `KeylessDecisionProvider` | 4 |
| `DailyGateway` | 4 |
| single-class providers | 74 |
| **total** | **122** |

Four files register multiple instances each: `daily-gateways.ts`,
`decision-only.ts`, `cloudinary-nyckel.ts`, `voice-gateways.ts`. A file count
understates the migration work by 41 instances.

## Migration status

| Status | Providers | Meaning |
|---|---:|---|
| Migrated and tested | **0** | No live credential exists in this environment |
| Migrated with limitations | 40 | OpenAI-compatible adapter, unit-tested, never called live |
| Partially migrated | 42 | Subclass overrides part of the chat path |
| Not migrated | 40 | No adapter exists for the protocol |
| Blocked by missing evidence | 0 | |
| **total** | **122** | |

### Why 42 are only partially migrated

46 instances reach the OpenAI-compatible protocol through a subclass. Of those,
42 override `chatCompletion`, `streamChatCompletion`, `validateKey` or
`fetchQuota`. Inheriting the base adapter's status would have overstated
migration by 42 providers, so each is marked `PartiallyMigrated` with the
overridden members named in the catalog.

This is the single largest correction to any previous inventory: the OpenAI
adapter covers the *protocol*, not the providers. A provider that replaces
`validateKey` with its own endpoint is not served by the shared implementation.

## Protocols

| Protocol | Instances | Adapter |
|---|---:|---|
| `OpenAiChatCompletions` | 82 | yes |
| `Search` | 11 | no |
| `Speech` | 8 | no |
| `Media` | 5 | no |
| `DecisionOnly` | 4 | no |
| `Vision` | 2 | no |
| `AnthropicMessages`, `CohereChat`, `GoogleGenerateContent`, `WorkersAi`, `ModelScope`, `AIHorde`, `HFSpaces`, `Apify`, `Puter`, `Pinecone`, `Jamai` | 1 each | no |

## Defects this mission found in its own design

All three were caught by tests, not by review.

**1. Nine duplicate provider ids.** Twelve registrations pass their platform
positionally — `register(new KeylessDecisionProvider('halx', 'HAL-X'))` — so the
generator fell back to the class name. That produced four identical ids each for
`DailyGateway`, `KeylessDecisionProvider` and `SpecialistProvider`. The registry
maps an id to a single adapter, so nine of the twelve would have been silently
dropped at build time. Fixed by reading the positional argument; all 122 ids are
now unique.

**2. Vision claimed for every OpenAI-compatible endpoint.** `Protocol::capabilities()`
returned `vision: true` for the whole OpenAI protocol, which overstated support
for every text-only model behind those endpoints. The test failed on `groq`.
Whether a request can carry images depends on the model, not the provider, so
vision is now decided per request by the adapter.

**3. The generator carried its own capability table and it drifted.** An earlier
version of the generator hard-coded capability expressions. It disagreed with
`Protocol::capabilities()` about Cohere streaming. The generated file now calls
`Protocol::capabilities()` — a single table, living in the code that serves
requests, evaluated at compile time. `Protocol::capabilities` and `Protocol::is_chat`
are `const` for that reason.

## What is deliberately not claimed

- No provider is marked `MigratedAndTested`. That status requires a live call,
  and no credential exists here.
- An entry in the catalog is not a capability claim. `ProviderSpec::is_registerable()`
  requires an adapter, a known base URL and a usable status. Providers that fail
  any of those stay in the inventory but are never registered.
- The registry skips non-migratable providers rather than registering stubs. A
  registry entry that fails on every call is worse than an absent one, because
  it looks like support.

## Remaining work for 008E

- 40 providers have no adapter at all. The highest-value gaps by instance count
  are `Search` (11), `Speech` (8) and `Media` (5).
- 42 partially-migrated providers need their overrides assessed one by one; the
  catalog names exactly which methods each replaces.
- `OpenAICompatAdapter::stream` is not implemented; the trait method exists but
  the streaming path is 008M.
