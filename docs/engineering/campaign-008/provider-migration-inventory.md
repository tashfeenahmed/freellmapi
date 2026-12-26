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
| Migrated with limitations | 53 | Real adapter, unit-tested, never called live |
| Partially migrated | 42 | Subclass overrides part of the chat path |
| Not migrated | 27 | No adapter exists for the protocol |
| Blocked by missing evidence | 0 | |
| **total** | **122** | |

As of mission 008F. The 40 OpenAI-compatible providers, the 11 search engines and
the 2 speech providers account for the 53 migrated-with-limitations; the
remaining 27 have no adapter for their protocol (Speech 6, Media 5,
DecisionOnly 4, Vision 2, and one each of
AnthropicMessages, CohereChat, GoogleGenerateContent, WorkersAi, ModelScope,
AIHorde, HFSpaces, Apify, Puter, Pinecone, Jamai).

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

## Mission 008E — search protocol

**Commits:** `a47e9721` → `0ba6e279` → `1c971b40` → `8b868102` → `9246742f` → `1862d901`
**CI:** run `52005151858`, all three jobs green. The crate now has **184 tests**
(up from 122 before 008D, 144 after the first search increment).

Search was the largest gap by instance count (11 providers) and the one that
could not be served by the chat trait at all: a search engine has no chat
surface, so forcing it behind `ProviderAdapter` would mean implementing methods
that must always fail.

New layers:

- `domain/search.rs` — `SearchRequest`, `SearchHit`, `SearchResponse`,
  `SearchError`. `SearchError` carries the HTTP status the API layer needs,
  because a bad key and an out-of-credits engine need different handling:
  `benches_key()` is true only for `BadKey`, `try_next_engine()` only for the
  transient cases.
- `providers/search.rs` — the `SearchAdapter` trait and the Tavily-shaped
  adapter that serves three engines plus any operator-supplied custom endpoint.
- `providers/search_engines.rs` — `BraveAdapter`, `ExaAdapter`,
  `FirecrawlAdapter`, `SerpApiAdapter`.

### Engine coverage

All eleven search engines have a real adapter.

| Engine | Adapter | Notes |
|---|---|---|
| Tavily | `TavilyShapedAdapter` | the shared shape |
| Firecrawl | `FirecrawlAdapter` | v1 flat array and v2 grouped-by-source both accepted |
| Linkup | `TavilyShapedAdapter` | same wire shape |
| Keenable | `TavilyShapedAdapter` | same wire shape |
| Outcrawl | `TavilyShapedAdapter` | same wire shape |
| custom endpoint | `TavilyShapedAdapter` | operator-supplied, needs the SSRF guard |
| Brave | `BraveAdapter` | `X-Subscription-Token`, plan detection |
| Exa | `ExaAdapter` | returns page text, capped at 1,500 chars |
| SerpApi | `SerpApiAdapter` | key travels in the URL, so it is redacted |
| SerpSearch | `SerpSearchAdapter` | news flattens `groups[].articles` |
| TinyFish | `TinyFishAdapter` | base URL has a trailing slash |
| Parallel | `ParallelAdapter` | keyless MCP path and REST path differ |

### Routing service

`services/search.rs` turns the adapters into a working chain:

- **Order.** Operator-supplied custom relays run first, because they are an
  explicit choice, then catalog engines by priority.
- **Key rotation.** Within one engine, a failing credential is cooled down and
  the engine's *next* key is tried before the chain moves on, so one exhausted
  key does not cost the whole engine.
- **Classified cooldowns.** A rejected key waits an hour, spent credit waits
  twelve, a burst waits a minute. Benching a key for a burst would take a working
  engine offline for an hour; treating spent credit as a bad key would bench a
  credential whose account resets on its own cycle.
- **Malformed queries abandon the engine.** They would fail identically for every
  key, so trying the rest is wasted work. A bad key does not abandon it, because
  the next key may well work.
- **Empty results are failures.** An engine that answers with nothing citable is
  not reported as having served the search.
- **Cancellation** is checked before every attempt, so a disconnected client does
  not leave an upstream request running that the vendor would still bill.
- **Nothing attempted** distinguishes "every key is cooling down" (429,
  retryable) from "nothing is configured" (503, a setup problem).
- **Actionable statuses pass through.** An upstream 401 means *our* provider key
  failed, not the caller's, so it is reported as 502. A malformed query stays 400
  because the caller can fix it.

The credential source and the clock are injected, which is what makes the routing
testable without a key pool or a real wait: 21 tests cover chain order, key
rotation, cooldown expiry, pinning, cancellation and credential secrecy.

### Defects found while porting

**1. Brave's `web` block is an object, not a bare array.** The Rust struct first
declared `web: Option<Vec<BraveResult>>`. A bare array deserialized in the echo
test, so the shape error only surfaced in the parse tests. Brave answers
`{"web": {"results": [...]}}`, which is what the TypeScript adapter reads.

**2. A raw string cannot contain its own terminator.** A Firecrawl fixture held
markdown beginning with `# Body`, and the sequence `"#` closed the `r#"..."#`
literal. Rust 2021 then read `Body` as a prefixed identifier and the file failed
to parse, which also broke rustfmt.

**3. SerpApi's key travels in the URL.** It ends up in the request line and in
any error that echoes it. `redact_key` replaces every occurrence, including the
percent-encoded form, and every error path in the adapter runs through it.

**4. `chain_exhausted` collapsed a 400 into a 502.** A malformed query is the
caller's own fault and is fixable; reporting it as a generic upstream failure
hid what they did wrong.

**5. `SearchError::Display` was missing the new variant.** The match is
exhaustive, so the crate did not compile. The patch that was meant to add the arm
silently did not apply, because the match arms are piped and the pattern omitted
the leading `|`.

**6. The adapter drift check flagged `custom`.** It was right to: custom is not a
catalog row at all. An operator creates a custom relay at runtime with its own
base URL, and the Tavily-shaped adapter serves whatever that row carries.
Requiring a catalog entry for it would have been wrong, so the check exempts it
explicitly and states why.

### Migration status is now verified, not asserted

The generator marks a search engine *and a speech provider* migrated only when a
real adapter implements its wire format. Tests in `catalog.rs` verify the claim
by instantiating every adapter and asking which platform it serves, in both
directions:

- no platform can be marked migrated without an adapter that serves it;
- no adapter can exist for a platform the catalog does not know.

That is what stops the inventory from claiming a gap that has been closed, or
claiming support that was never written.

## Mission 008F — Speech protocol (DONE)

Commit chain `e496e1f` → `c6bac1f` → `d1ca553` → `854cf11` → `2b8b916` →
**`9f502c8d7664a0c1590e5c45a37e02160313bf84`** → `35dd60f` →
**`bb2a14b7347a5c328c27d3beb5aa5a0605a369f8`** (run `52008406037`, all three
jobs green, 224 tests).

Speech is a third protocol, distinct from chat and from search: it returns audio
bytes rather than tokens, and a provider can answer HTTP 200 with a body that is
not audio at all.

| File | What it contains |
|---|---|
| `domain/speech.rs` | `SpeechRequest`, `SpeechResponse`, `TranscriptionRequest`, `TranscriptionResult`, `SpeechError`, `valid_wave()` |
| `providers/speech.rs` | `SpeechAdapter` trait, `TypecastAdapter`, `CartesiaAdapter`, response classification, transcription validation |

### Validating the audio, not the MIME type

`valid_wave` walks the WAV chunk structure and checks format, channels, bit
depth, sample rate, and that the `data` chunk is non-empty and even-sized. A
response can be a 200 with `Content-Type: audio/wav` and still be an HTML error
page, an MP3 with an ID3 tag, or a WAV whose `data` chunk claims more bytes than
arrived — all three are rejected.

It also requires mono, 16-bit PCM at the expected rate. A provider that silently
resamples would otherwise pass, and the caller would play 48 kHz audio at
44.1 kHz.

A `data` chunk declaring `0xffffffff` is accepted, because some encoders write
that and never seek back to finalise; the payload is whatever arrived.

### Defects found and fixed

1. **Speech ids were class names.** `CartesiaProvider` and `TypecastProvider`
   take no constructor arguments — they pass their platform to `super()`. The
   generator now reads it from the class body, **scoped to that class**, because
   `voice-gateways.ts` declares two such subclasses and a file-wide match
   assigned both the first one's id. All 122 ids are unique again.
2. **`None | Some(v) if guard(v)` does not bind `v`.** An or-pattern must bind
   the same variables in every alternative; the guard does not rescue it. Both
   `resolve_voice` implementations now match `None` separately.
3. **`f32` is not `Eq`.** `SpeechRequest` carries an optional playback speed, so
   the `Eq` derive could not be satisfied. `PartialEq` is enough.
4. **Both impls were missing `#[async_trait]`**, which the trait declares, so the
   `speak` signature did not match. The missing-key test awaited without being
   async.
5. **Two of my own test expectations contradicted the TypeScript contract.** An
   empty voice means "use the default" (`!supplied`), not a mistyped id; and the
   language contract is `/^[a-z]{2}$/i`, which is case-insensitive, so `"EN"` is
   valid. Both were fixed against the source, not by weakening the test.

### Speech is 2 of 8, and says so

| Platform | Adapter | Status |
|---|---|---|
| `typecast` | `TypecastAdapter` | migrated with limitations |
| `cartesia` | `CartesiaAdapter` | migrated with limitations |
| `freetts` | — | not migrated: local BYOK, no remote endpoint |
| `rime` | — | not migrated: generation lives in a media service |
| `speechflow` | — | not migrated |
| `speechify` | — | not migrated |
| `sttai` | — | not migrated |
| `varosity` | — | not migrated |

Catalog status after 008F: **53 `MigratedWithLimitations`, 42 `PartiallyMigrated`,
27 `NotMigrated`**, 0 `MigratedAndTested`.

### What is still not done

- Nothing routes search through the HTTP layer yet: `POST /v1/search` and the
  dashboard's Search page are still TypeScript. The Rust service is the
  replacement, not a parallel implementation.
- No live search has been made. Every adapter is unit-tested against recorded
  response shapes, which is not the same as a credential working. This is why no
  provider is marked `MigratedAndTested`.
- The key pool, cooldown persistence and per-key monthly budgets live in
  TypeScript. `CredentialSource` is the seam; the implementation is 008K.

## Remaining work for 008F–G

- 40 providers have no adapter at all. The highest-value gaps by instance count
  are `Search` (11), `Speech` (8) and `Media` (5).
- 42 partially-migrated providers need their overrides assessed one by one; the
  catalog names exactly which methods each replaces.
- `OpenAICompatAdapter::stream` is not implemented; the trait method exists but
  the streaming path is 008M.
