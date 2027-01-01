**English** · [简体中文](../../zh-cn/architecture/01-routing-and-bandit-scoring.md)

# Routing & Bandit Scoring — Deep Dive

> **Source:** `server/src/services/router.ts`, `server/src/services/scoring.ts`

## 1. Overview

The router picks one `(platform, model, key)` tuple per request. It is **not** a round-robin load balancer — it is a contextual bandit that continuously learns from live traffic and composes a score from five normalized axes:

```
base = w_rel·reliability + w_speed·speed + w_intel·intelligence   (convex, weights sum to 1)
effective = base × headroomFactor × rateLimitFactor               (guardrail multipliers ∈ [floor, 1])
```

The **weights** come from a selectable strategy (`balanced` / `smartest` / `fastest` / `reliable` / `custom` / `priority` / `decision`). The default is `balanced` (0.5 / 0.25 / 0.25). Operators can switch strategies from the dashboard or via `PUT /api/fallback/routing`.

Key selection within a model is driven by a separate `KeySelectionStrategy` (`auto` / `least-remaining` / `round-robin`), independent of the model-ranking bandit so the two concerns don't interfere (#919, #930).

---

## 2. Chain Construction

The enabled fallback chain is sourced from (in priority order):

1. **Active profile** (`profile_models` table) — named chains like "coding", "long-context"
2. **Global fallback_config** — the legacy single chain
3. **Profile by name** — `auto:my-profile`
4. **Global sort alias** — `auto:smart`, `auto:fast`, `auto:cheap`, `auto:reliable`, `auto:balanced`, when no profile has that name

Each chain row (`ChainRow`) carries the model's static metadata (`intelligence_rank`, `size_label`, `monthly_token_budget`, rate limits, capabilities) plus the **endpoint scope** (`''` for catalog models, the relay's normalized `base_url` for relay models) so two relays serving the same `model_id` are scored and rate-limited independently.

### Match Tier

`match_tier` (default 0) is an **outer sort key** that dominates score. It is set only when a unified group resolves a slug (e.g. `glm-4.7`) to a provider-specific model (`z-ai/glm-4.5`) — the matched member gets `match_tier = 1` so it never outranks a direct `model_id` request, no matter how good its live numbers are.

---

## 3. Reliability — Thompson Sampling with Beta Posteriors

### Decay-Weighted Samples

Reliability is not a raw success rate. The analytics window is 7 days with a **2-day half-life** exponential decay:

```
weight(age_days) = 0.5^(age_days / 2)
```

Each request bucket (grouped by `platform, model_id, key_id, age_days`) contributes decay-weighted pseudo-counts to `successes` and `failures`. Timeouts count as **failures for reliability** but **contribute to speed** (wall-clock latency, zero tokens).

Key- and account-scoped failures (402 or an empty wallet, a suspended account, an invalid key) are logged with `failure_attribution = 'key_scoped'`. They count against the key's own reliability (in-model key selection) but not against the model's. Rows logged before this tag existed keep counting until they leave the 7-day window.

### Posterior & Sampling

```
α = successes + community_successes + 1   (Beta(1,1) uniform prior)
β = failures  + community_failures  + 1
```

- **Routing (live)**: `reliability = sampleBeta(α, β)` — Thompson sampling. Exploration is automatic and proportional to uncertainty.
- **Dashboard (display)**: `reliability = α / (α + β)` — expected value, stable for sorting.

### Community Prior (opt-in)

When `routing_community_prior_enabled = 1`, de-poisoned aggregated counts from other self-hosted instances are folded into the posterior as a starting balance. Each prior is capped at **50 effective samples** so local evidence (decay-weighted, ~hundreds of samples on a busy install) always dominates within a few hundred requests.

### Exploration Floor (10%)

When `routing_explore_enabled = 1` (off by default), an unmeasured model (decay-weighted `successes + failures < 5`) gets a **guaranteed 10% chance** to be tried first, preventing starvation by prior-heavy rivals. The bandit's Thompson sampling already explores; this is a hard floor.

---

## 4. Speed Axis — Throughput + TTFB Blended

```
throughputScore(tok/s) = 1 - exp(-tok/s / 60)          # saturating, 60 tok/s ≈ 0.63
ttfbScore(ms)          = linear ramp 300ms→1.0 … 5000ms→0.0
speedScore             = 0.6·throughput + 0.4·ttfb       # when both present
```

- No successful samples → returns `SPEED_PRIOR = 0.6` (optimistic, so unmeasured models get explored on speed too).
- Throughput-only (no TTFB) → throughput alone.
- TTFB-only (no throughput) → TTFB alone.

**Timeouts feed speed** (#619): a timeout contributes its capped wall-clock latency (max 120s) to the throughput denominator with **zero output tokens**, and the same latency as a TTFB sample (which lands past `TTFB_WORST_MS`, earning no latency credit). A model that hangs constantly can no longer keep a stellar speed number.

### Observed Speed Rank Writeback

Every 10 minutes, models with ≥20 decay-weighted speed-bearing samples (successes + timeouts) and no user-set `speed_rank` override have their observed speed projected back onto the catalog's 1..10 `speed_rank` scale (1 = fastest). This keeps the dashboard's sort-by-speed preset honest for relay models.

---

## 5. Intelligence Axis — Tier-First, √-Compressed Rank

```
tierValue: Frontier=4, Large=3, Medium=2, Small=1, unknown=0
intelligenceComposite = tierValue * 1000 - sqrt(rank) * 31
```

- **Tier dominates strictly**: worst rank in a tier (√1000·31 ≈ 980) still beats best rank of tier below (1000).
- **Rank edits are visible**: √ compression makes a change from rank 1→3→10 move the axis noticeably, unlike the old linear rank which was drowned by the tier multiplier.
- Min-max normalized across the enabled chain to [0,1].

Custom models are seeded at the catalog median tier ("unknown" = no opinion, not "worst").

---

## 6. Guardrails — Multiplicative, Never Reordering Good Models

### Headroom Factor (quota protection)

```
remaining = 1 - usedTokens / budgetTokens
if remaining >= rampStart:  factor = 1.0
else:                       factor = floor + (1 - floor) * (remaining / rampStart)
```

- `budgetTokens` = `monthly_token_budget` × `usableKeyCount(platform)` — pools N keys' free tiers.
- Unknown budget (0 or NULL) → factor = 1 (no opinion).

### Tunable Headroom Thresholds (settings: `routing_headroom_ramp_start`, `routing_headroom_floor`)

The ramp is now operator-tunable via `GET/PUT /api/settings/headroom` (#989, #899). The thresholds are read **once per chain** instead of per model:

| Setting | Default | Purpose |
|---------|---------|---------|
| `rampStart` (`HEADROOM_RAMP_START`) | 0.2 (20% remaining) | Fraction at which demotion begins |
| `floor` (`HEADROOM_FLOOR`) | 0.1 (10% of score) | Score floor at 0 remaining budget |

Out-of-range / non-finite operator input falls back to the default rather than silently clamping to a legal-but-unintended value. The **same** ramp and thresholds also drive the rate-window headroom guardrail (see #8) — a single pair of operator-tuned thresholds governs both.

### Rate-Limit Factor (live penalty)

```
penalty ∈ [0, 10]   (from 429 escalation ladder, decays 1 per 2 min)
factor = 1 - (penalty / 10) * 0.6   # at max penalty, keeps 40% of score
```

- Demotes hard but never excludes — model recovers as penalty decays.

### Rate-Window Headroom Factor (RPD/TPD/RPM/TPM demotion, #899)

The monthly-budget guardrail only has an opinion about models that declare a `monthly_token_budget`. The far more common free-tier shape is a per-day request or token cap (RPD/TPD plus per-minute RPM/TPM), which was previously **binary**: the hard gates reject at 100% and the router happily keeps a model pinned at #1 until the very request that exhausts it, then eats a 429 and falls through.

The fix: the same tunable ramp, driven by **live window utilization** instead of monthly tokens:

```
usedFraction = consumed / limit   (0 = idle, 1 = exhausted)  — worst of the four windows
factor = headroomRamp(1 - usedFraction, opts)                — same tunable thresholds
```

- `usedFraction` is memoized inside `ratelimit.ts` as a **5-second snapshot** (`WINDOW_USAGE_TTL_MS = 5000`) — one grouped scan of `rate_limit_usage` plus one read of `api_keys`, shared by every entry of every chain. The hard gates are unaffected — they still read live counts.
- `null` means the model declares no window limits, or has no routable key to measure — factor = 1 (no opinion).
- **Combined headroom**: the router takes `Math.min(monthlyHeadroom, windowHeadroom)` — the **worse** of the two, never their product (which would push a model low on both to floor², below the operator-configured floor).

The chosen key is the **eligible key with the most headroom** (the one the router would pick NEXT), not the worst key — a platform with one exhausted key and one idle key routes perfectly well (#921).

### Peak-Hours Adjustment (opt-in, #760, #909)

During an operator-declared peak window, free relays are congested, so a model's raw throughput is a weaker signal than its reliability: part of the speed weight is moved onto reliability.

| Parameter | Default | Purpose |
|-----------|---------|---------|
| `enabled` | `false` | Opt-in by design — routing that silently changes with the wall clock is impossible to reason about |
| `startHour` / `endHour` | 18 / 6 (spans midnight) | Window in the operator's IANA timezone |
| `timezone` | `UTC` | IANA name; read via `Intl` (never `Date#getHours`, since the host is frequently UTC while the traffic it serves is not) |

- **Shift amount**: `PEAK_SPEED_TO_RELIABILITY = 0.6` (60% of the speed weight moves onto reliability).
- **Exempt strategies** (`PEAK_EXEMPT_STRATEGIES`): `fastest` and `reliable` are **exempt** — they are the two ends of the speed↔reliability axis, and an operator who picked one has already decided which end they want. `priority` and `custom` are also never rewritten (the operator's explicit choice).
- The adjustment applies only to the mixed presets (`balanced`, `smartest`), where trading some speed for reliability stays inside the span the presets already describe.
- `peakAdjustedWeights()` returns `{ weights, adjusted }` — the dashboard labels the weight summary from the `adjusted` flag.
- `startHour === endHour` is an **empty** window (not 24-hour) — an operator who drags both ends to the same value means "nothing".

---

## 7. Per-Model Weight Overrides (env: `MODEL_ROUTING_OVERRIDES`)

```
MODEL_ROUTING_OVERRIDES='{"gpt-4o": 0.5, "llama-3.3-70b": 1.5}'
```

Each value is a plain multiplier from 0 to 2; other values are ignored. Scales the **final effective score** (after guardrails) so a slow/poor model is demoted without being disabled. A manual `priority` chain can still select it.

---

## 8. In-Model Key Selection (Bandit per Key)

When a model has multiple keys, keys are ordered by a **per-key Thompson score**:

```
keyReliability = sampleBeta(α_key + community_α, β_key + community_β)
keySpeed       = speedScore(keyStats.tokPerSec, keyStats.avgTtfbMs)
keyScore       = 0.75·keyReliability + 0.25·keySpeed
```

Returns `null` (fall back to round-robin) when the model has fewer than 2 keys or no key has recorded data. Catches expired/drained/region-blocked keys that the rolled-up model bucket cannot see.

---

## 9. Fallback Loop & Exhaustion Diagnostics

The shared loop (`lib/fallback-loop.ts`) drives every surface (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`, legacy `/completions`):

- **Max attempts** per request: default 20 (`FALLBACK_MAX_RETRIES`), operator-tunable via the `fallback_max_attempts` setting / `FALLBACK_MAX_ATTEMPTS` env var, validated to [1, 100] (#2494).
- **Wall-clock retry budget** (default 45s, setting `fallback_time_budget_ms`). Stops starting new attempts after budget; first retry always allowed.
- **Hedging** (1d2226a): when budget expires mid-attempt, `abortInFlight()` cancels the upstream fetch instead of waiting for a stall.
- **Circuit breaker**: `max_consecutive_upstream_fails` (default 0 = off) stops the loop with 503 when the pool looks unhealthy.
- **Per-attempt trail**: `X-Fallback-Trail` header + `X-Fallback-Detail` (opt-in) with timings and redacted error summaries.
- **Synchronous exhaustion** (zero upstream calls): `RouteError.diagnostics` carries one line per considered model with the reason it could not serve (no key, cooldown, provider cap, rpm/rpd, tpm/tpd, context too small, …). `summarizeExhaustion()` rolls this into a client-safe bucketed message (e.g. "All models exhausted: 5 routes checked (3 rate-limited or on cooldown, 2 no usable key configured). Add more API keys or wait for rate limits to reset. Soonest reset ~2m.").

### Failure Classification & Bookkeeping

| Error | Skip | Cooldown | Model Penalty | Limit Learning |
|-------|------|----------|---------------|----------------|
| 401 invalid key (also a 403 that says the API key is invalid) | key only | 5 min (health cycle) | no | no |
| 402 payment required (also an empty wallet sent as 429/403) | key only | 24h | no (#2271) | no |
| 403 account suspended | key on every model of the platform; platform for this request | 24h | no (#2271) | no |
| 403 model forbidden | model | 24h (see the key streak rule below) | light (1)\* | no |
| 429 daily exhausted | model+key | Retry-After, else next UTC midnight (Gemini: next midnight Pacific, never shorter) | heavy (3)\* | yes |
| 429 transient (rpm/tpm) | key only | 90s / escalation ladder | heavy (3)\* | yes |
| 5xx / timeout / transport | **platform** (#788) | 90s / ladder | light (1)\* | no |
| empty completion (reasoning only) | model (#2519) | **exempt** when `finish_reason=length` (until 3 in a row) | no | no |
| context too large (also a free-model input cap, #2520) | model | — | no | yes (context window) |
| response_format ignored | model | — | no | no |

\* Only when no other usable key of the model remains. With provider-moment attribution on (`routing_provider_moment_attribution`), 429 / 5xx / timeout / transport failures get no model penalty.

- **Model-level failure benching** (#806): 3 retryable failures across keys within 15 min → bench model on **all its keys** for 10 min (heuristic, probe-eligible). Key- and account-scoped failures (401, 402, account suspended) and APINex check-in do not count (#2271).
- **Key-level streak benching** (#2490, #2429): 5 failures on at least 3 models of one key, spread over at least 10 min and within 1 h → bench the key on **every model of the platform** for 24 h. 402s and bare 403s (the provider gives no reason) are counted in separate streaks. Any success on the key resets both.
- **Size rejections** (#2520): an attempt refused because the request is too large is logged as `failure_attribution = 'request_size'` and does not count against the reliability of the model or the key.
- **Empty-completion streak limit** (#751): 3 consecutive reasoning-truncated completions on same model+key lifts the exemption.

---

## 10. Sticky Sessions

- Key = the `x-session-id` header when the client sends one, else SHA-1(first user message [:: strategyKey]). TTL 30 min.
- Prevents mid-conversation model switches → hallucination spike.
- Session-affine reasoning trace memory (#797): restores `reasoning_content` stripped by clients on replay, scoped to the model that produced it.

---

## 11. Unified Model Groups (Unify)

When enabled, logical models (e.g. `glm-4.7`) collapse multiple providers into one `/v1/models` entry. Routing **strictly fails over within the group** — never to a different model. `match_tier = 1` on slug-resolved members prevents silent substitution.

---

## 12. Strategy Presets

| Strategy | Reliability | Speed | Intelligence |
|----------|-------------|-------|--------------|
| balanced | 0.50 | 0.25 | 0.25 |
| smartest | 0.35 | 0.10 | 0.55 |
| fastest  | 0.35 | 0.55 | 0.10 |
| reliable | 0.70 | 0.15 | 0.15 |
| custom   | user-tuned (normalized) | | |
| priority | manual order + 429 penalty (dense rank + penalty) | | |
| decision | one of the four presets above, picked per request by a decision model | | |

### Decision Routing (opt-in, #1354)

With `decision` selected, a decision model (Models → Decision: Clef on Cloudflare, Mercury Decide on OpenRouter) reads each request and answers one `choice` question: which of `smartest` / `fastest` / `balanced` / `reliable` serves it best. That preset's weights score the chain for that one request. Nothing else changes: capability gates, guardrails and the keep-trying failover walk are the same as under any preset.

- **What it reads:** the opening of the system prompt (400 chars) and the latest user message (1,600 chars). Never the whole conversation.
- **When it asks:** once per user turn. The answer is cached on the text it judged (30 min), so an agent's tool-call loop inside one turn costs one decision. Requests that pin a model, or that a sticky session already maps to one, are never asked about.
- **When in doubt, Balanced:** the top probability is below the minimum confidence (`routing_decision_min_probability`, default 0.5), the decision takes longer than 1.5 s, no decision model has a usable key, or the call fails.
- **Which model decides:** `routing_decision_model`, `auto` by default (first enabled decision model with a key). `auto` skips BeatAPI's free JEV routes, whose 1 request/minute cannot keep up with chat traffic; pinning one explicitly still works.
- **Visibility:** each routed response carries `X-FreeLLM-Routing-Strategy: <preset>` (or `balanced; fallback=<reason>`), decisions are logged under Models → Decision with client `freellmapi-router`, and `GET /api/fallback/routing` returns `decision: { model, minProbability, ready, counts, fallbacks, recent }`.

### Key Selection Strategy (#919, #930, #2022)

Independent of the routing strategy on purpose — model ranking and key selection are independent choices, and folding this into the strategy enum would make switching key policy also switch (or disable) the model bandit.

| Strategy | Behavior |
|----------|----------|
| `auto` (default) | Per-key bandit score when the model has ≥2 keys and at least one has recorded data, else round-robin |
| `least-remaining` | Additionally rank by observed remaining quota — roomiest key first, so the key nearest its cap is held back instead of being the next to 429 |
| `round-robin` | Strict rotation over the model's keys from the live cursor, one request each, ignoring per-key scores; cooldowns, rate limits, caps and benches still skip a key (#2022) |

- `least-remaining` layers **on top** of the existing order (bandit ranking when there's data, else the round-robin rotation) — ties fall back to that order instead of rowid.
- Account-scoped pools (`<platform>::account`) are **skipped** for remaining-quota weighting, since every key reports the same shared number and reordering would only churn the rotation (#919).
- Reads quota headroom through the cached platform-filtered `getKeyQuotaHeadroom()` query.
- A key the quota tracker has never seen gets a neutral `UNKNOWN_QUOTA_HEADROOM = 0.5` — no opinion, not a reason to prefer or avoid.
- The `round-robin` cursor is the same in-memory one the legacy rotation uses: one per model (platform, model id, endpoint scope), per process, and it starts again at the first key after a restart.

---

## 13. Key Functions (router.ts)

| Function | Purpose |
|----------|---------|
| `routeRequest(...)` | Main entry: picks route, applies all filters (vision, tools, sticky, group, response_format) |
| `orderChain(chain, strategy, sampled)` | Orders chain by strategy; `sampled=true` for live routing, `false` for stable dashboard |
| `scoreChainEntry(...)` | Computes five axes + guardrails → final score |
| `orderKeysByScore(entry, keys)` | Per-key Thompson ordering |
| `orderKeysByRemainingQuota(entry, ordered)` | Re-sorts by observed remaining quota (roomiest first) |
| `quotaWeightingApplies(entry)` | Whether remaining-quota weighting is meaningful for this chain entry |
| `resolveRoutingChain(modelString)` | Parses `auto`, `auto:smart`, `auto:profile-name` |
| `getKeySelectionStrategy()` / `setKeySelectionStrategy(s)` | Read/write the `key_selection_strategy` setting |
| `getHeadroomThresholds()` / `setHeadroomThresholds(rampStart, floor)` | Read/write tunable headroom thresholds |
| `getPeakHoursConfig()` / `setPeakHoursConfig(patch)` | Read/write peak-hours settings |
| `getActiveRoutingWeights()` | Active weight vector + whether peak adjustment moved it |
| `recordRateLimitHit/recordModelFailure/recordSuccess` | Penalty mutations |
| `summarizeExhaustion(diag, soonestResetMs)` | Client-safe exhaustion message |

---

## 14. Key Functions (scoring.ts)

| Function | Purpose |
|----------|---------|
| `reliabilityPosterior(s, f, community?)` | Returns `{alpha, beta}` |
| `expectedReliability(s, f, community?)` | Deterministic α/(α+β) |
| `sampleBeta(α, β)` | Marsaglia & Tsang via two Gamma draws |
| `speedScore(tok/s, ttfbMs)` | Blended [0,1] speed |
| `intelligenceComposite(sizeLabel, rank)` | Tier-first composite |
| `intelligenceScore(composite, min, max)` | Min-max normalize |
| `headroomFactor(used, budget, opts?)` | Quota guardrail multiplier (tunable thresholds) |
| `rateWindowHeadroomFactor(usedFraction, opts?)` | Live window-utilization guardrail |
| `rateLimitFactor(penalty)` | Penalty guardrail multiplier |
| `combineScore(inputs, weights)` | Convex base × guardrails |
| `peakAdjustedWeights(base, strategy, config, now)` | Peak-hours reweighting + whether it fired |
| `isPeakHours(config, now)` | Whether `now` falls inside the configured window |

---

## 15. Cache Key v4 (#901)

The exact-match response cache key is now at **version 4**. Default-valued sampling params (`top_p: 1`, `n: 1`, `presence_penalty: 0`, `frequency_penalty: 0`) are normalized down to `undefined` so a client that always serializes the full param set shares a cache entry with one that omits the defaults. `reasoning_effort` and `compression` were also added to the key. Bump version when changing the key shape — `v: 4` is embedded in the canonical JSON.

---

## 16. Offline Replay (`npm run replay:routing`)

> **Source:** `server/src/services/routing-replay.ts`, `server/src/scripts/routing-replay.ts`

Replays the install's own `requests` log to compare weight vectors without sending a request. The database is opened read-only.

```bash
npm run replay:routing -w server                              # last 7 days, the four presets
npm run replay:routing -w server -- --weights 0.6,0.1,0.3     # add a custom vector (repeatable)
npm run replay:routing -w server -- --days 3 --json           # narrower range, machine-readable
```

**Decisions.** One per failover ladder (rows sharing `COALESCE(attempts_request_id, id)`): its first attempt, when the request was auto-routed chat traffic (`requested_model IS NULL`). Rows from before `attempts_request_id` existed are each their own ladder.

**No lookahead.** At each decision the policy sees only rows created before it, aggregated like `refreshStatsCache` (7-day window, 2-day half-life, key-scoped failures kept off the model, timeouts as capped latency) and refreshed at most every 60 s. A test pins the replay's reliability and speed axes to `getRoutingScores()`.

**Measures.**

| Column | Meaning |
|--------|---------|
| `matched` | Share of decisions where the policy picks the model that was really picked |
| `matched ok` | Real first-attempt success rate on those decisions (exact, but only covers what the logging router chose) |
| `est. ok` / `est. tok/s` | Every decision, scored by an outcome model: the picked model's success rate and throughput over its logged attempts within ±12 h, widened until it has 5 samples |

**Not modelled** (factor 1): headroom and rate-window guardrails, the 429 penalty, `MODEL_ROUTING_OVERRIDES`, capability gates, community priors, exploration. Reliability is the posterior mean rather than a Thompson draw, so a replay is deterministic and shows the ranking the bandit converges to. A policy that sends 100% of traffic to one model would in practice be spread by quota guardrails. Candidates are the models the logged router picked that have catalog metadata, so every pick has real outcomes to be measured against.
