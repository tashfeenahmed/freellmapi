**English** · [简体中文](../../zh-cn/api/01-rest-api.md)

# API reference

[← Back to README](../README.md) · [Documentation index](../README.md)

Any OpenAI-compatible client works (Anthropic / Claude clients too — see [Anthropic / Claude clients](#anthropic--claude-clients)). Base URL `http://localhost:3001/v1`, unified key from the dashboard's Keys page. An interactive OpenAPI viewer covering every proxy endpoint is served at `GET /v1/docs`; the spec itself lives at `GET /v1/openapi.json`.

- [Chat completions](#chat-completions)
- [Routing strategies (`auto:*`)](#routing-strategies-auto)
- [Model listing](#model-listing)
- [Streaming](#streaming)
- [Tool calling](#tool-calling)
- [Gemini Google Search grounding](#gemini-google-search-grounding)
- [Native Gemini API](#native-gemini-api)
- [Ollama emulation](#ollama-emulation)
- [Revocable URL tokens](#revocable-url-tokens)
- [Vision / image input](#vision--image-input)
- [Document attachments](#document-attachments)
- [Images, video & text-to-speech](#images-video--text-to-speech)
- [Fusion (multi-model synthesis)](#fusion-multi-model-synthesis)
- [Response headers](#response-headers)
- [Embeddings](#embeddings)
- [Anthropic / Claude clients](#anthropic--claude-clients)
- [Usage API (`GET /v1/usage`)](#usage-api-get-v1usage)
- [Free-tier budget API](#free-tier-budget-api)
- [Backups API](#backups-api)

## Chat completions

**Python**

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:3001/v1",
    api_key="freellmapi-your-unified-key",
)

resp = client.chat.completions.create(
    model="auto",  # let the router pick; or specify e.g. "gemini-2.5-flash"
    messages=[{"role": "user", "content": "Summarise the fall of Rome in one sentence."}],
)
print(resp.choices[0].message.content)
print("Routed via:", resp.headers.get("x-routed-via"))
```

**curl**

```bash
curl http://localhost:3001/v1/chat/completions \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "hi"}]
  }'
```

## Routing strategies (`auto:*`)

Plain `auto` follows your active fallback chain. Add a suffix to steer a single request instead — no dashboard changes needed:

- `auto:smart` — favor the highest-intelligence models
- `auto:fast` — favor measured speed (throughput and time-to-first-byte)
- `auto:cheap` — budget-leaning; currently the same blend as `balanced` (everything in the pool is already free)
- `auto:reliable` — favor recent success rate
- `auto:balanced` — the default blend (reliability first, speed and intelligence split the rest)

These rank **every enabled model**, ignoring your chain order. Common synonyms resolve too (`auto:fastest`, `auto:speed`, `auto:smartest`, `auto:cheapest`, `auto:budget`, …), and the whole model string is case-insensitive.

```bash
curl http://localhost:3001/v1/chat/completions \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto:fast",
    "messages": [{"role": "user", "content": "hi"}]
  }'
```

`auto:<profile-name>` routes through a named profile's chain instead of the active one, so different tools can use different chains through the same key:

```bash
curl http://localhost:3001/v1/chat/completions \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto:coding",
    "messages": [{"role": "user", "content": "Write a binary search in Rust."}]
  }'
```

An unknown profile name returns a clear `400` rather than silently falling back. Profiles are named fallback chains (see [Features](../../../README.md#features)) — create and switch them from the dashboard; whichever is active is what plain `auto` uses.

## Model listing

`GET /v1/models` lists the whole catalog, including models you cannot call yet, so a client can show what exists as well as what is connected. `?available=true` (aliases `?connected=true`, `?ready=true`) narrows to models that can serve a request now.

Each catalog entry also carries `execution_status`, a live answer to "would a request work right now":

- `ready` — at least one key can actually serve it: enabled, healthy or not yet probed, not scoped away from this model, not on a rate-limit cooldown, and inside its rate and token windows. A key whose `status` is still `unknown` counts as ready, because probing is lazy and a fresh key is usable until something says otherwise.
- `needsKey` — the model is disabled, or no enabled key matches it at all.
- `exhausted` — keys match the model but every one of them is blocked at this moment, so a request would fail immediately. This is the state a burst of 429s produces, and it clears on its own when the cooldowns expire.

`?execution_status=ready` (also `needsKey`, `exhausted`; matched case-insensitively) narrows the catalog rows to one status, so an agent can ask for models it can call without reading the whole list. An unrecognised value filters nothing. Like `?available=`, the filter applies only to catalog rows: `auto`, `fusion` and the `auto:<profile>` chains are router entries rather than models with keys of their own, and are always listed.

```bash
curl "http://localhost:3001/v1/models?execution_status=ready" \
  -H "Authorization: Bearer freellmapi-your-unified-key"
```

### Listing only ready models by default

Some clients, such as Open WebUI, fetch `/v1/models` with no query parameters, so they cannot ask for `ready` themselves. Turn on **Settings > General > Only list models that can run now** to make that the default for every listing request that names no filter (`execution_status`, `available`, `connected` or `ready`). It is off on new installations. With it on:

- Catalog rows are the `ready` ones, minus any model retired upstream whose switch is still off. A model comes back on the next refresh after its cooldown ends; there is no cache.
- `auto` and `fusion` are listed only while the active chain has a ready model, and each `auto:<profile>` only while that chain has one.
- The Claude-family aliases (`claude-sonnet-4-5`, `claude-haiku-4-5`, ...) keep their usual rule and stay listed while any model has a key, because Claude Desktop and Claude Code discover the gateway through them. They route like `auto`.
- When no model has a key at all, the list is empty.
- The Anthropic-shaped list (requests with an `anthropic-version` header) follows the same rules. `GET /v1/models/{id}`, `/v1/codex/models`, the Ollama and Gemini lists and the dashboard are not affected.

A request can still choose its own filter. `?execution_status=all` (or any value that is not a status) returns the full catalog with the setting on.

## Streaming

```python
stream = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Stream me a haiku about SQLite."}],
    stream=True,
)
for chunk in stream:
    if not chunk.choices:  # the last chunk carries only `usage`
        continue
    print(chunk.choices[0].delta.content or "", end="", flush=True)
```

Every stream ends with one usage chunk that has `choices: []`, also when the request does not set `stream_options.include_usage`. Skip chunks with an empty `choices` list, as above, or read `chunk.usage` from them.

## Tool calling

Pass OpenAI-style `tools` and `tool_choice`; the assistant response round-trips back through the proxy exactly like the OpenAI API. Multi-step flows (assistant `tool_calls` → `tool` role follow-up → final answer) work across every provider the router can reach.

```python
tools = [{
    "type": "function",
    "function": {
        "name": "get_weather",
        "description": "Get current weather for a city.",
        "parameters": {
            "type": "object",
            "properties": {"city": {"type": "string"}},
            "required": ["city"],
        },
    },
}]

# 1. Model asks for a tool call
first = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "What's the weather in Karachi?"}],
    tools=tools,
    tool_choice="required",
)
call = first.choices[0].message.tool_calls[0]

# 2. You execute the tool, feed the result back
final = client.chat.completions.create(
    model="auto",
    messages=[
        {"role": "user", "content": "What's the weather in Karachi?"},
        first.choices[0].message,
        {"role": "tool", "tool_call_id": call.id, "content": '{"temp_c": 32, "cond": "sunny"}'},
    ],
    tools=tools,
)
print(final.choices[0].message.content)
```

Works with `stream=True` as well — you'll get `delta.tool_calls` chunks followed by a `finish_reason: "tool_calls"` close. Under the hood, OpenAI-compatible providers (Groq, Cerebras, Mistral, OpenRouter, HuggingFace, Cloudflare, Cohere compat) get the request passed through; Gemini requests get translated into Google's `functionDeclarations` / `functionResponse` shape and the response is translated back.

## Gemini Google Search grounding

Google's models can ground their answers in live Google Search results. Since the OpenAI wire format has no way to express that, request a tool named `google_search` and the Google provider translates it into Gemini's native grounding tool. It can be sent on its own or alongside your normal function tools.

```python
resp = client.chat.completions.create(
    model="gemini-2.5-flash",  # pin a Google model so the request routes there
    messages=[{"role": "user", "content": "Who won the F1 race this weekend?"}],
    tools=[{"type": "function", "function": {"name": "google_search", "parameters": {}}}],
)
print(resp.choices[0].message.content)
```

## Web search (`POST /v1/search`)

`POST /v1/search` runs a query through the enabled search engines (for example Tavily, Exa, Brave Search, Outcrawl or TinyFish) and returns `{ query, results, provider, engine }`. `GET /v1/search/engines` lists them and whether each is usable.

**Custom search relays (#1777).** You can point search at your own relay instead of a catalog engine: in the dashboard, open **Keys → Add key → Custom provider** and pick **Web search**, or register it with `POST /api/media/custom` and `modality: "search"`, giving the relay's `baseUrl`, a `model` id, and an optional `apiKey` (omit it for a keyless local relay). The relay speaks the Tavily wire shape — `POST {base_url}/search` with `{ query, max_results }` — and returns `{ results: [{ title, url, content, score? }] }`. Registered relays are tried before every catalog engine, so a working relay always answers first; a down relay fails over to the catalog engines the same way any engine failure does.

## Decisions (`POST /v1/decisions`, `POST /v1/systemone`)

Decision models answer typed questions about a `state` instead of generating text. Send `{ model?, state, questions: { <id>: { type, instructions, criteria? } } }`, where `type` is `choice`, `noul` (yes/no) or `score`. The reply is `{ object: "decision", model, provider, answers: { <id>: … }, usage }`. `/v1/systemone` is the same endpoint under the System One name. `GET /v1/decisions/models` lists the models.

**Custom decision endpoints (#1777, #2148).** You can point decisions at your own server: in the dashboard, open **Keys → Add key → Custom provider**, pick **Decision**, and set **Format**; or register it with `POST /api/media/custom`, `modality: "decision"`, the server's `baseUrl`, a `model` id, an optional `apiKey`, and `decisionFormat`:

- `"decide"` (the default, and what every endpoint added before #2148 uses): `POST {base_url}/decide` with `{ model, prompt, choices, context }`, one call per question, answered with `{ decision, confidence?, reasoning? }`.
- `"systemone"`: `POST {base_url}/systemone` with `{ model, state, questions }`, every question in one call, answered with `{ model?, answers, usage? }` in the same shape this endpoint returns. Use it for llama.cpp server, Ollama (0.35.0 and later) and LM Studio decision models, or to chain to another FreeLLMAPI. For LM Studio, the base URL is `http://localhost:1234/v1`.

A reply counts only if it parses as a decision in the chosen format. An HTTP 200 with anything else (LM Studio answers a route it does not serve with 200 and an error body) fails over to the next decision model, and the error says to check the base URL or switch the format. The key check sends the same one-question decision: an endpoint that serves only decisions shows as failing with that message; one that also serves chat models keeps its status and shows the message under the key. A form submitted without `decisionFormat` keeps the stored format of a model already on record. See [Keyless decisions and typed extraction](../../decision-extraction.md) for the `/decide` details.

## Native Gemini API

Gemini SDKs and Gemini CLI can use the native `/v1beta` surface:

- `GET /v1beta/models`
- `GET /v1beta/models/{model}`
- `POST /v1beta/models/{model}:generateContent`
- `POST /v1beta/models/{model}:streamGenerateContent` (`?alt=sse` for Gemini CLI)
- `POST /v1beta/models/{model}:countTokens`

```bash
curl "http://localhost:3001/v1beta/models/gemini-2.5-flash:generateContent" \
  -H "x-goog-api-key: freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{"contents":[{"role":"user","parts":[{"text":"hello"}]}]}'
```

Gemini model names like `gemini-2.5-flash` resolve through the Gemini family map (Keys → Gemini model mapping) rather than the catalog directly, so they route to Auto or whichever catalog model each family is pinned to. Catalog ids work verbatim too.

A client-profile key (`sk-cp-…`) authenticates the `/v1beta` generate/stream routes as
well, with its enforced prompt injected ahead of `systemInstruction`.

`contents` text, inline data, function calls/responses, system instructions,
function declarations, structured JSON output, generation controls, and
thinking budgets translate into the same internal chat/fallback pipeline.
Bearer auth works too. Gemini's `?key=` query parameter is accepted only below
`/v1beta`; prefer a header because URL credentials leak into history and logs.

## Ollama emulation

The opt-in Ollama surface implements tags, chat, generate, show, version, embed,
and legacy embeddings under `/api/*`. Streaming is Ollama-compatible NDJSON.
It defaults to `off`; choose `open-loopback` or `key-required` on
**Keys → Agents**. Open-loopback checks the direct socket peer, so desktop LAN
access cannot silently turn it into an unauthenticated LAN endpoint.

The dashboard also owns `/api/embeddings`. A request with a valid dashboard
session continues to the dashboard handler; all other requests at that exact
path are treated as Ollama legacy embeddings and follow the emulation policy.

## Revocable URL tokens

Headerless clients can mirror models, chat completions, Responses, and
Ollama-style chat/tags under `/v1/t/{token}/…`. These tokens are random,
stored only as hashes, separately revocable, and are not the unified key.
Create/revoke them on **Keys → Agents**.

Treat them as sensitive anyway: URLs are routinely retained by shell history,
reverse proxies, browser history, and telemetry. Revocation is immediate.

## Vision / image input

Send images with the standard OpenAI `image_url` content blocks (base64 `data:` URLs or `http(s)` URLs). When a request contains an image, the router restricts itself to **vision-capable models** and ignores text-only ones. Vision models are tagged with a **Vision** badge on the Fallback Chain page; the current set includes Gemini (2.5 / 3.x), Llama 4 Scout/Maverick (Groq, NVIDIA), GLM-4.6V Flash (Z.ai), Nemotron Nano 12B VL (OpenRouter), and GitHub's GPT-4o / GPT-4.1.

```python
resp = client.chat.completions.create(
    model="auto",  # auto-routes to a vision model
    messages=[{
        "role": "user",
        "content": [
            {"type": "text", "text": "What's in this image?"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,<...>"}},
        ],
    }],
)
print(resp.choices[0].message.content)
```

If no vision-capable model is enabled in your Fallback Chain, an image request returns a clear `422` (`code: "no_vision_model"`) rather than silently dropping the image. `/v1/responses` accepts images too, as `input_image` parts with an `image_url` (an https URL or a base64 data URL). A Files API `file_id` reference returns `422` (`code: "unsupported_image_input"`).

## Document attachments

Anthropic's `document` content blocks are accepted on `/v1/messages` when their source is already text:

```json
{"type": "document", "title": "contract.txt",
 "source": {"type": "text", "media_type": "text/plain", "data": "PAYMENT TERMS: net 30."}}
```

`text` and `content` sources are inlined into the prompt, wrapped in a fence tagged with a hash of the document body so the model can tell quoted material from your instructions. The tag is derived from the content rather than randomized, so a repeated attachment keeps the prompt prefix stable and stays cacheable.

**Binary sources — `base64` (PDF, DOCX, XLSX…) and `url` — return a `400`.** No provider in the pool accepts them, and there is no local converter, so the honest answer is to refuse: forwarding the request would drop the attachment and produce a confident answer about a document the model never saw. The rejection happens before routing, so it spends no provider quota. Send the extracted text instead.

`url` sources are refused rather than fetched on your behalf; making the proxy retrieve arbitrary URLs would turn it into a request forwarder for whatever a client names.

## Images, video & text-to-speech

`POST /v1/images/generations`, `POST /v1/videos/generations`, and `POST /v1/audio/speech` route across the providers that serve media models. Images and speech also accept custom OpenAI-compatible media endpoints; video does not. Browse and toggle them on the dashboard's **Models → Image / Video / Audio** tabs.

Image generation also edits images. Send an `image` field with the prompt: one string, or an array of 1 to 4 strings. Each string is a base64 image, a `data:` URL, or an `https://` URL. This is an extension of the generations endpoint. The gateway does not have OpenAI's multipart `POST /v1/images/edits`, so the OpenAI SDK's `images.edit()` does not work; send JSON to `/v1/images/generations` instead:

```bash
curl http://localhost:3001/v1/images/generations \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"make the sky orange","image":"https://example.com/photo.png","response_format":"b64_json"}'
```

- Only providers that accept a source image get an edit request: Cloudflare FLUX.2 models (up to 4 images, each 512x512 or smaller, sent as `input_image_0` to `input_image_3`) and AI Horde (1 image, sent as `source_image` with `source_processing: "img2img"`). The gateway never sends an edit to a text-to-image provider, because that provider would ignore the image.
- The image must be PNG, JPEG or WebP. The gateway reads the type from the bytes, not from the `data:` URL or the `Content-Type` header. The limit is 8 MB for each image and 16 MB for all images together.
- An `https://` URL is downloaded by the gateway. The URL is checked on every redirect, and loopback, private, link-local and cloud metadata addresses are refused, also when `FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS` is not set. `http://` URLs are refused.
- Errors: a bad image, a refused or failed download, or a pinned `model` that cannot edit returns `400`. When no provider that can edit has a usable key, the response is `503`.
- `response_format` works the same for edits as for generation.

Image generation accepts `response_format`, and each item in `data` always has the field you ask for:

- `"b64_json"`: every item has `b64_json`. When a provider returns only a URL, the gateway downloads the image (URL check on every redirect, 16 MB limit, 60-second timeout) and encodes it. If the download fails, the next provider is tried.
- `"url"`, or no `response_format` (the OpenAI default): every item has `url`. When a provider returns only base64, `url` is a `data:image/png;base64,...` URL (the MIME type comes from the image bytes). A provider URL is sent as it is. Provider URLs can expire, so ask for `b64_json` when you need to keep the image.

The gateway does not remove a field that the provider returned. An item can have both `url` and `b64_json`; a base64 image sent as `url` makes the response approximately two times larger.

Video generation is served by the platforms in `VIDEO_PLATFORMS`: **`pollinations`**, **`huggingface`**, **`novai`**, **`varosity`** and **`apify`**. It accepts a JSON body with `prompt`, optional `model` (`auto` by default), and provider-dependent `duration`, `aspect_ratio`, `image`, `seed`, and `audio` options. A video job runs for minutes, so the whole surface is **bounded to a 5-minute timeout** (`VIDEO_FETCH_TIMEOUT_MS`); if the provider hasn't finished by then the request returns `504`. A client that hangs up mid-generation is detected via the socket `close` event, which aborts the work so the gateway does not keep polling (and fail over to a second provider) for a response nobody is waiting for.

HuggingFace models route through the **fal queue** (`router.huggingface.co/fal-ai/…`): the request is submitted as a queued job, polled every 500 ms until `COMPLETED`, and the resulting video URL is fetched and streamed back. Pollinations models are requested directly. The response is the generated video as binary data (MP4 by default) with `X-Provider` and `X-Model` response headers:

```bash
curl http://localhost:3001/v1/videos/generations \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","prompt":"a sunrise over a quiet lake","duration":6}' \
  --output video.mp4
```

## Fusion (multi-model synthesis)

Request the virtual `fusion` model and the router fans your prompt out to a panel of diverse free models in parallel, then a judge model synthesizes one answer from the drafts. Panel, judge, and strategy are configurable on the dashboard's **Fusion** page or per request via the `fusion` field; each sub-call goes through normal routing, quotas, and analytics.

## Response headers

Every response carries an `X-Routed-Via: <platform>/<model>` header so you can see which provider actually served each call. If a request fell over between providers, you'll also see `X-Fallback-Attempts: N` and `X-Fallback-Trail`, which names each hop that failed and why:

```
X-Fallback-Attempts: 2
X-Fallback-Trail: groq/llama-3.3-70b key1=rate_limited; google/gemini-2.5-flash key2=timeout
```

`X-Fallback-Detail` adds what each of those hops **cost**, which is the part you cannot reconstruct from the trail — a request answered in 40s reads identically whether one provider stalled for 39 seconds or four failed fast:

```
X-Fallback-Detail: groq/llama-3.3-70b key1=rate_limited t=0+39000ms msg=Groq API error 429: rate limit; google/gemini-2.5-flash key2=timeout t=39000+12ms
```

`t=<start>+<duration>ms` is the offset from the start of the failover chain and how long that hop ran. `msg=` is the provider's error, redacted and truncated; it is last in each record, and any semicolon inside it becomes a comma so `; ` stays an unambiguous record separator.

The detail header is **off by default** — it puts hop timings and provider error text on the response. Turn it on with `FALLBACK_DETAIL_HEADER=1` or the `expose_fallback_detail_header` settings key, which takes precedence. Both headers list at most ten hops and then a `; +N more` marker.

Only hops that already **failed** can appear. The hop actually serving your request is recorded after its response finishes — after the JSON is sent, or after the stream closes — so its duration does not exist while the headers are still open. Use `X-Routed-Via` to see which provider that was.

HTTP headers only carry printable ASCII, so a model id with characters outside that range (a Chinese name from a relay catalog, for example) is percent-encoded in the header — run the value through `decodeURIComponent` (or `urllib.parse.unquote`) to read it back.

The opt-in response cache can be toggled per request with `X-FreeLLM-Cache: on|off` — an exact-match in-memory LRU for identical requests, streaming included (a streamed hit replays the stored SSE verbatim) (canonical SHA-256 keys over the full request, TTL and temperature gates, saved-token stats on the dashboard). Off by default; cache hits consume zero provider quota.

When [prompt compression](../compression/01-compression-pipeline.md) is enabled, `X-FreeLLM-Compress: off|on|lossless|standard|aggressive` can disable or lower the configured mode for one request. It cannot raise the operator's configured mode. The response reports the effective mode and estimated savings, for example `X-FreeLLM-Compress: standard; saved~=1840`.

`X-FreeLLM-Task-Type: code|chat|auto` tells the router what kind of turn this is, so it can bias the routing weights: `code` trades some of the speed weight for intelligence (a wrong answer costs more than a slow one), `chat` does the reverse. It is a soft preference only — capability gates, the failover chain and the model catalog are untouched, and the shift is 30% of one axis by default. The default is `auto`: tool-bearing requests and messages carrying unambiguous code markers (a fenced block, a declaration, a stack frame, a `file.ts:214` reference) are treated as `code`, and everything else keeps the preset weights exactly as configured. The `fastest`, `reliable` and `custom` routing strategies ignore the header — those are an explicit operator choice about where on the axis to sit.

How far the shift goes is operator-tunable: `GET /api/settings/task-weight-share` reads the current fraction and `PUT /api/settings/task-weight-share` with `{"share": 0..1}` sets it (default `0.3`). `0` disables the bias while leaving the header itself accepted, and `null` clears the setting back to the default. It takes effect on the next request, with no restart.

## Embeddings

`/v1/embeddings` is OpenAI-compatible, with one deliberate difference from chat routing: **failover never crosses models.** Vectors from different models live in incompatible spaces — silently switching models would corrupt any vector store built on top of the proxy. So embeddings route by **family** (one model identity + dimension), and failover only walks the providers serving that same family.

```python
resp = client.embeddings.create(
    model="auto",          # default family; or a family name like "bge-m3"
    input=["the quick brown fox", "pack my box with five dozen liquor jugs"],
)
print(len(resp.data), "vectors of", len(resp.data[0].embedding), "dims")
```

```bash
curl http://localhost:3001/v1/embeddings \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{"model": "auto", "input": "hello world"}'
```

`model` accepts `auto` (the configured default family), a family name, or a provider-specific model id (which resolves to its family). Available families:

| Family (`model`) | Dims | Providers (failover order) |
| --- | --- | --- |
| `gemini-embedding-001` *(default)* | 3072 | Google |
| `embed-v4.0` | 1536 | Cohere |
| `bge-m3` | 1024 | Cloudflare → Hugging Face |
| `qwen3-embedding-0.6b` | 1024 | Cloudflare |
| `nv-embedqa-e5-v5` | 1024 | NVIDIA |
| `llama-nemotron-embed-1b-v2` | 2048 | NVIDIA |
| `llama-nemotron-embed-vl-1b-v2` | 2048 | NVIDIA → OpenRouter |
| `embeddinggemma-300m` | 768 | Cloudflare |

`input_type` is optional. Asymmetric models (NVIDIA NeMo Retriever, a custom endpoint registered with an input type) embed queries and documents in different spaces: send `"input_type": "passage"` when you index documents and `"query"` when you search. `search_query` maps to `query`; `document` and `search_document` map to `passage`. Other values are ignored, and symmetric models never receive the field. Without it, NVIDIA gets `query` and a custom endpoint gets its stored value.

The default family, per-provider toggles, and priorities live on the dashboard's **Models → Embeddings** page. Pick your family once and stick with it for a given vector store — that's the whole point of the family model.

## Anthropic / Claude clients

FreeLLMAPI also speaks Anthropic's Messages API, so anything built for Claude — including **Claude Code** and the official Anthropic SDKs — can run against your free pool. Point the client at your server's **origin** (Anthropic clients append `/v1/messages` themselves) and authenticate with your unified key. Both `x-api-key` and `Authorization: Bearer` are accepted.

```bash
curl http://localhost:3001/v1/messages \
  -H "x-api-key: freellmapi-your-unified-key" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-sonnet-4-5",
    "max_tokens": 256,
    "messages": [{"role": "user", "content": "hi"}]
  }'
```

A **client-profile key** (`sk-cp-…`, see the dashboard's Profiles page) authenticates
`/v1/messages` too: the profile's server-enforced system prompt is injected ahead of the
caller's `system` turn, exactly as on `/v1/chat/completions`.

Claude model names map to your free pool on the **Keys → Anthropic** tab: each family (`default`, `opus`, `sonnet`, `haiku`) routes to `auto` (the router picks a free model) or a model you pin. `POST /v1/messages/count_tokens` and a content-negotiated `GET /v1/models` (Anthropic shape when `anthropic-version` is sent) are implemented too. Streaming, system prompts, tool use, and image input all translate across the same router as the OpenAI endpoints.

> **Claude model names are labels.** Claude Code shows names such as "Opus" or "Sonnet", and the reply carries the `claude-*` name that the client asked for. With the default settings, a free model from your pool writes the answer, not a Claude model from Anthropic. You get a real Claude model only if you add a provider that serves one and pin a family to it on the **Keys → Anthropic** tab. To see which model answered, read the `X-Routed-Via` response header or look at **Recent calls** on the **Analytics** page of the dashboard.

**Claude Code auto mode (#1589, #2011).** In auto mode, Claude Code asks the server to review tool calls: it sends a `safeguards` request field (type `dangerous_tool_use`) with an `anthropic-beta` value, and reads `safeguard_results` from the reply. Anthropic's server runs that review. FreeLLMAPI routes to non-Anthropic models, so the review cannot run here, and FreeLLMAPI does not invent verdicts.

What the gateway does:

- It accepts `safeguards` and `anthropic-beta`, and does not forward them to the OpenAI-compatible upstreams (they reject unknown fields).
- When a provider returns its own `safeguard_results`, they go back unchanged: top level in a JSON reply, `message_delta.delta` in a stream.
- When Claude Code asked for the review and no provider answered, the reply carries the protocol's explicit "not supported here" status, `[{"type":"dangerous_tool_use","status":{"type":"unsupported"}}]`. This is not a verdict. Claude Code then checks actions with its own classifier requests, which also come through FreeLLMAPI to your free pool.

Claude Code still shows the "isn't eligible" notice in that case, and says that a later release removes the fallback. To keep auto mode working unattended, start Claude Code with Anthropic's documented setting for a gateway that cannot run the server-side review:

```bash
export CLAUDE_CODE_AUTO_MODE_SERVER=0
```

On Windows PowerShell:

```powershell
$env:CLAUDE_CODE_AUTO_MODE_SERVER = "0"
```

`freellmapi setup-claude` writes this into the generated `settings.json`, and `freellmapi launch` sets it unless your shell already sets it. With it, Claude Code does not ask the server, does not show the notice, and checks each action with its own classifier requests. Auto mode safety checks and permissions stay on. Those classifier requests go to FreeLLMAPI and use your free providers' allowance; they are not sent to Anthropic. Anthropic documents the variable as temporary ([auto mode classifier billing](https://code.claude.com/docs/en/auto-mode-classifier-billing#make-the-session-eligible)).

**Claude Code** — point it at your server and start it:

*On macOS / Linux (Bash):*
```bash
export ANTHROPIC_BASE_URL=http://localhost:3001
export ANTHROPIC_AUTH_TOKEN=freellmapi-your-unified-key   # NOT ANTHROPIC_API_KEY
export CLAUDE_CODE_AUTO_MODE_SERVER=0   # auto mode: see the note above
claude
```

*On Windows (PowerShell):*
```powershell
$env:ANTHROPIC_BASE_URL="http://localhost:3001"
$env:ANTHROPIC_AUTH_TOKEN="freellmapi-your-unified-key"
$env:CLAUDE_CODE_AUTO_MODE_SERVER="0"
claude
```

> Use `ANTHROPIC_AUTH_TOKEN` (sent as a Bearer token), **not** `ANTHROPIC_API_KEY` — Claude Code treats a set `ANTHROPIC_API_KEY` as a conflicting first-party credential and refuses to start.

## Usage API (`GET /v1/usage`)

`GET /v1/usage` answers "what has this gateway actually burned this month?" from
the durable `key_monthly_usage` ledger — the same numbers the monthly key caps
enforce, so it never drifts from what a `429 quota_exceeded` was computed from.
Authenticate with your unified proxy key (the same `Authorization: Bearer`
every `/v1` route takes).

```bash
curl http://localhost:3001/v1/usage -H "Authorization: Bearer $FREELLMAPI_KEY"
```

```json
{
  "object": "usage",
  "month": "2026-10",
  "resetsAt": "2026-11-01T00:00:00.000Z",
  "requests": 152,
  "tokens": 104000000,
  "byPlatform": [{ "platform": "opencode", "requests": 90, "tokens": 80000000 }],
  "byKey": [
    { "keyId": 3, "platform": "opencode", "label": "work laptop", "enabled": true,
      "requests": 90, "tokens": 80000000, "requestCap": null, "tokenCap": 50000000 }
  ]
}
```

`byKey` is the per-provider-key breakdown — the row you need when one machine's
agent config ate the month while the rest of the pool is untouched. `requestCap`
/ `tokenCap` are the caps from [Monthly provider-key budgets](#monthly-provider-key-budgets)
(`null` = unlimited); spend is **not** clamped at the cap, so a key can report
above it — that is what trips the next request to `429`. Keys deleted since the
month began report under platform `removed` with no caps. Only the **unified**
proxy key may call this route; client-profile keys and URL tokens get `403`.

## Free-tier budget API

`GET /api/free-tier` returns the operator's free-tier budget as a **pool-deduped** monthly overview. Many models on one platform share the same free pool, so summing every model's label would double-count; the endpoint collapses models into quota pools (`inferQuotaPoolKey`) and reports **one documented budget per pool** (the largest `parseBudget` value seen in it), scaled by the number of usable (enabled + healthy/unknown) keys for the platform. Chain-disabled rows still contribute to a pool — they share the same provider allowance — and are only marked, never dropped, so the totals match the dashboard's stacked per-model bar.

```json
{
  "generatedAt": "2026-08-25T12:00:00.000Z",
  "summary": {
    "poolCount": 18,
    "documentedMonthlyTokens": 7400000000,
    "creditsBasedPools": 2,
    "unpublishedPools": 3
  },
  "pools": [
    {
      "poolKey": "google::project",
      "platform": "google",
      "memberModelIds": ["gemini-3.0-flash", "gemini-2.5-flash"],
      "modelCount": 2,
      "disabledModelCount": 0,
      "keyCount": 1,
      "documentedBudget": 120000000,
      "bestLabel": "~120M",
      "kind": "documented",
      "quota": { "limit": 150000000, "remaining": 98000000, "resetAt": "2026-08-26T00:00:00.000Z", "metric": "tokens", "keyCount": 1 }
    }
  ]
}
```

- `kind` ∈ `documented` (a parseable monthly budget), `credits` (credit-based), or `unpublished` (no public figure).
- `quota` carries live observations (limit / remaining / reset / metric) when the provider reports them; `metric` prefers `tokens` → `credits` → `neurons` → `requests`.
- Mounted behind the dashboard session (`requireAuth`); not the unified `/v1` key.

## Backups API

`GET /api/backups` lists the database snapshots the gateway has taken (scheduled or manual via `POST /api/backups`). Each backup is a plain SQL dump; the stored provider keys in it stay encrypted under `ENCRYPTION_KEY`. Its header carries a **sha256 key fingerprint** — `restore` refuses a dump written under a different `ENCRYPTION_KEY` (reports `backup: <fingerprint>; server: <fingerprint>`). The on-disk layout is versioned with `DUMP_FORMAT = 1`; a dump of a different format, a different schema version or a different key is rejected with `409`.

```json
{
  "items": [
    {
      "id": 14,
      "filename": "auto-backup-20260825-040000-a1b2c3.sql",
      "filesize": 2418688,
      "isFull": true,
      "source": "scheduled",
      "createdAt": "2026-08-25T04:00:00.000Z",
      "tables": ["api_keys", "models", "fallback_config", "settings", "..."]
    }
  ],
  "total": 14
}
```

Endpoints (all behind `requireAuth`):

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/backups` | Paginated listing (`?page=&pageSize=`, max 200) |
| `POST` | `/api/backups` | Create now; optional `tables` whitelist (≤ 500 names) |
| `GET` | `/api/backups/:id/download` | Download the SQL dump |
| `POST` | `/api/backups/:id/restore` | Restore into the live DB (refuses mismatched key / format / schema) |
| `DELETE` | `/api/backups/:id` | Delete one backup |
| `GET` | `/api/backups/tables` | Tables a dump may contain |
| `GET` / `PUT` | `/api/backups/schedule` | Read / write the backup schedule (HH:mm, interval days, path) |

## Monthly provider-key budgets

Authenticated dashboard clients can set `monthlyRequestCap` and `monthlyTokenCap`
through `PATCH /api/keys/:id`. Both are nonnegative integers; `0` means unlimited.
These limits apply to an upstream provider key across chat, embeddings, and
keyed media requests, and reset at 00:00 UTC on the first of each month. They do
not apply separately to downstream client profiles.

Successful request counts and reported tokens are stored in a durable monthly
ledger. Request-log cleanup does not clear this ledger. Existing retained request
history is backfilled during upgrade; usage already pruned before the upgrade
cannot be reconstructed. In-flight requests reserve capacity until completion,
including long-running streams. Failed attempts release their reservation.

Token reservations use routing estimates. Actual provider token usage can differ,
so the final response can take recorded usage above the configured token cap;
further requests are then rejected. This is a usage guard, not an exact billing
limit. Media requests count toward the request cap; the current media adapters
do not report token usage. Reservations coordinate requests within one gateway
process, not across multiple gateway replicas.

When all otherwise eligible keys have exhausted their monthly budget, standard
chat, embeddings, and media routing returns HTTP `429` with a `Retry-After` header
pointing to the next UTC month. OpenAI-compatible endpoints also return
`error.code: "quota_exceeded"`; other protocol adapters preserve their native
error format. Fusion subcalls obey the caps but retain Fusion's aggregate error
format. If another key has capacity, normal fallback can use it.

Crossing 80% and again 100% of either cap logs a soft budget alert — a
structured `key_budget_threshold` event in the dashboard's Logs page (the same
viewer as provider logs), naming the key, the cap kind, the usage and the reset
time. Each threshold fires once per key per UTC month, so a key cannot flood the
log. This mirrors LiteLLM's budget alerts and OpenRouter's per-key spend-limit
alert: the warning arrives while requests still flow, before the hard `429`.
Set `BUDGET_ALERT_WEBHOOK_URL` to also POST each alert as JSON
(`type: freellmapi.key_budget_threshold`) to a webhook, such as a Slack or
Discord workflow.

Embeddings additionally relay the upstream providers' own back-off. A provider
that answers `429` is simply skipped for the next one in the family; only when
every provider in the family was rate limited and each stated a `Retry-After`
does the gateway's `429` carry one: the soonest of them, in whole seconds
(clamped to 24h). A chain that also hit a non-rate-limit failure gets no
`Retry-After`, since waiting would not be a promise. Its status is `502`, or
`429` when the last failure was a rate limit.

## Batch jobs

`/v1/batches` is an OpenAI-compatible batch surface for work that does not need an
answer immediately. A batch is a JSONL file of chat requests, exactly like
OpenAI's: one `{"custom_id": ..., "method": "POST", "url": "/v1/chat/completions", "body": {...}}`
object per line. The gateway stores the file, then runs each line through the same
inbound pipeline as a direct request — same routing, failover, accounting, cache and
PII behaviour — in the background. Items run one at a time by default (`BATCH_CONCURRENCY`
raises it, 1–8), each under a per-item deadline (`BATCH_ITEM_TIMEOUT_MS`, default 10 min)
that writes a `504` line and moves the queue on instead of letting one hung request hold
the batch.

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/v1/batches` | Upload a batch. Body is the raw JSONL (`Content-Type: application/json`) or `multipart/form-data` with a `file` part. Returns the batch object with `status: "validating"`. |
| `GET` | `/v1/batches` | List batches, newest first (`?limit=`, max 100). |
| `GET` | `/v1/batches/:id` | One batch with `request_counts {total, completed, failed}`. |
| `POST` | `/v1/batches/:id/cancel` | Cancel a queued or running batch. Items already finished keep their results. |
| `GET` | `/v1/batches/:id/output` | The result JSONL, one line per item, `Content-Type: application/jsonl`. `?status=completed\|failed` filters. |

Statuses follow OpenAI's vocabulary: `validating`, `in_progress`, `completed`,
`failed`, `cancelled`. Rows live in SQLite (`batch_jobs`), so a restart resumes a
batch that was `in_progress`; a cancelled batch never resumes. Each item's failure
is recorded per line and does not abort the batch. The batch endpoint requires
inference credentials (`Authorization: Bearer <key>`) like the rest of `/v1`,
and completion fires the `batch.completed` webhook.

## Realtime (buffered)

`POST /v1/realtime` accepts the OpenAI Realtime request envelope and answers with
a buffered, non-streaming chat completion. It exists so clients that only speak
the Realtime URL do not need a rewrite; it is deliberately **not** a duplex audio
bridge. Requests asking for `audio` input or output are refused with `400`
`{"error": {"type": "unsupported_modality"}}` rather than silently answering with
text. Text and multimodal (image) content is supported and routed through the same
pipeline as `/v1/chat/completions`.

## Metrics

`GET /api/metrics` renders Prometheus text exposition format (`version=0.0.4`):

| Metric | Type | Meaning |
| --- | --- | --- |
| `freellm_requests_total` | counter | Requests by `status` (2xx/4xx/5xx) and `surface`. |
| `freellm_latency_ms` | histogram | End-to-end latency per surface. |
| `freellm_tokens_total` | counter | Prompt and completion tokens by `direction`. |
| `freellm_keys` | gauge | Configured provider keys by `platform`. |
| `freellm_cooldowns_active` | gauge | Keys currently in cooldown. |
| `freellm_cache_entries` / `freellm_cache_lookups_total` / `freellm_cache_tokens_saved_total` | gauge / counters | Exact cache occupancy, lookups, and tokens not spent. |
| `freellm_batches` | gauge | Batch jobs by `status`. |
| `freellm_up` | gauge | Always `1`; a liveness anchor for scrape alerts. |

By default the endpoint is behind the dashboard session (`requireAuth`), like the
rest of `/api`; it is not an unauthenticated public `/metrics`. Set `METRICS_TOKEN`
to let a scraper authenticate instead, with `Authorization: Bearer <token>` or
`X-Metrics-Token` (compared timing-safely); with the variable unset — or with a
wrong header — the session requirement is unchanged, so the token only ever adds
a second way in.

## Webhook endpoints

`GET /api/webhooks`, `POST /api/webhooks` (`{ "url": "https://...", "events": ["request.failed"] }`),
and `DELETE /api/webhooks/:id` manage outbound webhook targets; `WEBHOOK_URL` seeds
one when nothing is registered. The dashboard's Keys → API key tab edits the same
list, including a delivery counter, so a receiver can be added without the API. Events are `request.failed` (a whole failover
chain was exhausted), `key.exhausted`, `provider.down`, `batch.completed`, and
`cache.milestone`. Each delivery is a single JSON `POST` with an OpenAI-style
envelope:

```json
{
  "id": "evt_1f0c9a4e",
  "type": "request.failed",
  "created": 1793000000,
  "data": { "surface": "chat.completions", "status": 503, "code": "all_providers_failed", "attempts": 4 }
}
```

`key.exhausted` and `provider.down` are emitted from the failover loop itself, and
only for failures that are about the *account* rather than the moment: a key that
is out of credit, rejected or suspended fires `key.exhausted`, while `provider.down`
is reserved for the host genuinely not answering (connection-level failures on a
non-custom platform). A 429 or a 5xx does not fire either — that is the provider
having a bad minute, not an outage worth waking someone for. Both are deduplicated
per (event, subject) for ten minutes and delivered off the request path.

Delivery is fire-and-forget with a 5 s timeout and three attempts, drained on the
event loop so a slow receiver never adds latency to a chat request; a failing
webhook is logged and dropped, never retried into the request path. Only `http`
and `https` targets are accepted — the endpoint list is dashboard-authenticated,
so whoever can register a webhook can already run the server.

## Declarative provisioning (`POST /api/settings/declarative-config`)

The document that `FREEAPI_CONFIG_JSON` / `FREEAPI_CONFIG_PATH` apply at boot can
also be applied to a running instance, behind the dashboard session:

```bash
curl -X POST http://localhost:3001/api/settings/declarative-config \
  -H "Authorization: Bearer $DASHBOARD_TOKEN" -H "Content-Type: application/json" \
  -d '{"keys":[{"platform":"groq","key":"gsk_...","label":"main"}],
       "routing":{"strategy":"balanced"}}'
```

The body is the same schema as the boot-time loader — `admin`, `oidc`, `license`,
`keys`, `customProviders`, `models`, `fallback` and `routing` — and the answer
reports what landed: `keys`, `customModels`, `models`, `fallback`, `routing`,
`admin`, `license`, and `warnings`. Warnings are entries that only clash with what
the database already holds (an existing admin account, a second relay for the same
endpoint); they are skipped, not fatal. Application is one transaction and
idempotent, so re-posting the same document updates rows instead of duplicating
them.

A document that is wrong on its own terms — an unknown top-level key, a malformed
URL, a `custom` key without `baseUrl` — is answered with `400` and
`error.type: "invalid_declarative_config"`, naming the offending paths. Nothing is
written in that case, so a typo cannot provision half an install.

## PII redaction (`GET` / `PUT /api/settings/pii-redaction`)

Redaction of structured personal identifiers in outbound prompts is opt-in, and
the dashboard's Keys → API key tab flips the same switch as this pair of routes:

```bash
curl -X PUT http://localhost:3001/api/settings/pii-redaction \
  -H "Authorization: Bearer $DASHBOARD_TOKEN" -H "Content-Type: application/json" \
  -d '{"enabled":true}'
```

Both answer `{ "enabled": boolean, "source": "setting" | "env" | "default" }`.
`source` says where the current value comes from: `setting` when the dashboard has
stored one, `env` when only `PII_REDACTION` decides, `default` when nothing is set
and redaction is off. The stored setting wins over the variable, so a deployment
can export a default and still let an operator override it without a restart; the
change applies to the next request. `PUT` rejects anything but a boolean `enabled`
with `400`.

`POST /api/settings/pii-redaction/preview` with `{"text": "..."}` runs the same
redactor on demand and answers `{ "redacted": string, "count": number }`, so the
lossy part can be inspected before the switch is trusted:

```bash
curl -X POST http://localhost:3001/api/settings/pii-redaction/preview \
  -H "Authorization: Bearer $DASHBOARD_TOKEN" -H "Content-Type: application/json" \
  -d '{"text":"Write to anna@example.com about order 12345"}'
# {"redacted":"Write to [EMAIL_1] about order 12345","count":1}
```

It works whether or not redaction is on, since it answers what redaction *would*
do. The placeholder-to-original mapping never comes back — only the redacted text
and a count — and the body is capped at 20 000 characters. The email is replaced;
the five-digit order number matches no identifier shape and is left alone.
