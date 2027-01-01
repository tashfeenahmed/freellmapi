**English** · [简体中文](../../zh-cn/glossary/01-glossary.md)

# Glossary

| Term | Meaning |
| --- | --- |
| **Headroom** | Remaining quota for a model/key before rate limit: `1 − max(RPM/RPD/TPM/TPD used)`. `0`=exhausted, `1`=full. Tunable via the `routing_headroom_ramp_start`/`routing_headroom_floor` settings (`PUT /api/settings/headroom`; `../architecture/01-routing-and-bandit-scoring.md`). |
| **RPD / TPD** | Requests / tokens per day — daily quota windows (`ratelimit.ts:modelWindowUsedFraction`, 5s TTL). Per-model windows are a sliding 24 hours, except for providers that document their daily reset, such as Google at midnight Pacific and OpenRouter at 00:00 UTC (`ratelimit.ts:dailyWindowMs`). |
| **RPM / TPM** | Requests / tokens per minute — short-window quota. |
| **Pool key** | Shared quota pool identifier (`provider-quota.ts:inferQuotaPoolKey`), e.g. `openrouter::free`, `google::project`, `custom::key123`. Keys in the same pool share one allowance. |
| **Least-remaining** | Key selection strategy (`c4c0221`) that picks the key with the most remaining quota in the pool (`services/router.ts:getKeySelectionStrategy`), skipping `::account` pools. |
| **`auto:<name>`** | Named fallback chain exposed as a selectable model in `GET /v1/models` (`cc1e985`) — e.g. `auto:coding` routes only through that chain. `auto:fast`, `auto:smart` and the other sort aliases rank every enabled model instead. |
| **Model-age gate** | Catalog sync rule: new models are `premium` for 30 days then become `free` on the next signed sync (`services/catalog-sync.ts`). |
| **Bandit router** | Thompson-sampling router (`services/router.ts` + `scoring.ts`) that balances reliability/speed/intelligence/headroom posteriors. An optional exploration floor (off by default) tries an unmeasured model first on 10% of requests. |
| **In-flight window** | Concurrent request deduplication window — **not** deduplicated for idempotency (`95bc46f`, `services/idempotency.ts:16-20`) — a concurrent retry with the same `Idempotency-Key` may race. |
| **TRUST_PROXY** | Env var (`.env.example:446-455`, `lib/config.ts:117-135`) forwarded to Express `trust proxy` so analytics/rate limiting see real client IP via `X-Forwarded-For`/`Proto`. Default `false` (no spoof). |
| **`FREEAPI_SHOT`** | Desktop capture mode flag in `desktop/src/main.ts` for screenshots. |
| **`freellmapi-…`** | Prefix of the unified API key (`db/index.ts`) that clients send as `Authorization: Bearer` on `/v1` routes. |

See also: [Architecture](../architecture/OVERVIEW.md), [Routing & bandit scoring](../architecture/01-routing-and-bandit-scoring.md), [Quota & cooldown](../architecture/02-quota-and-cooldown-engine.md).
