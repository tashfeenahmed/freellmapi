**English** · [简体中文](../../zh-cn/architecture/03-streaming-pipeline.md)

# Streaming Pipeline — Deep Dive

> **Source:** `server/src/routes/proxy.ts`, `server/src/routes/responses.ts`, `server/src/routes/anthropic.ts`, `server/src/lib/fallback-loop.ts`

## 1. Design Principles

- **SSE only** — zero WebSockets. Every surface (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`, legacy `/completions`) streams via Server-Sent Events.
- **Turn integrity**: the stream is validated as a *turn*, not a transport. Real content is held until the first usable payload, so a failing attempt before content fails over cleanly to the next provider.
- **Opt-in keep-alive (`STREAM_KEEPALIVE_MS`, default `0`, recommended `10000`)**: off by default. When set (recommended `10000` ms for clients with short response-header timeouts such as 15s, #2217), while a stream waits longer than the interval before its first real content (including pre-routing awaits like decision routing), FreeLLMAPI flushes HTTP 200 streaming headers: SSE routes emit content-free frames (`: keepalive` on OpenAI/Responses/Gemini SSE, `ping` on `/v1/messages`), while non-SSE formats (Ollama NDJSON, Gemini JSON-array) flush headers once with no body bytes. The timer stops at the commit point, so fast streams stay byte-for-byte unchanged for their whole life. Because no model content has been sent, provider failover still runs on the same open stream. Trade-off when enabled for waits past the interval: `X-Routed-Via` / `X-Fallback-*` headers cannot be sent after early headers flush (HTTP trailers are intentionally not used because Fetch ignores them and proxies often buffer or strip them), and failures after early flush arrive as HTTP 200 with a protocol-valid in-stream error rather than a non-200 status + `Retry-After` (`retryAtMs` stays in the error body where supported). Keep `STREAM_KEEPALIVE_MS=0` for setups that depend on HTTP status codes (for example a LiteLLM router in front).
- **Failover mid-stream**: if an error arrives before real content is sent, it fails over; after real content is sent, an error frame is surfaced honestly (`stream_error`, Anthropic `error`, or `response.failed`).
- **Unified fallback loop** — all surfaces share `lib/fallback-loop.ts` for retry budget, cooldowns, attempt trail, exhaustion rendering.

---

## 2. OpenAI Chat Completions (`/v1/chat/completions`)

### Request Flow

```
parse + validate (zod)
  ├─ compression (optional, X-FreeLLM-Compress)
  ├─ system-prompt injection (profile-enforced)
  ├─ image downscale (normalizeMessageImages)
  ├─ token estimation (chars/4 heuristic)
  ├─ vision/tools gates (422 if no capable model)
  ├─ token budget guardrail (request_max_tokens_budget)
  ├─ response cache check (opt-in, exact-match LRU)
  ├─ sticky session / context handoff
  ├─ resolve routing chain (auto / pinned / group)
  └─ runFallbackLoop()
        ├─ route() → picks model+key
        ├─ dispatch() → streamChatCompletion()
        ├─ on success → recordUpstreamSuccess(), log, cache store
        ├─ on retryable failure → recordRetryableFailure(), cooldown, skipKeys, next
        ├─ on fatal → onFatal() (502)
        └─ on exhaustion → exhaustedRetryError() → onExhausted() (429/502/413/404/503)
```

### Streaming Pump (`proxy.ts` lines ~2810–3160)

**State machine per attempt:**

```
mode = 'undecided' | 'passthrough' | 'dialect' | 'json'
heldText = ''
preamble = []          // role/keep-alive chunks held until mode decided
toolCallAcc = new ToolCallAccumulator()
ttfbMs = null          // first token of ANY kind (content or reasoning)
headerSent = false
```

**Per chunk:**

1. **Metadata capture**: `upstreamModel` (first frame with `model` field), `lastMeta` (id/created/model for our framing).
2. **In-band error frame** (`{error:..., choices: undefined}`):
   - Before headers: throw → failover
   - After headers: write error frame + `[DONE]` → `committed`
3. **Usage frame**: captured wherever it lands (choice-less or on last choice), re-emitted once after our finish chunk.
4. **Reasoning accumulation** (#764): `streamReasoningText()` extracts `reasoning_content` / `reasoning`; added to `streamReasoning` for session memory + token accounting.
5. **Tool-call deltas**: buffered in `toolCallAcc`, arguments repaired against request schemas at end.
6. **Content text**: `streamChunkText()` extracts `delta.content`.
7. **TTFB** (#764): recorded on **first token of any kind** (content OR reasoning).
8. **Mode decision**:
   - `undecided` + `wantsTools` + `startsWithDialectMarker(heldText)` → `dialect` (buffer everything)
   - `undecided` + `response_format` set → `json` (buffer everything, enforce JSON at end, #933)
   - `undecided` + `!wantsTools` OR `!couldBecomeDialectMarker` OR `heldText > 256` → `passthrough`, flush headers, stream
   - `passthrough` → forward immediately (strip tool_calls from delta, re-emit complete at end)
   - `dialect` / `json` → keep buffering
9. **Empty chunks** (role/keep-alive/reasoning-only): held in `preamble` until flush. Reasoning that runs past `REASONING_HOLD_MAX_MS` (15s) flushes headers early and then streams live, so idle-watchdog clients stay connected (#1642); a failure after that is a mid-stream error.

**Stream end (clean):**

1. Assemble buffered tool calls → `repairToolArguments()` against request schemas.
2. If `dialect` mode: `rescueInlineToolCalls(heldText)` → structured `tool_calls` or failover.
3. Emit complete tool calls (single chunk, `finish_reason: 'tool_calls'`).
4. Emit final chunk (`finish_reason: 'stop' | 'length' | upstreamFinish`).
5. Emit captured usage frame.
6. `recordUpstreamSuccess()`, `logRequest()`, `observeServedModel()`, store in cache if applicable.

**Mid-stream error:**

- Before headers: throw → failover (next model)
- After headers: write `stream_error` frame + `[DONE]` → `committed` (loop stops, no further fallback)

### Token Accounting (Streaming)

- **Output tokens**: `ceil((text.length + reasoning.length) / 4)` per chunk — reasoning tokens are real consumption (#764).
- **TTFB**: wall-clock to first content OR reasoning token.
- **Non-stream reconciliation**: provider's `usage` block overrides estimates.

---

## 3. Anthropic Messages (`/v1/messages`)

### Translation Layer (`routes/anthropic.ts`)

| Anthropic | OpenAI (internal) |
|-----------|-------------------|
| `messages[]` (no system role) | `system` + `messages[]` |
| `tool_use` blocks in content | `tool_calls` array |
| `tool_result` blocks | `tool` messages |
| `stop_reason: 'tool_use'` | `finish_reason: 'tool_calls'` |
| `thinking` budget/type | `reasoning_effort` |

**Streaming**: upstream OpenAI SSE → translated chunk-by-chunk to Anthropic SSE events (`message_start`, `content_block_start`, `content_block_delta`, `content_block_stop`, `message_delta`, `message_stop`). Tool-use blocks are rendered as structured `tool_use` content blocks, not inline text.

### Error Mapping (exhaustion)

| FreeLLM kind | Anthropic type |
|--------------|----------------|
| `auth` | `api_error` |
| `bad_request` | `invalid_request_error` |
| `rate_limit` | `rate_limit_error` (429) |
| `unavailable` | `overloaded_error` (503) |
| `context_too_large` | `request_too_large` |
| `model_not_found` | `not_found_error` |
| `upstream` | `api_error` |

---

## 4. Gemini (`/v1beta` via `/v1/chat/completions`)

### Request Translation (`providers/google.ts`)

- **Parts-based content**: `parts: [{text:...}, {inlineData:...}, {functionCall:...}]`
- **System prompt**: sent as `systemInstruction`. Gemma models only: folded into the first `user` turn instead (#500).
- **Tool calls**: `functionCall` parts → OpenAI `tool_calls` on forward; `functionResponse` parts ← OpenAI `tool` messages.
- **Structured output**: `response_format: json_schema` → Gemini native `responseSchema` + `responseMimeType: 'application/json'`.
- **Thinking**: `generationConfig.thinkingConfig.thinkingBudget` from `reasoning_effort` or `reasoning.max_tokens`.

### Streaming

- Native Gemini SSE (`streamGenerateContent?alt=sse`) → normalized to OpenAI chunk shape in `google.ts` `streamChatCompletion()`.
- Inline tool-call dialect (`function_call` in text) rescued by same dialect detector.
- `thought_signature` preserved on tool calls (#13).

---

## 5. Responses API Shim (`/v1/responses`)

> **Source:** `server/src/routes/responses.ts`

### Purpose

Codex CLI and Agents SDK speak the **Responses API**. The shim is stateless: it stores no responses and does not chain on `previous_response_id`, so clients must send the full conversation in `input`. It translates to/from chat completions so the same router/quota/failover machinery serves both.

### Translation

| Responses API | Chat Completions |
|---------------|------------------|
| `input` (string or array), `instructions` | `messages[]` (`instructions` → system message) |
| `previous_response_id` | accepted and ignored. Sticky sessions use the `x-codex-session-id`, `session-id` or `x-session-id` header, else the first user message |
| `tools` (`type: 'function'` only; other tool types dropped), `tool_choice` | `tools` + `tool_choice` |
| `text.format` (json_schema) | `response_format: json_schema` |
| `reasoning` (`effort` / `max_tokens`; `summary` ignored) | `reasoning_effort` + thinking budget |
| `stream: true` | Responses SSE events (`response.created` … `response.completed`) |

### Streaming

- Holds the SSE skeleton until the first real content, so a failure before content fails over invisibly.
- Text streams as `response.output_text.delta`; tool calls stream as `function_call` output items (`response.output_item.added`, `response.function_call_arguments.delta` / `.done`).
- `output_text` convenience field on the final response object.

### Failover

- Shares `runFallbackLoop()` — identical retry budget, cooldowns, attempt trail.
- Exhaustion rendering maps to Responses API error shape.

---

## 6. Legacy Completions (`/v1/completions`)

Thin adapter over shared fallback loop:

- `prompt` + `suffix` → chat messages (system: "code autocomplete engine", user: prefix/suffix).
- Response: `text_completion` shape (choices[0].text).
- Streaming: `legacyCompletionChunk()` wraps upstream chunks.
- Same commit-point logic: headers held until first text; reasoning tokens counted (#764).

---

## 7. Fusion Virtual Model (`model: "fusion"`)

> **Source:** `server/src/services/fusion.ts`

- Fans prompt to **panel of diverse models** in parallel (vision/tools filtered per member).
- **Judge model** synthesizes one answer.
- Each sub-call routes through **normal path** (cooldowns, quotas, analytics).
- Streaming: additive `_fusion` frames for panel/judge events, then judge's synthesis as normal content deltas.
- Non-stream: structured-output enforcement on judge output (#516).
- Failover: panel members fail over within their own chains. The judge (a pinned judge first, then the normal chain) runs under its own first-token, per-attempt and total time limits; judge failure → fallback to best-of panel.

---

## 8. Error Handling Mid-Stream

| Scenario | Before Headers | After Headers |
|----------|----------------|---------------|
| In-band `{error}` frame | Throw → failover | Write error frame + `[DONE]` → `committed` |
| Client disconnect | `clientGone` → abort in-flight, no bench | `clientGone` → stop pulling, `committed` |
| Hedge abort (budget expiry) | `abortInFlight()` → `HedgeAbortError` → loop stops, `timedOut` exhaustion | Same |
| Empty completion (no text, no tools) | Throw `empty completion` → failover | Only reasoning was sent: fail over to a different model on the same stream (#2519) |
| Upstream classification output ("safe"/"unsafe") | Throw → failover (a961d93) | N/A |
| Tool dialect detected | Buffer → rescue at end or failover | N/A |

---

## 9. Headers Emitted on Every Response

| Header | Value |
|--------|-------|
| `X-Request-ID` | UUID (or `x-request-id` from client) |
| `X-Routed-Via` | `platform/model` (safeHeaderValue) |
| `X-Fallback-Attempts` | Failed hops before this response |
| `X-Fallback-Trail` | `platform/model keyN=class; …` (max 10) |
| `X-Fallback-Detail` | **Opt-in**: `platform/model keyN=outcome t=start+durationMs msg=summary; …` |
| `Retry-After` | Seconds until soonest cooldown expiry (429 exhaustions) |
| `X-FreeLLM-Cache` | `HIT` / `MISS` / `OFF` (response cache) |
| `X-FreeLLM-Compress` | Compression pipeline metadata |

---

## 10. Key Functions (proxy.ts)

| Function | Purpose |
|----------|---------|
| `runFallbackLoop(hooks)` | Shared attempt loop (see 04-degraded-mode) |
| `streamChunkText(chunk)` | Extract `delta.content` (tolerates no-choices frames) |
| `streamReasoningText(chunk)` | Extract `delta.reasoning_content` / `delta.reasoning` |
| `restoreSessionReasoning(messages, reasoning, platform)` | #797: replay thinking trace stripped by client |
| `rememberReasoning(sessionKey, modelKey, reasoning)` | Store per-session trace |
| `rescueInlineToolCalls(text, tools)` | Convert inline dialect → structured `tool_calls` |
| `repairToolArguments(args, schemas)` | Fix double-encoded JSON against request schemas |
| `normalizeOutboundContent(chunk)` | Coerce array `content` to a string |
| `sanitizeResponse(chunk)` | Enforce the OpenAI shape: string `model`, `finish_reason` defaults to `null`, drop `tool_calls: null` |

---

## 11. Concurrency & Cancellation

- **Client disconnect**: `res.on('close')` → `clientGone = true`, `clientAbort.abort()` → in-flight fetch canceled, lease released immediately.
- **Hedging** (1d2226a): `hedgeAbort` controller, `abortInFlight()` called when wall-clock budget expires mid-attempt. `HedgeAbortError` is **non-provider-health** → no cooldown/penalty (unless the attempt alone ran for ≥75% of the budget), renders `timedOut` exhaustion.
- **Lease release**: in the `finally` block of each attempt in `runFallbackLoop()` (`route.release()`), idempotent. Optional on `RouteResult` so a `TypeError` in `finally` cannot replace the upstream error.

---

## 12. Compression Pipeline (Opt-In)

`X-FreeLLM-Compress` header → `compressRequest(messages, {header, tools, cacheControlPrefixLength})` → returns compressed messages + cache key. Engines: `lite`, `jsoncompact`, `dedup`, `aging`, `relevance`, `hard-budget`, `filter-definitions`, `custom-filters`, `toolfilter`, `read-lifecycle`. Cache key includes `compression.cacheKey` so different compression levels never collide.

---

## 13. Response Cache (Opt-In)

- **Scope**: streaming and non-streaming, cacheable temperature (`temperature ≤ 1` or unset), `X-FreeLLM-Cache: on` or `RESPONSE_CACHE=1`.
- **Key**: SHA-256 over canonical request (model, messages, all sampling params, tools, stop, response_format, n, seed, penalties, logit_bias, logprobs, top_logprobs, reasoning_effort, compression).
- **Store**: in-memory LRU, TTL + temperature gates. Two stores — JSON bodies (persisted to SQLite) and streaming SSE (memory-only) — sharing one `RESPONSE_CACHE_MAX_ENTRIES` budget; `entries` in the stats counts both.
- **Hit**: returns cached body, `X-Routed-Via: cache`, `X-FreeLLM-Cache: HIT`, **zero provider quota consumed**. A streaming hit replays the stored SSE byte for byte.
- **Streaming store**: frames are buffered only when the request is cacheable (nothing is retained with the cache off) and dropped past a 2 MB replay ceiling. A truncated (`finish_reason: length`), errored, or aborted stream is never stored.