import type { Platform } from '@freellmapi/shared/types.js';
import type { BaseProvider } from './base.js';
import { GoogleProvider } from './google.js';
import { OpenAICompatProvider } from './openai-compat.js';
import { CohereProvider } from './cohere.js';
import { TavilyProvider } from './tavily.js';
import { ExaProvider } from './exa.js';
import { FirecrawlProvider } from './firecrawl.js';
import { LinkupProvider } from './linkup.js';
import { ParallelProvider } from './parallel.js';
import { KeenableProvider } from './keenable.js';
import { OutcrawlProvider } from './outcrawl.js';
import { TinyFishProvider } from './tinyfish.js';
import { LlmKiwiProvider } from './llmkiwi.js';
import { KeylessDecisionProvider } from './decision-only.js';
import { CloudflareProvider } from './cloudflare.js';
import { AIHordeProvider } from './aihorde.js';
import { ModelScopeProvider } from './modelscope.js';
import { PollinationsProvider } from './pollinations.js';
import { ZhipuProvider } from './zhipu.js';
import { PuterProvider } from './puter.js';
import { NutrientProvider } from './nutrient.js';
import { SailProvider } from './sail.js';
import { AclideProvider } from './aclide.js';
import { SpekaProvider } from './speka.js';
import { KenariProvider } from './kenari.js';
import { KiosAPIProvider } from './kiosapi.js';
import { TyphoonProvider } from './typhoon.js';
import { PlugskyProvider } from './plugsky.js';
import { InferbaseProvider } from './inferbase.js';
import { SimpleLLMProvider } from './simplellm.js';
import { LlmtrProvider } from './llmtr.js';
import { GizmoProvider } from './gizmo.js';
import { BlockRunProvider } from './blockrun.js';
import { MoondreamProvider } from './moondream.js';
import { JamaiProvider } from './jamai.js';
import { NabhProvider } from './nabh.js';
import { ZroProvider } from './zro.js';
import { NovaiProvider } from './novai.js';
import { ApifyProvider } from './apify.js';
import { HFSpacesProvider } from './hfspaces.js';
import { DailyGateway } from './daily-gateways.js';
import { FreeInferenceProvider } from './freeinference.js';
import { FreeModelProvider } from './freemodel.js';
import { ElectronHubProvider } from './electronhub.js';
import { ExperientialProvider } from './experiential.js';
import { Router9Provider } from './router9.js';
import { SeptorProvider } from './septor.js';
import { ClodProvider } from './clod.js';
import { SpeechifyProvider } from './speechify.js';
import { VarosityProvider } from './varosity.js';
import { SpecialistProvider } from './cloudinary-nyckel.js';
import { SpeechFlowProvider } from './speechflow.js';
import { SttAiProvider } from './sttai.js';
import { MeldportProvider } from './meldport.js';
import { SixtyDbProvider } from './sixtydb.js';
import { RimeProvider } from './rime.js';
import { TypecastProvider, CartesiaProvider } from './voice-gateways.js';
import { SilvrProvider } from './silvr.js';
import { FreeTtsProvider } from './freetts.js';
import { FreeAiProvider } from './freeai.js';
import { RoboflowProvider } from './roboflow.js';
import { BlazeProvider } from './blaze.js';
import { LucidityProvider } from './lucidity.js';
import { AirforceProvider } from './airforce.js';
import { DreamPromptingProvider } from './dreamprompting.js';
import { WaterfallProvider } from './waterfall.js';
import { LogfareProvider } from './logfare.js';
import { BeatApiProvider } from './beatapi.js';
import { ApinexProvider } from './apinex.js';
import { OnomeoProvider } from './onomeo.js';
import { IteraComputeProvider } from './iteracompute.js';
import { SerpSearchProvider } from './serpsearch.js';
import { BraveProvider } from './brave.js';
import { SerpApiProvider } from './serpapi.js';
import { SerperProvider } from './serper.js';
import {
  ElevenLabsProvider, FishProvider, UnrealSpeechProvider, SmallestAiProvider, CambAiProvider,
  DeepgramProvider, GladiaProvider, AssemblyAiProvider, SpeechmaticsProvider, RevAiProvider,
  PineconeProvider, JinaProvider,
  OcrSpaceProvider, DatalabProvider, LlamaParseProvider, VeryfiProvider,
  RetellProvider, ReplicateProvider,
} from './media-providers.js';

const providers = new Map<Platform, BaseProvider>();

function register(provider: BaseProvider) {
  providers.set(provider.platform, provider);
}

// Google - unique Gemini API format. Gemma reasoning variants take 20-60s on
// cold start; the default 15s false-flags them as broken. 60s covers the
// bulk; per-call overrides via CompletionOptions.timeoutMs still win.
register(new GoogleProvider({ timeoutMs: 60_000 }));
register(new KeylessDecisionProvider('halx', 'HAL-X'));
register(new KeylessDecisionProvider('aisense', 'AI SENSE'));
register(new KeylessDecisionProvider('classifierdev', 'classifier.dev'));
register(new KeylessDecisionProvider('tanod', 'Tanod'));
register(new NutrientProvider());

// Groq - OpenAI-compatible
register(new OpenAICompatProvider({
  platform: 'groq',
  name: 'Groq',
  baseUrl: 'https://api.groq.com/openai/v1',
}));

// Cerebras - OpenAI-compatible
register(new OpenAICompatProvider({
  platform: 'cerebras',
  name: 'Cerebras',
  baseUrl: 'https://api.cerebras.ai/v1',
}));

// Sail Research — its stable API is /v1/responses and all calls are submitted
// as background jobs, then polled. The dedicated adapter translates terminal
// Responses objects back to Chat Completions and handles flex-only models.
// Sail grants $5 in free credits every month when a payment method is attached;
// usage beyond that grant is pay-as-you-go. Live-tested 2026-09-01. Model rows
// stay in Oracle so the existing Premium-now / Free-after-30-days gate applies.
register(new SailProvider());
register(new PuterProvider());
register(new AclideProvider());
register(new SpekaProvider());
register(new KenariProvider());
register(new KiosAPIProvider());
register(new TyphoonProvider());
register(new PlugskyProvider());
register(new InferbaseProvider());
register(new SimpleLLMProvider());
register(new LlmtrProvider());
register(new GizmoProvider());
register(new BlockRunProvider());
register(new MoondreamProvider());
register(new JamaiProvider());
register(new NabhProvider());
register(new ZroProvider());
register(new NovaiProvider());
register(new ApifyProvider());
register(new HFSpacesProvider());
register(new FreeInferenceProvider());
register(new DailyGateway('meganova'));
register(new DailyGateway('voidai'));
register(new DailyGateway('munito'));
register(new DailyGateway('kado'));
register(new FreeModelProvider());
register(new BeatApiProvider());
register(new ApinexProvider());
register(new OnomeoProvider());
// IteraCompute (#1649): free OpenAI-compatible gateway, one account-wide
// monthly token allowance; no free credential probe (see adapter docs).
register(new IteraComputeProvider());
register(new SerpSearchProvider());
register(new BraveProvider());
// #2234: SerpApi and Serper.dev — no-probe search platforms; the first real
// search confirms the key (same shape as SerpSearch).
register(new SerpApiProvider());
register(new SerperProvider());

// Free-plan grants are shared wallets, not free credits per model. Eligibility
// and tested model rows belong in Oracle, never in bundled DB migrations.
register(new ElectronHubProvider());
register(new ExperientialProvider());
// Router9 has shared monthly credits; Septor's zero-price models share daily
// quota (its signup credit is one-time). Model rows live only in Oracle so
// the existing Premium-now / Free-after-30-days gate remains authoritative.
register(new Router9Provider());
register(new SeptorProvider());
register(new ClodProvider());
register(new SpeechifyProvider());
register(new VarosityProvider());
register(new RimeProvider());
register(new SpeechFlowProvider());
register(new SpecialistProvider('cloudinary', 'Cloudinary'));
register(new SpecialistProvider('nyckel', 'Nyckel'));
register(new SpecialistProvider('replicavox', 'Replicavox'));
register(new SttAiProvider());
register(new MeldportProvider());
register(new SixtyDbProvider());
register(new TypecastProvider());
register(new CartesiaProvider());
register(new SilvrProvider());
register(new FreeTtsProvider());
register(new FreeAiProvider());
register(new BlazeProvider());
register(new RoboflowProvider());
// Five more OpenAI-compatible gateways. Each pins the response model to the
// requested route (502 on substitution); rows stay in the hosted catalog.
register(new LucidityProvider());
register(new AirforceProvider());
register(new DreamPromptingProvider());
register(new WaterfallProvider());
register(new LogfareProvider());

// B.AI — OpenAI-compatible gateway. Provider support is first-class, but the
// only free catalog row currently published is a limited-time 0-credit promo;
// keep commercial eligibility in the hosted catalog rather than seeding it.
register(new OpenAICompatProvider({
  platform: 'bai',
  name: 'B.AI',
  baseUrl: 'https://api.b.ai/v1',
}));

// AnyAPI - OpenAI-compatible gateway (anyapi.ai). Free tier (checked against
// anyapi.ai/pricing 2026-08-10): $0, no card, recurring — but the binding limit
// is 100K TOKENS PER DAY, and only "free and basic" models are in scope. AnyAPI
// publishes no RPM/RPD numbers at all; the 20 RPM / 200 RPD figures in #732 are
// OpenRouter's, not AnyAPI's, so nothing here asserts a request rate.
//
// Model rows are NOT seeded here or in migrations — they are authored in the
// hosted catalog and arrive via catalog-sync once the platform is registered
// (see services/catalog-sync.ts, which gates on hasProvider). The ids proposed
// in #732 (meta-llama/llama-3.3-70b-instruct:free, qwen/qwen3-coder:free,
// nvidia/nemotron-3-ultra-550b-a55b:free, google/gemma-4-26b-a4b-it:free) came
// from a third-party list and are UNVERIFIED against the live /v1/models, which
// needs a key; treat them as candidates for catalog authoring, where a bad id
// is caught by the health check instead of shipped as a default.
register(new OpenAICompatProvider({
  platform: 'anyapi',
  name: 'AnyAPI',
  baseUrl: 'https://api.anyapi.ai/v1',
}));

// PowerTokens — OpenAI-compatible gateway (https://api.powertokens.ai/v1).
// Free model glm-4.7-flash: $0 / 1M in + out (0 Credits) on the Models UI
// (contributor-verified 2026-10-22). Re-tested 2026-11-10 with an unrestricted
// key: authenticated GET /v1/models lists it (84 ids), non-streaming chat 200
// in ~2.6s, streaming SSE 200 in ~3.6s. Upstream returns 429 code 1305
// ("temporarily overloaded") under load; the router's normal 429 cooldown
// handles it. Keys can be restricted per model in the PowerTokens dashboard,
// which surfaces as 403 token_model_forbidden. RPM/RPD/TPD unpublished, so the
// row lives only in the hosted catalog (premium now, free after 30 days), the
// same pattern as anyapi/bai. Default 60s timeout is enough.
register(new OpenAICompatProvider({
  platform: 'powertokens',
  name: 'PowerTokens',
  baseUrl: 'https://api.powertokens.ai/v1',
}));

// cheapllm.shop - OpenAI-compatible host for a single model,
// deepseek-v4.1-flash-1017 (https://cheapllm.shop/v1). Free tier per
// https://cheapllm.shop/docs#free-tier (checked 2026-11-10): free with no rate
// limit during the beta, then a permanent free tier of at least 5,000 input +
// 1,000 output tokens per rolling hour per account; email sign-up, no card.
// When busy it queues and retries instead of answering 429, and the model
// reasons before answering, so allow 180s. GET /v1/models is public without a
// key but answers 401 when a bad key is sent, so the default validation probe
// is meaningful and free. Model rows live in the hosted catalog.
register(new OpenAICompatProvider({
  platform: 'cheapllm',
  name: 'cheapllm.shop',
  baseUrl: 'https://cheapllm.shop/v1',
  timeoutMs: 180_000,
}));

// LLM.kiwi - free plan serves `auto` and `hrllm` (see llmkiwi.ts for the key
// check). Model rows live in the hosted catalog.
register(new LlmKiwiProvider());

// TokenReply - OpenAI-compatible relay (https://api.tokenreply.com/v1). Its one
// roster mixes free, trial and paid models, so only live-verified free ids go
// in the hosted catalog (no migration seed). Some free ids answer 403
// access_denied unless the account has linked Discord. GET /v1/models answers
// 401 with no key or a bad key, so the default validation probe is meaningful
// and free. Several free routes are reasoning models (5-7s for a one-word
// answer on 2026-11-23), so allow 60s.
register(new OpenAICompatProvider({
  platform: 'tokenreply',
  name: 'TokenReply',
  baseUrl: 'https://api.tokenreply.com/v1',
  timeoutMs: 60_000,
}));

// AMD Radeon Cloud TokenFactory — the shared Model API is OpenAI-compatible
// and its current public roster is free without consuming GPU-instance
// credits. Public models are experimental and may rotate, so their ids remain
// in the hosted catalog rather than migrations. Both current models reject
// parallel tool calls; long reasoning requests may run for up to ten minutes.
register(new OpenAICompatProvider({
  platform: 'radeon',
  name: 'AMD Radeon Cloud',
  baseUrl: 'https://developer.amd.com.cn/radeon/api/v1',
  forceSingleToolCall: true,
  timeoutMs: 600_000,
}));

// AMD Tokenlab — OpenAI-compatible gateway (https://api.tokenlab.amd.com/v1).
// Free tier with per-key rate limiting; model rows live in the hosted catalog.
register(new OpenAICompatProvider({
  platform: 'tokenlab',
  name: 'AMD Tokenlab',
  baseUrl: 'https://api.tokenlab.amd.com/v1',
}));

// SambaNova was dropped in V23 (June 2026): the free tier is permanently gone.
// The always-free tier was retired in early 2025 for a one-time $5 trial
// credit (expires in 3 months); once it lapses, every chat call 402s
// "payment method required" with no recurring no-card path back. #2234 asked
// for a SambaNova entry too, but the same caveat ("do not add a payment
// method") and the 402 wall rule it out; noted in the #2234 PR.

// ── #2234 OpenAI-compatible chat gateways ────────────────────────────
// Plain OpenAI-compatible /chat/completions providers; model rows live in
// the hosted catalog (premium now, free after the 30-day model-age gate).
// No free-tier claims are made here, so none carry quota probes.

// W&B Inference — Weights & Biases' OpenAI-compatible inference endpoint
// (https://api.inference.wandb.ai/v1).
register(new OpenAICompatProvider({
  platform: 'wandb',
  name: 'W&B Inference',
  baseUrl: 'https://api.inference.wandb.ai/v1',
}));

// VoidAI — OpenAI-compatible gateway (https://api.voidai.app/v1).
register(new OpenAICompatProvider({
  platform: 'voidai',
  name: 'VoidAI',
  baseUrl: 'https://api.voidai.app/v1',
}));

// Regolo.ai — OpenAI-compatible gateway (https://api.regolo.ai/v1).
register(new OpenAICompatProvider({
  platform: 'regolo',
  name: 'Regolo.ai',
  baseUrl: 'https://api.regolo.ai/v1',
}));

// Runcrate — OpenAI-compatible gateway (https://api.runcrate.ai/v1).
register(new OpenAICompatProvider({
  platform: 'runcrate',
  name: 'Runcrate',
  baseUrl: 'https://api.runcrate.ai/v1',
}));

// Mixlayer — OpenAI-compatible gateway (https://models.mixlayer.ai/v1).
register(new OpenAICompatProvider({
  platform: 'mixlayer',
  name: 'Mixlayer',
  baseUrl: 'https://models.mixlayer.ai/v1',
}));

// Gonka Broker — OpenAI-compatible proxy (https://proxy.gonkabroker.com/v1).
register(new OpenAICompatProvider({
  platform: 'gonka',
  name: 'Gonka Broker',
  baseUrl: 'https://proxy.gonkabroker.com/v1',
}));

// MegaNova AI — OpenAI-compatible gateway (https://api.meganova.ai/v1).
register(new OpenAICompatProvider({
  platform: 'meganova',
  name: 'MegaNova AI',
  baseUrl: 'https://api.meganova.ai/v1',
}));

// Bluesminds — OpenAI-compatible gateway (https://api.bluesminds.com/v1).
register(new OpenAICompatProvider({
  platform: 'bluesminds',
  name: 'Bluesminds',
  baseUrl: 'https://api.bluesminds.com/v1',
}));

// MNN — OpenAI-compatible gateway (https://api.mnnai.ru/v1).
register(new OpenAICompatProvider({
  platform: 'mnn',
  name: 'MNN',
  baseUrl: 'https://api.mnnai.ru/v1',
}));

// NagaAI — OpenAI-compatible gateway (https://api.naga.ac/v1).
register(new OpenAICompatProvider({
  platform: 'nagaai',
  name: 'NagaAI',
  baseUrl: 'https://api.naga.ac/v1',
}));

// ── #2234 dedicated media platforms ────────────────────────────────────
// Registration-only, no-probe: none of these documents a no-cost credential
// probe that does not generate billable work, so key validity is established
// by the first real request of the kind and model rows live in the signed
// catalog. Base URLs: ElevenLabs https://api.elevenlabs.io/v1, Fish
// https://api.fish.audio/v1, Unreal Speech https://api.v7.unrealspeech.com,
// Smallest AI https://api.smallest.ai/waves/v1, Camb.ai
// https://client.camb.ai/apis, Deepgram https://api.deepgram.com/v1, Gladia
// https://api.gladia.io/audio/text/audio-transcription, AssemblyAI
// https://api.assemblyai.com/v2, Speechmatics https://asr.api.speechmatics.com/v2,
// Rev AI https://api.rev.ai/speechtotext/v1, Pinecone
// https://api.pinecone.io/embed, Jina https://api.jina.ai/v1/embeddings,
// OCR.space https://api.ocr.space/parse/image, Datalab
// https://www.datalab.to/api/v1, LlamaParse https://api.cloud.llamaindex.ai/api/v1,
// Veryfi https://api.veryfi.com/api/v7, Retell https://api.retellai.com,
// Replicate https://api.replicate.com/v1.

register(new ElevenLabsProvider());
register(new FishProvider());
register(new UnrealSpeechProvider());
register(new SmallestAiProvider());
register(new CambAiProvider());
register(new DeepgramProvider());
register(new GladiaProvider());
register(new AssemblyAiProvider());
register(new SpeechmaticsProvider());
register(new RevAiProvider());
register(new PineconeProvider());
register(new JinaProvider());
register(new OcrSpaceProvider());
register(new DatalabProvider());
register(new LlamaParseProvider());
register(new VeryfiProvider());
register(new RetellProvider());
register(new ReplicateProvider());

// NVIDIA NIM - OpenAI-compatible. Several NIM models reject parallel tool calls
// ("This model only supports single tool-calls at once!"), so pin
// parallel_tool_calls to false when tools are present. See issue #255.
// Reasoning models (deepseek-v4-pro, llama-4-maverick, llama-3.1/3.3-70b) take
// 30-60s on cold start; the default 15s false-flags them as broken. 180s:
// NIM sends SSE headers instantly, then prefills 100k-token prompts for
// minutes before the first byte, and this value doubles as the streaming
// first-byte grace budget (#584). Env-tunable via PROVIDER_TIMEOUT_NVIDIA.
register(new OpenAICompatProvider({
  platform: 'nvidia',
  name: 'NVIDIA NIM',
  baseUrl: 'https://integrate.api.nvidia.com/v1',
  forceSingleToolCall: true,
  timeoutMs: 180_000,
}));

// Mistral - OpenAI-compatible
register(new OpenAICompatProvider({
  platform: 'mistral',
  name: 'Mistral',
  baseUrl: 'https://api.mistral.ai/v1',
}));

// OpenRouter - OpenAI-compatible with extra headers
register(new OpenAICompatProvider({
  platform: 'openrouter',
  name: 'OpenRouter',
  baseUrl: 'https://openrouter.ai/api/v1',
  extraHeaders: {
    'HTTP-Referer': 'http://localhost:3001',
    'X-Title': 'FreeLLMAPI',
  },
  // #1403: OpenRouter reports the key's real credit balance and hard limit on
  // its key-info endpoint (outside /api/v1). limit/remaining are USD amounts
  // when set; null means the key is on the free tier with no credit cap, so
  // the probe records whatever pair the endpoint actually fills.
  quotaProbe: {
    url: 'https://openrouter.ai/api/v1/key',
    metric: 'credits',
    limitFields: ['limit'],
    remainingFields: ['limit_remaining'],
    notes: 'openrouter key-info: USD credit (limit/limit_remaining)',
  },
}));

// GitHub Models was retired upstream on 30 July 2026 (#549): models.github.ai
// now answers every request with 200 "OK" in plain text, so a registered
// adapter only produced fake-healthy keys and broken streams (#1557). The
// provider is gone; migration 20261017_000002 removes leftover rows.

// Cohere - OpenAI-compatible via Cohere compatibility endpoint
register(new CohereProvider());
// Web search APIs (#1174). They serve /v1/search and the agents' web_search
// tools, never chat (see providers/search-only.ts); they are registered so
// their keys can be added and health-checked like every platform.
register(new TavilyProvider());
register(new ExaProvider());
register(new FirecrawlProvider());
register(new LinkupProvider());
// Keyless: anonymous Search MCP by default, REST API with a real key.
register(new ParallelProvider());
// Keyless: public endpoint by default, the keyed endpoint with a real key.
register(new KeenableProvider());
register(new OutcrawlProvider());
register(new TinyFishProvider());

// Cloudflare Workers AI - OpenAI-compatible endpoint (key = "account_id:token")
register(new CloudflareProvider());

// Zhipu (Z.ai / bigmodel.cn) - OpenAI-compatible. ZhipuProvider is stock
// openai-compat chat routing plus console autodetect: the domestic
// open.bigmodel.cn host stays the default, and a key it rejects is re-probed
// against the global api.z.ai host during validation instead of being written
// off as invalid (the two consoles don't share a key namespace).
//
// glm-4.7-flash is a hidden-reasoning model: it burns through a long
// reasoning_content before the first answer byte (live-probed 41s TTFB on a
// one-word completion, 2026-07-11), and Zhipu buffers that phase even when
// streaming — so the default 15s timeout aborted every attempt. 60s covers
// the observed worst case with headroom.
register(new ZhipuProvider({ timeoutMs: 60_000 }));

// Hugging Face Inference Providers router — re-added in V13. The V4 removal
// reason ("tool-call format issues") was the legacy serverless route that
// emitted tool calls as text; the new router.huggingface.co meta-router
// uses each backend's native protocol then normalizes the response.
// Recurring $0.10/mo router credit on the free tier, no card required.
register(new OpenAICompatProvider({
  platform: 'huggingface',
  name: 'HuggingFace Router',
  baseUrl: 'https://router.huggingface.co/v1',
}));

// Moonshot direct integration was dropped in V4 (paid-only); MiniMax direct
// was dropped in V4 (superseded by the OpenRouter route).

// Ollama Cloud — OpenAI-compatible. Free plan: 1 concurrent model, 5h session
// caps, GPU-time-based quota (not per-token). Many catalog models on the
// /v1/models list are subscription-only — Free returns 403 with an explicit
// "this model requires a subscription" message. Catalog rows are filtered to
// confirmed-Free entries.
//
// Frontier reasoning models (glm-4.7, kimi-k2-thinking, cogito-2.1:671b)
// regularly take 30-90s on Ollama Cloud Free, so the timeout is bumped from
// the default 15s. Ollama returns reasoning in `message.reasoning` (not
// `reasoning_content`) — handled by normalizeChoices.
register(new OpenAICompatProvider({
  platform: 'ollama',
  name: 'Ollama Cloud',
  baseUrl: 'https://ollama.com/v1',
  timeoutMs: 120000,
}));

// Kilo AI Gateway — OpenAI-compatible aggregator. Kilo documents anonymous
// (keyless) access for `:free` routes, rate-limited 200 req/hr per IP — so this
// is registered `keyless: true`: the provider omits the Authorization header and
// the Keys page stores a sentinel row so routing treats it as configured. Free
// prompts/outputs are logged for training. validateUrl points at the gateway's
// real model list (`/api/gateway/models`, no `/v1`) which answers GET keyless;
// the `/v1/models` path only accepts POST (405). Probe before adding catalog
// rows — most named "free" routes eventually transition to paid.
register(new OpenAICompatProvider({
  platform: 'kilo',
  name: 'Kilo Gateway',
  baseUrl: 'https://api.kilo.ai/api/gateway/v1',
  validateUrl: 'https://api.kilo.ai/api/gateway/models',
  keyless: true,
}));

// Pollinations — OpenAI-compatible recurring shared-capacity tier. The legacy
// text.pollinations.ai host returned 502 in the July 2026 audit; publishable
// keys now use the unified gen.pollinations.ai endpoint. Free capacity accrues
// at one pollen per IP per hour, so chat requires a real publishable key.
// Dedicated PollinationsProvider (not plain OpenAICompatProvider) because
// GET /v1/models is public — it answers 200 for a revoked key — so validation
// probes the authenticated /account/key instead; see providers/pollinations.ts
// and issue #608.
register(new PollinationsProvider());

// LLM7.io — OpenAI-compatible aggregator. 100 req/hr free; anonymous access
// also works for basic models. Wraps a handful of upstream models behind one
// token (GPT-OSS, Llama 3.1 Turbo via Meta, Codestral via Mistral, Ministral,
// GLM-4.6V-Flash).
register(new OpenAICompatProvider({
  platform: 'llm7',
  name: 'LLM7',
  baseUrl: 'https://api.llm7.io/v1',
}));

// OpenCode Zen — OpenAI-compatible gateway (https://opencode.ai/zen/v1), same
// adapter as Groq/OpenRouter. A handful of promotional models are free for a
// limited time; they need a free account key from https://opencode.ai/auth
// (no card required — billing only applies to paid models). The free roster is
// trial-only and prompts/outputs may be used to improve the models, so we seed
// just the docs-confirmed free IDs (migrateModelsV18) with conservative limits.
// Since 2026-09 the free roster is locked to the OpenCode client (#1249): every
// free model answers 403 FreeTierError "OpenCode's free tier can only be used
// from within OpenCode" on a valid key, and sending the OpenCode client headers
// (#1204, reverted) does not change that. The catalog disables the free rows;
// the provider stays registered for keys on OpenCode's paid models.
register(new OpenAICompatProvider({
  platform: 'opencode',
  name: 'OpenCode Zen',
  baseUrl: 'https://opencode.ai/zen/v1',
}));

// OVHcloud AI Endpoints — OpenAI-compatible. Two free modes: anonymous
// (documented 2 req/min per IP per model — observed even stricter across
// models in practice) and authenticated (400 req/min), but an API key
// requires a Public Cloud project with a payment method on file, so the
// keyless row is the no-card path this catalog ships. Live-probed keyless
// 2026-06-10: structured tool_calls on gpt-oss-120b and
// Meta-Llama-3_3-70B-Instruct. OVH reserves the right to add token caps;
// individual models get deprecated on notice. See migrateModelsV26.
register(new OpenAICompatProvider({
  platform: 'ovh',
  name: 'OVH AI Endpoints',
  baseUrl: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1',
  keyless: true,
}));

// Agnes AI (Sapiens AI) — OpenAI-compatible, backed by LiteLLM + vLLM. Its
// proprietary Agnes models are currently served at $0/token: live-probed
// 2026-06-15, the LiteLLM cost headers (x-litellm-response-cost-original) come
// back 0.0 with no credit drain, so usage is genuinely free rather than a
// one-time signup-credit grant. The $0 is promotional ("previously $X" /
// "during this period"), and there is a paid Token/Unlimited subscription
// underneath, so watch for reversion to paid. ~30 concurrent requests succeed
// before 429s (no documented RPM/RPD). Free key from platform.agnes-ai.com,
// no card. Catalog rows live in the catalog (premium → age into free); not
// shipped as freeapi model migrations.
// agnes-2.0-flash reasons before answering (live-probed 20s TTFB on a
// one-word completion, 2026-07-11), so the default 15s timeout aborted it;
// 60s matches the other reasoning-hosting platforms.
register(new OpenAICompatProvider({
  platform: 'agnes',
  name: 'Agnes AI',
  baseUrl: 'https://apihub.agnes-ai.com/v1',
  timeoutMs: 60_000,
}));

// Chutes was evaluated for V11 and dropped: probe with a free-tier key
// returned 402 on every model — "Quota exceeded and account balance is
// $0.0, please pay with fiat or send tao". The "free" tier requires a
// non-zero balance, which conflicts with the project's no-card criterion.

// Reka — OpenAI-compatible (api.reka.ai/v1). No longer free for new accounts
// (#1202): Reka's FAQ now requires prepaid credits and a $0 balance answers
// P001 Insufficient Balance. Accounts that still hold credit keep working
// (both models answered 200 on 2026-09-17), so the provider stays registered;
// the old `reka-flash` id 404s and is disabled in the catalog.
// The OpenAI-compatible /v1/models lists two models:
// reka-flash-3 (text reasoning) and reka-edge-2603 (natively multimodal —
// accepts image/video input). Balance is dashboard-only (no credits API).
// Catalog rows live in the catalog (premium → age into free); they are NOT
// shipped as freeapi model migrations.
register(new OpenAICompatProvider({
  platform: 'reka',
  name: 'Reka',
  baseUrl: 'https://api.reka.ai/v1',
}));

// SiliconFlow — OpenAI-compatible (api.siliconflow.com/v1). Registered mainly
// for its FREE generative-media models (FLUX.1-schnell image, CosyVoice2 TTS),
// which route via services/media.ts; OpenAI-compatible chat is supported too.
// Key from siliconflow.com, no card; validateKey uses GET /v1/models (200 with
// a valid key). Catalog rows live in the catalog (premium → age into free).
register(new OpenAICompatProvider({
  platform: 'siliconflow',
  name: 'SiliconFlow',
  baseUrl: 'https://api.siliconflow.com/v1',
  // #1403: SiliconFlow reports the account's credit balance on
  // GET /v1/user/info (data.balance = gift credit, data.totalBalance = gift +
  // charge; values arrive as numeric strings in CNY). There is no limit field,
  // so the probe records remaining only — a real number beats parseBudget's 0
  // for this pool.
  quotaProbe: {
    url: 'https://api.siliconflow.com/v1/user/info',
    metric: 'credits',
    limitFields: [],
    remainingFields: ['totalBalance', 'balance'],
    notes: 'siliconflow user-info: CNY credit balance (totalBalance)',
  },
}));

// Routeway — OpenAI-compatible aggregator (api.routeway.ai/v1). Free models
// carry a ':free' suffix and cost $0; the free pool is rate-limited (docs say
// 20 rpm / 200 rpd, but a live test on 2026-06-26 observed a stricter 5 rpm).
// Cloudflare in front rejects non-browser User-Agents with error 1010, so a
// browser-style UA is required. Free key from routeway.ai (no card). Catalog
// rows live in the catalog (premium → age into free).
register(new OpenAICompatProvider({
  platform: 'routeway',
  name: 'Routeway',
  baseUrl: 'https://api.routeway.ai/v1',
  extraHeaders: {
    'User-Agent': 'Mozilla/5.0 FreeLLMAPI/1.0',
  },
}));

// BazaarLink — OpenAI-compatible aggregator (bazaarlink.ai/api/v1). The
// 'auto:free' route picks a currently-available zero-cost model (routed to
// deepseek-v4-flash in a 2026-06-26 live test, usage.cost 0); direct model IDs
// are paid, so only 'auto:free' is cataloged. Free key from bazaarlink.ai
// (no card, supports agent self-registration). Reasoning models can consume a
// tiny max_tokens internally, so default to a non-trivial output cap.
register(new OpenAICompatProvider({
  platform: 'bazaarlink',
  name: 'BazaarLink',
  baseUrl: 'https://bazaarlink.ai/api/v1',
}));

// AINative Studio — OpenAI-compatible aggregator (api.ainative.studio/api/v1).
// No free tier: its pricing page lists paid plans only (#2019), so the setup
// checklist stops suggesting it to new users. Bearer auth works (X-API-Key
// also accepted). Catalog rows live in the catalog (premium → age into free).
register(new OpenAICompatProvider({
  platform: 'ainative',
  name: 'AINative Studio',
  baseUrl: 'https://api.ainative.studio/api/v1',
}));

// Aion Labs — OpenAI-compatible aggregator (api.aionlabs.ai/v1). Free key from
// aionlabs.ai (no card); recurring free availability is catalog-managed so
// premium users see rows immediately and free users get them after 30 days.
register(new OpenAICompatProvider({
  platform: 'aion',
  name: 'Aion Labs',
  baseUrl: 'https://api.aionlabs.ai/v1',
}));

// Requesty — OpenAI-compatible router (router.requesty.ai/v1). Free key from
// requesty.ai (no card); free model rows age into the public monthly catalog
// through the standard 30-day gate.
register(new OpenAICompatProvider({
  platform: 'requesty',
  name: 'Requesty',
  baseUrl: 'https://router.requesty.ai/v1',
}));

// NavyAI — OpenAI-compatible unified API (api.navy/v1). Free key from the
// Discord-backed dashboard; the free plan is 150K tokens/day and 20 RPM.
// Live smoke tests required an explicit User-Agent header.
register(new OpenAICompatProvider({
  platform: 'navy',
  name: 'NavyAI',
  baseUrl: 'https://api.navy/v1',
  extraHeaders: {
    'User-Agent': 'FreeLLMAPI/1.0',
  },
}));

// NaraRouter — OpenAI-compatible aggregator (router.bynara.id/v1). Free plan
// requires a no-card API key plus Telegram channel/link verification. Live
// probed 2026-07-09: `mistral-large`, `mistral-medium-3-5`, and `tencent-hy3`
// answered 200 with a zero-balance account; the rest of /v1/models was
// credit- or plan-gated. Catalog rows live in the Oracle catalog (premium now,
// free after the 30-day model-age gate).
register(new OpenAICompatProvider({
  platform: 'nara',
  name: 'NaraRouter',
  baseUrl: 'https://router.bynara.id/v1',
}));

// SEA-LION (AI Singapore) — OpenAI-compatible first-party API (api.sea-lion.ai/v1).
// Free key from sea-lion.ai (Google sign-in, no card, no region wall); recurring
// free tier at 10 RPM. Catalog rows live in the Oracle catalog (premium now, free
// after the 30-day model-age gate).
register(new OpenAICompatProvider({
  platform: 'sealion',
  name: 'SEA-LION',
  baseUrl: 'https://api.sea-lion.ai/v1',
}));

// OrcaRouter — OpenAI-compatible aggregator (api.orcarouter.ai/v1). Free key
// from orcarouter.ai (no card, `sk-orca-` prefix). Recurring rate-limited free
// aliases at $0 (`*-free` ids plus the `orcarouter/free` auto route); limits
// are intentionally unpublished (429 on cap) and free routes never fall back
// to paid models, so a 429 is a clean quota signal, not a wallet risk.
// Live-verified 2026-08-15. Catalog rows live in the Oracle catalog (premium
// now, free after the 30-day model-age gate).
register(new OpenAICompatProvider({
  platform: 'orcarouter',
  name: 'OrcaRouter',
  baseUrl: 'https://api.orcarouter.ai/v1',
}));

// UnoRouter (unorouter.com) — OpenAI-compatible aggregator. The web app is a
// Next.js site at unorouter.com (which redirects /v1/* to the marketing app,
// NOT the API); the real API is api.unorouter.com/v1. Free key from
// unorouter.com (no card); free models carry a `:free` suffix and a per-minute
// rate limit (429 on cap — "1 request(s) every 1 min per account on <model>").
// Live-probed 2026-08-23: GET /v1/models is public (200 with no key) but
// answers 401 "Invalid token" to a wrong key, and chat/completions is 401
// without a key — so the default /v1/models key validation (which sends the
// key) is a real check; no validateUrl override needed. A burst of parallel
// requests trips an account-wide 429 on every :free model for several
// minutes, which is why provider-quota pools the platform as one allowance.
// Catalog rows live in the hosted catalog (premium now, free after the 30-day
// model-age gate).
register(new OpenAICompatProvider({
  platform: 'unorouter',
  name: 'UnoRouter',
  baseUrl: 'https://api.unorouter.com/v1',
}));

// xKiro (xkiro.com) — OpenAI-compatible gateway at api.xkiro.com/v1 (the
// apex serves the same API today, but the docs name api.). Free key from
// xkiro.com (no card). Live-probed 2026-08-23 with a free-plan key: /v1/usage
// reports free_tokens limit_per_day=5,000,000; paid models answer an instant
// 403 "premium model"/"requires a paid account", free ones (Mistral, MiniMax,
// DeepSeek families) answer normally, Qwen was 503 upstream.
// GET /v1/models answers 200 with NO key (public
// catalog), so the default /v1/models key validation would be a false
// positive — validateUrl points at /v1/usage instead, which 401s on a missing
// or invalid ClientApiKey ("Invalid or disabled ClientApiKey"). Accepts
// Authorization: Bearer or x-api-key. Catalog rows live in the hosted catalog
// (premium now, free after the 30-day model-age gate); the ids in #947 are
// unverified against a live account and are candidates for catalog authoring,
// where a bad id is caught by the health check instead of shipped as a default.
register(new OpenAICompatProvider({
  platform: 'xkiro',
  name: 'xKiro',
  baseUrl: 'https://api.xkiro.com/v1',
  validateUrl: 'https://api.xkiro.com/v1/usage',
}));

// ModelScope (魔搭社区, Alibaba) — OpenAI-compatible inference API
// (api-inference.modelscope.cn/v1, Bearer auth). Free tier moved to magic-grain
// (魔粒) metering in 2026-08: ~250 魔粒/day account-wide at ~2 魔粒 per request
// (observed 2026-08-14) ≈ 125 requests/day. Token from
// modelscope.cn/my/myaccesstoken, BUT calls only work
// after binding the ModelScope account to an Alibaba Cloud CHINA-site (cn)
// account with Chinese real-name verification — unbound tokens 401 on every
// call ("please bind your alibaba cloud account before use"). Dedicated
// ModelScopeProvider (not plain OpenAICompatProvider) because GET /v1/models
// answers 200 even for garbage tokens, so key validation needs a 1-token chat
// probe instead — see providers/modelscope.ts.
//
// RETIRED-model gotcha (#581): ModelScope answers requests for retired models
// with `429 insufficient balance (1008)`. isPaymentRequiredError
// (lib/error-classify.ts) reads "insufficient balance" as out-of-credits and
// benches the key ~24h — intentionally NOT special-cased in the shared
// classifier (the string is a genuine payment marker everywhere else). Keep
// retired ids out of the catalog instead; the quota-header path in
// provider-quota.ts keys on response headers, never on that message text.
register(new ModelScopeProvider());

// ── Chinese domestic providers (#922/#923/#924) ─────────────────────────────
// Plain OpenAI-compatible Bearer endpoints, so no dedicated provider class is
// needed. Every one of these requires Chinese real-name verification on the
// cloud account before a key serves traffic (LongCat aside — it takes an email
// signup from outside mainland China). Catalog rows live in the hosted catalog,
// never in a migration, so a free user cannot pick them up from a binary
// upgrade ahead of the premium window.

// Baidu Qianfan (百度千帆). ERNIE-Speed / ERNIE-Lite / ERNIE-Tiny are free via
// pay-as-you-go billing, bounded by rate limits rather than a token balance.
register(new OpenAICompatProvider({
  platform: 'qianfan',
  name: 'Baidu Qianfan',
  baseUrl: 'https://qianfan.baidubce.com/v2',
}));

// Volcengine Ark (火山方舟, ByteDance). Doubao models on a recurring daily
// per-model free reward quota (2M tokens/day/model for individual developers).
register(new OpenAICompatProvider({
  platform: 'volcengine',
  name: 'Volcengine Ark',
  baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
}));

// LongCat (Meituan / 美团). Daily free quota; the platform also speaks the
// Anthropic wire format at /anthropic, which we do not use here.
register(new OpenAICompatProvider({
  platform: 'longcat',
  name: 'LongCat',
  baseUrl: 'https://api.longcat.chat/openai/v1',
}));

// iFlytek Spark (讯飞星火). Auth is the console APIPassword as a Bearer token;
// the Lite model is the free one.
register(new OpenAICompatProvider({
  platform: 'xfyun',
  name: 'iFlytek Spark',
  baseUrl: 'https://spark-api-open.xf-yun.com/v1',
}));

// AI Horde — free, community-powered inference (volunteer workers) via an
// OpenAI-compatible proxy. Dedicated AIHordeProvider (not OpenAICompatProvider)
// because the proxy is queue-based and diverges from the OpenAI contract:
// max_tokens must be >=16, stop must be an array, no tool calling, usage is
// reported as kudos (synthesized into token counts), and calls can take tens of
// seconds (120s timeout, no upstream streaming). Registered keyless so it
// auto-configures and works anonymously (key 0000000000, lowest queue
// priority); a registered aihorde.net key raises priority. See issue #345.
register(new AIHordeProvider());

// Placeholder so getProvider('custom')/hasProvider('custom')/getAllProviders()
// behave — but the real instance is built per-key by resolveProvider(), since
// a custom provider's base URL is user-supplied and lives on the api_keys row.
register(new OpenAICompatProvider({
  platform: 'custom',
  name: 'Custom (OpenAI-compatible)',
  baseUrl: '',
}));

// Locally-hosted inference (llama.cpp / vLLM / Ollama on CPU) can be slow, so
// custom providers get the same extended timeout as Ollama Cloud.
const CUSTOM_PROVIDER_TIMEOUT_MS = 120000;

export function getProvider(platform: Platform): BaseProvider | undefined {
  return providers.get(platform);
}

/**
 * Resolve the provider for a route. Built-in platforms return their registered
 * singleton; the 'custom' platform builds a fresh OpenAICompatProvider bound to
 * the caller-supplied base URL (stored per api_keys row). Returns undefined for
 * a custom provider with no base URL configured.
 */
export function resolveProvider(platform: Platform, baseUrl?: string | null): BaseProvider | undefined {
  if (platform === 'custom') {
    const trimmed = baseUrl?.trim();
    if (!trimmed) return undefined;
    return new OpenAICompatProvider({
      platform: 'custom',
      name: 'Custom (OpenAI-compatible)',
      baseUrl: trimmed,
      timeoutMs: CUSTOM_PROVIDER_TIMEOUT_MS,
    });
  }
  return providers.get(platform);
}

export function getAllProviders(): BaseProvider[] {
  return Array.from(providers.values());
}

export function hasProvider(platform: Platform): boolean {
  return providers.has(platform);
}
