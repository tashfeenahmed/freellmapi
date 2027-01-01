**English** · [简体中文](../../zh-cn/providers/01-supported-platforms.md)

# Supported platforms

The `Platform` union in [`shared/types.ts` (line 59)](../../../shared/types.ts) is the single source of truth for platform identity; the runtime registry in [`server/src/providers/index.ts`](../../../server/src/providers/index.ts) must match it. The union currently declares **108 members**:

- **106 built-in platforms** registered as adapters at startup (chat, speech, media, search and decision providers),
- plus the **`custom`** placeholder (a real OpenAI-compatible adapter built per API key, since its base URL is user-supplied), giving **107 entries** in the registry map,
- plus **`sambanova`**, retained in the type union but no longer registered — it was dropped in V23 (June 2026) when its free tier was permanently retired (every chat call returns 402 "payment method required" once the one-time $5 trial credit lapses).

Of the 106 built-in platforms, **71 use a dedicated adapter class** (many of them subclass `OpenAICompatProvider`) and **35 ride `OpenAICompatProvider`** directly against a provider-specific base URL. Nine platforms are registered keyless: `kilo`, `ovh`, `aihorde` (which auto-configures with its documented anonymous sentinel key), the decision-only `halx`, `aisense`, `classifierdev` and `tanod`, and the search providers `keenable` and `parallel`. The table below lists only part of the platforms; several others have their own pages in this folder or at the top of `docs/`. The public catalog headline is smaller than the union because several registered gateways keep their free rosters in the hosted catalog rather than shipping them to every binary.

## Catalog

| Platform | Display name | Auth | Adapter | Notes |
| --- | --- | --- | --- | --- |
| `google` | Google Gemini | Keyed | Native (`GoogleProvider`) | Gemini wire format; 60s default timeout because Gemma reasoning variants take 20–60s on cold start. |
| `groq` | Groq | Keyed | OpenAI-compat | Standard compatible endpoint at `api.groq.com/openai/v1`; [Orpheus speech](09-groq-speech.md) uses the same key. |
| `cerebras` | Cerebras | Keyed | OpenAI-compat | `api.cerebras.ai/v1`. |
| `zro` | Zro (MoonMath.ai) | Keyed | OpenAI-compat subclass | Selected routes share daily free usage, not monthly cash credits; no numeric quota inferred. Authenticated read-only key validation, documented alias identity checks, and hosted-catalog-only rows. [Setup and funding](zro.md). |
| `electronhub` | ElectronHub | Keyed | OpenAI-compat subclass | Shared weekly credit pool; validates against `/v1/user/me`, rejects HTTP-200 proxy-error banners. [Funding and integration notes](04-recurring-credit-gateways.md). |
| `experiential` | Experiential Labs | Keyed | OpenAI-compat subclass | Shared monthly credit pool; authenticated `/v1/models`, model-specific Claude sampling compatibility. [Funding and account-verification notes](04-recurring-credit-gateways.md). Hidden from new-user setup because it needs a card check. |
| `sail` | Sail Research | Keyed (payment method required for recurring credit) | Native (`SailProvider`) | Stable `/v1/responses` integration submits background jobs and polls them to completion; every job uses the `flex` completion window, because Sail rejects `asap` for background jobs. Sail grants $5 in monthly credits while a payment method is attached, then charges usage beyond that credit. Hidden from new-user setup because it needs a payment method. |
| `bai` | B.AI | Keyed | OpenAI-compat | Gateway added in #918; only catalog row is a limited-time 0-credit promo, kept in the hosted catalog. |
| `anyapi` | AnyAPI | Keyed | OpenAI-compat | Free tier $0/no card/recurring, capped at 100K tokens/day over "free and basic" models; no RPM/RPD published (#772). Model ids arrive via catalog-sync, never seeded blind. |
| `powertokens` | PowerTokens | Keyed | OpenAI-compat | Free model `glm-4.7-flash` ($0 / 1M in+out, 0 Credits on the Models UI); re-tested 2026-11-10 (chat + streaming 200 in ~3s). Upstream answers load with 429 code `1305`, handled by the normal cooldown. Keys restricted to other models return 403 `token_model_forbidden`. Catalog-only rows (RPM/RPD unpublished): premium now, free after 30 days. |
| `puter` | Puter | Keyed | Native /drivers/call | Account token from a dedicated free Puter account; treat it as an account credential, not an AI-only key. Native driver, pinned model IDs, no refusal fallback. Monthly credits are shared across routes. Catalog only. |
| `cheapllm` | cheapllm.shop | Keyed | OpenAI-compat | Free and paid models on one key; the catalog lists only free ones. No card for a free model; a paid model answers HTTP 402 without prepaid credit. Parallel requests are limited per account ([docs](https://cheapllm.shop/docs), 2026-12-25). Queues when busy; 180s timeout. Catalog-only rows. |
| `llmkiwi` | LLM.kiwi | Keyed | OpenAI-compat (`LlmKiwiProvider`) | Free plan with no card serves `auto` (a router, model not named) and `hrllm` (Croatian-focused); every other model is Pro-only (403). 20 requests/minute per account from its `x-ratelimit-*` headers ([pricing](https://llm.kiwi/pricing), checked live 2026-11-23). `/v1/models` is public, so the key check is an empty chat request (400 good key, 401 bad), sent once per key. Catalog-only rows. |
| `tokenreply` | TokenReply | Keyed | OpenAI-compat | Relay whose one roster mixes free, trial and paid models; only live-verified free ids are catalog rows ([free models](https://www.tokenreply.com/guides/free-ai-api), checked live 2026-11-23). Some free ids need a linked Discord account (403 otherwise). No published rate limit and no rate headers. 60s timeout for reasoning routes. Catalog-only rows. |
| `radeon` | AMD Radeon Cloud TokenFactory | Keyed | OpenAI-compat | Shared Model API at `developer.amd.com.cn/radeon/api/v1`; public models are free without consuming instance credits and use a rotating experimental roster. Current per-account limits are read from response headers rather than hard-coded. Parallel tool calls are disabled and the adapter allows the documented ten-minute generation window. |
| `nvidia` | NVIDIA NIM | Keyed | OpenAI-compat | `parallel_tool_calls` pinned false (#255); 180s timeout doubles as streaming first-byte grace (#584). |
| `mistral` | Mistral | Keyed | OpenAI-compat | `api.mistral.ai/v1`. Also serves embeddings (`/v1/embeddings`). |
| `sambanova` | SambaNova | Retired (V23) | Not registered | Free tier permanently gone; kept in the type union for historical key rows. |
| `openrouter` | OpenRouter | Keyed | OpenAI-compat | Sends `HTTP-Referer`/`X-Title` headers; `:free` model suffix marks zero-cost routes. |
| `cohere` | Cohere | Keyed | Native (`CohereProvider`) | Uses Cohere's OpenAI-compatible endpoint. |
| `cloudflare` | Cloudflare Workers AI | Keyed (`account_id:token`) | Native (`CloudflareProvider`) | Compound credential format parsed by the adapter. FLUX.2 image deployments take up to 4 source images for editing (`input_image_N` on the multipart flavor). |
| `zhipu` | Zhipu (Z.ai / bigmodel.cn) | Keyed | Native (`ZhipuProvider`) | Console autodetect: a rejected domestic key is re-probed against the global `api.z.ai` host; 60s timeout covers glm-4.7-flash hidden reasoning. |
| `ollama` | Ollama Cloud | Keyed | OpenAI-compat | 120s timeout for frontier reasoning models; reasoning returned in `message.reasoning`; catalog filtered to confirmed-free rows. If you pay for Ollama Cloud, add it as a custom endpoint (`https://ollama.com/v1`) with your key: then all the models of your plan are available. |
| `kilo` | Kilo Gateway | Keyless | OpenAI-compat | Anonymous `:free` routes rate-limited 200 req/hr per IP; prompts/outputs logged for training; validation probes `/api/gateway/models` (#181). |
| `pollinations` | Pollinations | Keyed | Native (`PollinationsProvider`) | `GET /v1/models` answers 200 even for revoked keys, so validation probes the authenticated `/account/key` instead (#608). |
| `llm7` | LLM7.io | Keyed (anonymous works for basic models) | OpenAI-compat | 100 req/hr free tier. |
| `huggingface` | Hugging Face Router | Keyed | OpenAI-compat | `router.huggingface.co` meta-router (re-added V13); recurring $0.10/mo router credit on the free tier. |
| `opencode` | OpenCode Zen | Keyed | OpenAI-compat | Free roster is locked to the OpenCode client since 2026-09 (403 FreeTierError, #1249) and disabled in the catalog; paid models only. |
| `ovh` | OVHcloud AI Endpoints | Keyless | OpenAI-compat | Anonymous tier: 2 req/min per IP per model (observed stricter); authenticated tier requires a Public Cloud project with payment method on file (`migrateModelsV26`). Also serves embeddings, where the anonymous tier is one call per model and calendar year. |
| `agnes` | Agnes AI | Keyed | OpenAI-compat | Proprietary models served at $0/token promotionally; ~30 concurrent requests before 429s; 60s timeout for reasoning TTFB. Also generates images (`/v1/images/generations`). |
| `reka` | Reka | Keyed | OpenAI-compat | No free tier for new accounts since 2026-09: prepaid credits required (#1202). Accounts that still hold credit keep working; balance dashboard-only. |
| `siliconflow` | SiliconFlow | Keyed | OpenAI-compat | Registered mainly for generative-media models (FLUX.1-schnell image, CosyVoice2 TTS) routed via `services/media.ts`. Billed per use. |
| `routeway` | Routeway | Keyed | OpenAI-compat | Requires browser-style User-Agent (Cloudflare rejects others with error 1010); free pool observed stricter (~5 rpm) than the documented 20 rpm / 200 rpd. |
| `bazaarlink` | BazaarLink | Keyed | OpenAI-compat | Only the `auto:free` route is cataloged — direct model ids are paid (#385). |
| `ainative` | AINative Studio | Keyed | OpenAI-compat | Paid plans only (Pro/Business/Enterprise, no free tier as of 2026-11, #2019); hidden from the setup checklist for new users, existing keys keep working. |
| `aion` | Aion Labs | Keyed | OpenAI-compat | The free tier requires [card verification](https://www.aionlabs.ai/pricing/) (#2702). Hidden from new-user setup. Existing keys and models are preserved. |
| `requesty` | Requesty | Keyed | OpenAI-compat | Router endpoint at `router.requesty.ai/v1`; free rows age into the monthly catalog; the free tier is 200 requests/day shared across all free models. |
| `navy` | NavyAI | Keyed | OpenAI-compat | Free plan: 150K tokens/day and 20 RPM; live smoke tests require an explicit User-Agent header. |
| `nara` | NaraRouter | Keyed | OpenAI-compat | Free plan additionally requires Telegram channel/link verification; live-probed 2026-07-09. |
| `sealion` | SEA-LION (AI Singapore) | Keyed | OpenAI-compat | First-party API; Google sign-in, no card, no region wall; 10 RPM recurring free tier. |
| `orcarouter` | OrcaRouter | Keyed | OpenAI-compat | Recurring `$0` free aliases with intentionally unpublished limits (#896): 429 is a clean quota signal because free routes never fall back to paid models. |
| `unorouter` | UnoRouter | Keyed | OpenAI-compat | Free models carry `:free` suffix; per-minute rate limit (429 on cap). `GET /v1/models` public (200 no key) but 401 on wrong key; default key validation works. Catalog rows in hosted catalog (premium now, free after 30-day age gate). |
| `xkiro` | xKiro | Keyed | OpenAI-compat | Free plan: 5M tokens/day on free models (Mistral, MiniMax, DeepSeek families); paid models 403. `GET /v1/models` public (200 no key), so `validateUrl` points to `/v1/usage` which 401s on missing/invalid key. Accepts Bearer or `x-api-key`. Catalog rows in hosted catalog (premium now, free after 30-day age gate). |
| `modelscope` | ModelScope (Alibaba) | Keyed | Native (`ModelScopeProvider`) | Calls require binding to an Alibaba Cloud CHINA-site account with real-name verification; `GET /v1/models` accepts garbage tokens so validation uses a 1-token chat probe; retired models answer 429 "insufficient balance" (#581). |
| `modelscopeintl` | ModelScope International (Alibaba) | Keyed | Native (`ModelScopeIntlProvider`) | The modelscope.ai site: separate accounts, host and model ids from `modelscope`. Free daily credits (200 for the login + 50 for a linked Alibaba Cloud account, 0.5 to 2 per call); the Alibaba Cloud account must pass identity verification. Non-commercial, no SLA (#2325). |
| `qianfan` | Baidu Qianfan | Keyed | OpenAI-compat | Paid. Baidu no longer lists the free ERNIE-Speed/Lite/Tiny offer (#2617). Chinese real-name auth required (#936). |
| `volcengine` | Volcengine Ark (ByteDance) | Keyed | OpenAI-compat | Recurring daily per-model reward quota of 2M tokens/day/model for individual developers, on top of a one-time 500K new-user grant; real-name auth required (#936). |
| `longcat` | LongCat (Meituan) | Keyed | OpenAI-compat | Daily free quota; exception among the Chinese providers — email signup works from outside mainland China. Also speaks Anthropic wire at `/anthropic` (unused here) (#936). |
| `xfyun` | iFlytek Spark | Keyed | OpenAI-compat | Auth is the console APIPassword as a Bearer token; the Lite model is the documented free one; no published token/QPS ceiling (#936). |
| `aihorde` | AI Horde | Keyless (anonymous sentinel `0000000000`; registered key raises queue priority) | Native (`AIHordeProvider`) | Community volunteer workers via queue-based proxy: max_tokens >= 16, stop must be array, no tools, usage reported as kudos, 120s timeout, no upstream streaming (#345). Native v2 image generation also accepts one `source_image` for img2img editing. |
| `nexroute` | NexRoute | Keyed | OpenAI-compat subclass (`NexRouteProvider`) | E-mail signup, no card; pinned free `granite-4.0-h-micro` chat and `bge-base-en-v1.5` embeddings share 100K tokens / 200 requests per account per UTC day (public config/docs checked 2027-01-01, live key not yet verified). Public `/v1/models` also lists paid models, so other ids are refused before fetching; no documented authenticated key-validation endpoint, so key validity stays unknown rather than spending daily quota. Catalog-only rows (#2759). |
| `custom` | Custom (OpenAI-compatible) | User-supplied base URL stored per `api_keys` row | OpenAI-compat built per key via `resolveProvider()` | Registered placeholder keeps `getProvider('custom')`/`hasProvider('custom')` well-behaved; 120s timeout for slow local runtimes (llama.cpp, vLLM, LM Studio) (#145). |

## Custom endpoint groups

Custom endpoints can be filed under a **group** you name (#1176): set it in the **Group** field when adding an endpoint, or later from **Edit key**. The group belongs to the endpoint, so every key in that endpoint's pool moves with it, and a key added later joins the same group. Blank means the default **Custom (OpenAI-compatible)** group.

- **Keys page** – each group gets its own section with a `#handle` badge (the label slugified: `Work relays` → `#work-relays`). The section's switch turns on or off only that group's endpoints.
- **Requests** – add the handle after a model id to keep a request inside the group: `custom:deepseek-v3.1#work-relays` (or `deepseek-v3.1#work-relays`) routes and fails over only across the group's endpoints that serve that model. An endpoint's own handle (`custom:deepseek-v3.1#relay-a.example.com-v1`) still pins a single endpoint and wins if a group has the same name.
- **API** – `GET /api/keys` returns `groupLabel`; `PATCH /api/keys/:id` and `POST /api/keys/custom` accept `groupLabel` (`""` clears it); `PATCH /api/keys/platform/custom` accepts `group` (a label, or `null` for the ungrouped endpoints) to narrow the on/off sweep.

## Related history

- Moonshot direct integration and MiniMax direct were dropped in `migrateModelsV4` (paid-only / superseded by the OpenRouter route).
- Hugging Face was dropped in V4 ("tool-call format issues") and re-added in V13 through the Inference Providers meta-router.
- Chutes was evaluated for V11 and dropped: every model returned 402 requiring a non-zero balance, conflicting with the project's no-card criterion.
