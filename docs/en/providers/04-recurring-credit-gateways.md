**English** · [简体中文](../../zh-cn/providers/04-recurring-credit-gateways.md)

# ElectronHub and Experiential Labs

Both providers use bearer-authenticated Chat Completions at their `/v1` base
URLs. Model availability is managed in the signed Oracle catalog, not seeded
in application migrations. The existing Premium-immediate / Free-after-30-days
catalog policy is unchanged.

| Provider ID | Base URL | Key-validation endpoint | Free-plan funding |
| --- | --- | --- | --- |
| `electronhub` | `https://api.electronhub.ai/v1` | `GET /v1/user/me` | $0.25 shared weekly credits, not monthly; non-premium credit-backed routes only |
| `experiential` | `https://api.experientiallabs.ai/v1` | `GET /v1/models` | Published 500 shared monthly credits at $0.01 each ($5); confirm account eligibility/balance in its dashboard |

Checked 2026-09-06: 23 ElectronHub and 25 Experiential model IDs returned valid
text. ElectronHub's account API showed a Free subscription and spending from
weekly credits with no purchased-credit balance. Experiential authentication
and inference worked, but account balance is web-session-only; successful
inference alone does not establish whether an account used monthly, welcome,
or purchased credits. Neither provider is unlimited or grants credits per model.

ElectronHub's model list is public, so validation uses its authenticated account
endpoint. Its dedicated compatibility subclass rejects the observed proxy-error
banner embedded in HTTP-200 responses, including split SSE chunks. The other
seven tested ElectronHub candidates were excluded from catalog additions.

Experiential's compatibility subclass omits fixed-temperature and unsupported
top-p knobs on the specific Claude routes that reject them. This was caught
by a live adapter test using normal dashboard sampling settings, not merely a
minimal direct API request. Other models retain their supported settings.

Key imports accept `ELECTRONHUB_API_KEY`, `ELECTRON_HUB_API_KEY`,
`EXPERIENTIAL_API_KEY`, `EXPERIENTIALLABS_API_KEY`,
`EXPERIENTIAL_LABS_API_KEY`, and `EXPLABS_API_KEY`.

No provider billing settings are changed by the adapters. They observe shared
quota pools and provider response headers; they do not invent per-model credit
or token allowances. Set spend controls with the provider before enabling paid
top-ups or bring-your-own-provider-key routing.

Sources: [ElectronHub credits](https://docs.electronhub.ai/billing/credits),
[model access](https://docs.electronhub.ai/billing/model-access),
[account API](https://docs.electronhub.ai/api-reference/usage),
[Experiential pricing](https://www.experientiallabs.ai/pricing),
[billing](https://platform.experientiallabs.ai/docs/billing),
[API reference](https://platform.experientiallabs.ai/docs/reference).

## Inferbase and SimpleLLM

Added October 9, 2026. These adapters also receive model rows only through the
signed catalog; adding a key does not discover or seed the wider paid roster.

| Provider | API base | Read-only key validation | Shared free allowance |
| --- | --- | --- | --- |
| `inferbase` | `https://api.inferbase.ai/v1` | `GET https://api.inferbase.ai/api/v1/inference/credits` | 5,000 requests/month, also capped at 100 managed requests and $0.50 model usage/day; no card |
| `simplellm` | `https://api.simplellm.eu/v1` | `GET /v1/rate-limit` | Free-model hourly/daily requests and tokens, reported by the account API; not a monthly dollar grant |

Import `INFERBASE_API_KEY` or `SIMPLELLM_API_KEY`, or select the corresponding
provider on the Keys page. A zero purchased balance is valid. Authentication
failures are distinguished from temporary quota/server failures. Exact model
identity is checked; SimpleLLM's two tested free aliases may report their known
underlying names. Neither adapter enables billing, purchases credits or falls
back to a paid model automatically. Provider-side spending controls still apply.

Inferbase Free managed inference allows 8,192 input and 1,024 output tokens.
The adapter respects that upstream output ceiling; it does not impose a new
FreeLLMAPI request quota. SimpleLLM normalizes scalar stop strings to arrays.

ElectronHub embeddings use `/v1/embeddings` with float encoding and share the
same weekly wallet as chat. Returned model ID, dimensions, finite vector values
and batch indices are checked before accepting the vectors. No embedding model
rows are bundled into migrations.

Sources: [Inferbase pricing](https://inferbase.ai/pricing),
[SimpleLLM API](https://simplellm.eu/docs/),
[SimpleLLM limits](https://simplellm.eu/docs/reference/getRateLimit.html),
[ElectronHub embeddings](https://docs.electronhub.ai/api-reference/embeddings).

## One AI, Inferway and Malibu (#2453)

Added December 17, 2026. All three are stock `OpenAICompatProvider`
registrations with Bearer auth; their model rows are authored in the hosted
catalog, not bundled into a migration. One AI and Malibu use one account-wide
pool per platform because their allowance covers all eligible models. Inferway
keeps a pool per model: each of its two free models has its own daily token
allowance, shared by every key on the account.

| Provider ID | Base URL | Key-validation endpoint | Free-plan funding |
| --- | --- | --- | --- |
| `oneai` | `https://api.oneaiapikey.com/v1` | `GET /v1/models` (401 without a valid key) | The 22 `:free` ids below share 100 requests and 3M tokens/day in the free browser apps (no card). API access for your own code is not free: Verified Go is $5/month for one key, 300 request credits and 10M tokens/day, or use prepaid credit. |
| `inferway` | `https://api.inferway.ai/v1` | `GET /v1/usage` | Two free-tier models with separate allowances of 2M and 600K tokens/day (00:00 UTC reset); each allowance is shared by all keys on the account. A key can be restricted to free models only via "Free tier only" spend limit. |
| `malibu` | `https://api.malibu.tech/v1` | `GET /v1/usage` | 1,000,000 combined input+output tokens/day (UTC reset) on available standard Apple Silicon pool models for eligible GitHub, wallet or instant-signup accounts; no card. |

One AI's 22 free-lane ids (checked against [Free models](https://oneaiapikey.com/models/free)
on 2026-12-17):

```text
step-5:free
stepaudio-3-chat-preview:free
gpt-6-luna:free
deepseek-v4-flash-0731-1:free
nemotron-3.5-super-vl:free
agnes-3.0-flash:free
auto/chat:free
qwen/qwen4-35b-a3b:free
qwen4-35b-abliterated:free
deepseek-v4.1-flash-1214:free
deepseek-v4.1-flash-1214-uncensored:free
deepseek-v4.1-flash-1017-ultrafast:free
deepseek/deepseek-v4.1-flash-1017:free
qwen/qwen3.8-27b:free
nemotron-3.5-super-vl-2:free
nemotron-3-5-lightning-1:free
nvidia-nemotron-3-ultra-550b-a55b-3:free
nemotron-3-nano-omni-30b-a3b-reasoning-1:free
glm-5.3-flash:free
dealignai/glm-5.3-flash-uncensored:free
dealignai/glm-5.3-uncensored:free
nvidia-nemotron-3-ultra-550b-a55b-1:free
```

Inferway's two free-tier ids (checked against [Models & pricing](https://inferway.ai/models)
on 2026-12-17):

```text
qwen/qwen4-35b-a3b-uncensored         2M tokens/day
inferway/qwen3.8-27b-uncensored       600K tokens/day
```

Malibu's 12 standard Apple Silicon pool ids (checked against
[model-health.json](https://malibu.tech/model-health.json) on 2026-12-17;
`trust_tier: apple_silicon`). Live availability rotates and is reported by
`/v1/stats/models` and `/v1/stats/routability`:

```text
glm-5.3-flash-uncensored
minimax-m3.1-flash-abliterated
deepseek-v4-flash-abliterated
inkling-2-mini-uncensored
qwen3.8-27b-uncensored
llama-3.2-3b-instruct
glm-5.3-flash
inkling-2-mini
qwen3-8b
deepseek-v4-flash
qwen3.6-35b
ternary-bonsai-2-2b-mlx-2bit
```

Imports accept `ONEAI_API_KEY`, `ONE_AI_API_KEY`, `ONEAIAPIKEY_API_KEY`,
`INFERWAY_API_KEY`, `INFERWAYAI_API_KEY`, `MALIBU_API_KEY` and
`MALIBUAI_API_KEY`; auth.json provider aliases are `oneai`, `one-ai`,
`oneaiapikey`, `inferway`, `inferway-ai`, `malibu`, `malibu-ai` and
`malibu-tech`. Inferway and Malibu answer 200 for `/v1/models` without a key,
so their `validateUrl` is `/v1/usage`, which 401s on a missing or invalid key.
One AI's `/v1/models` requires the key, so its default validation probe is
already meaningful. No adapter invents a numeric quota ceiling; 429 and
provider quota headers drive cooldown as usual.

Sources: [One AI free models](https://oneaiapikey.com/models/free),
[Verified Go terms](https://oneaiapikey.com/resources/verified-go-plan),
[One AI developer docs](https://oneaiapikey.com/docs),
[Inferway models](https://inferway.ai/models),
[Inferway docs](https://inferway.ai/docs),
[Malibu API key docs](https://malibu.tech/docs/getting-started/api-key),
[Malibu free tier](https://malibu.tech/uncensored/free-uncensored-ai-api/),
[Malibu model health](https://malibu.tech/model-health.json).
