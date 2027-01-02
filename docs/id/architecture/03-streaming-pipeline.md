[English](../en/architecture/03-streaming-pipeline.md) · **Bahasa Indonesia**

# Pipeline Streaming — Deep Dive

> **Sumber:** `server/src/routes/proxy.ts`, `server/src/routes/responses.ts`, `server/src/routes/anthropic.ts`, `server/src/lib/fallback-loop.ts`

## 1. Prinsip Desain

- **Hanya SSE** — nol WebSocket. Setiap permukaan (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`, `/completions` legasi) menyalurkan lewat Server-Sent Events.
- **Integritas turn**: stream divalidasi sebagai *turn*, bukan transport. Konten nyata ditahan sampai payload yang dapat dipakai pertama, sehingga percobaan yang gagal sebelum konten beralih bersih ke pemasok berikutnya.
- **Keep-alive opsional (`STREAM_KEEPALIVE_MS`, default `0`, direkomendasikan `10000`)**: nonaktif secara default. Bila disetel (direkomendasikan `10000` ms untuk klien dengan batas waktu header respons singkat seperti 15s, #2217), saat stream menunggu lebih lama dari interval sebelum konten nyata pertama (termasuk await pra-routing seperti routing keputusan), FreeLLMAPI membilas header streaming HTTP 200: rute SSE mengirim frame tanpa konten (`: keepalive` pada OpenAI/Responses/Gemini SSE, `ping` pada `/v1/messages`), sedangkan format non-SSE (Ollama NDJSON, Gemini JSON-array) membilas header sekali tanpa byte body. Timer berhenti di titik commit, sehingga stream cepat tetap byte-per-byte tak berubah sepanjang hayatnya. Karena belum ada konten model yang dikirim, failover pemasok tetap berjalan pada stream yang sama. Pertukaran saat diaktifkan untuk penundaan melewati interval: header `X-Routed-Via` / `X-Fallback-*` tidak dapat dikirim setelah header awal dibilas (trailer HTTP sengaja tidak dipakai karena Fetch mengabaikannya dan proxy sering membuffer atau membuangnya), dan kegagalan setelah pembilas awal datang sebagai HTTP 200 dengan error valid protokol di dalam stream alih-alih status non-200 + `Retry-After` (`retryAtMs` tetap di body error bila didukung). Pertahankan `STREAM_KEEPALIVE_MS=0` untuk susunan yang bergantung pada kode status HTTP (misalnya router LiteLLM di depan).
- **Failover di tengah stream**: bila error datang sebelum konten nyata dikirim, ia beralih; setelah konten nyata dikirim, frame error ditampilkan jujur (`stream_error`, error Anthropic, atau `response.failed`).
- **Loop fallback seragam** — semua permukaan berbagi `lib/fallback-loop.ts` untuk anggaran retry, cooldown, jejak percobaan, dan penyajian kehabisan.

---

## 2. Chat Completions OpenAI (`/v1/chat/completions`)

### Alur Permintaan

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

### Pompa Streaming (`proxy.ts` baris ~2810–3160)

**Mesin state per percobaan:**

```
mode = 'undecided' | 'passthrough' | 'dialect' | 'json'
heldText = ''
preamble = []          // role/keep-alive chunks held until mode decided
toolCallAcc = new ToolCallAccumulator()
ttfbMs = null          // first token of ANY kind (content or reasoning)
headerSent = false
```

**Per chunk:**

1. **Penangkapan metadata**: `upstreamModel` (frame pertama dengan field `model`), `lastMeta` (id/created/model untuk pembungkusan kita).
2. **Frame error in-band** (`{error:..., choices: undefined}`):
   - Sebelum header: throw → failover
   - Sesudah header: tulis frame error + `[DONE]` → `committed`
3. **Frame usage**: ditangkap kapan pun ia jatuhkan (tanpa pilihan atau pada pilihan terakhir), di-emit ulang sekali setelah chunk finish kita.
4. **Akumulasi reasoning** (#764): `streamReasoningText()` mengekstrak `reasoning_content` / `reasoning`; ditambahkan ke `streamReasoning` untuk memori sesi + akuntansi token.
5. **Delta tool-call**: di-buffer di `toolCallAcc`, argumen diperbaiki terhadap skema permintaan di akhir.
6. **Teks konten**: `streamChunkText()` mengekstrak `delta.content`.
7. **TTFB** (#764): dicatat pada **token pertama dari jenis apa pun** (konten ATAU reasoning).
8. **Keputusan mode**:
   - `undecided` + `wantsTools` + `startsWithDialectMarker(heldText)` → `dialect` (buffer semuanya)
   - `undecided` + `response_format` disetel → `json` (buffer semuanya, tegakkan JSON di akhir, #933)
   - `undecided` + `!wantsTools` ATAU `!couldBecomeDialectMarker` ATAU `heldText > 256` → `passthrough`, bilas header, alirkan
   - `passthrough` → kirim segera (buang tool_calls dari delta, terbitkan lengkap di akhir)
   - `dialect` / `json` → terus men-buffer
9. **Chunk kosong** (role/keep-alive/reasoning-saja): ditahan di `preamble` sampai bilas. Reasoning yang melewati `REASONING_HOLD_MAX_MS` (15 detik) membilas header lebih awal lalu mengalir live, sehingga klien pengawasan idle tetap terhubung (#1642); kegagalan setelah itu adalah error tengah stream.

**Akhir stream (bersih):**

1. Susun tool-call yang di-buffer → `repairToolArguments()` terhadap skema permintaan.
2. Bila mode `dialect`: `rescueInlineToolCalls(heldText)` → `tool_calls` terstruktur atau failover.
3. Terbitkan tool-call lengkap (chunk tunggal, `finish_reason: 'tool_calls'`).
4. Terbitkan chunk akhir (`finish_reason: 'stop' | 'length' | upstreamFinish`).
5. Terbitkan frame usage yang ditangkap.
6. `recordUpstreamSuccess()`, `logRequest()`, `observeServedModel()`, simpan di cache bila berlaku.

**Error tengah stream:**

- Sebelum header: throw → failover (model berikutnya)
- Sesudah header: tulis frame `stream_error` + `[DONE]` → `committed` (loop berhenti, tanpa failover lanjutan)

### Akuntansi Token (Streaming)

- **Token output**: `ceil((text.length + reasoning.length) / 4)` per chunk — token reasoning adalah pemakaian nyata (#764).
- **TTFB**: wall-clock ke token konten ATAU reasoning pertama.
- **Rekonsiliasi non-stream**: blok `usage` pemasok mengalahkan estimasi.

---

## 3. Pesan Anthropic (`/v1/messages`)

### Lapis Terjemahan (`routes/anthropic.ts`)

| Anthropic | OpenAI (internal) |
|-----------|-------------------|
| `messages[]` (tanpa peran system) | `system` + `messages[]` |
| blok `tool_use` di konten | array `tool_calls` |
| blok `tool_result` | pesan `tool` |
| `stop_reason: 'tool_use'` | `finish_reason: 'tool_calls'` |
| anggaran/tipe `thinking` | `reasoning_effort` |

**Streaming**: SSE OpenAI upstream → chunk-per-chunk diterjemahkan ke event SSE Anthropic (`message_start`, `content_block_start`, `content_block_delta`, `content_block_stop`, `message_delta`, `message_stop`). Blok tool-use dirender sebagai blok konten `tool_use` terstruktur, bukan teks in-band.

### Pemetaan Error (kehabisan)

| Jenis FreeLLM | Jenis Anthropic |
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

### Terjemahan Permintaan (`providers/google.ts`)

- **Konten berbasis parts**: `parts: [{text:...}, {inlineData:...}, {functionCall:...}]`
- **Sistem prompt**: dikirim sebagai `systemInstruction`. Hanya model Gemma: digabung ke turn `user` pertama (#500).
- **Tool call**: bagian `functionCall` → `tool_calls` OpenAI saat meneruskan; bagian `functionResponse` ← pesan `tool` OpenAI.
- **Keluaran terstruktur**: `response_format: json_schema` → `responseSchema` native Gemini + `responseMimeType: 'application/json'`.
- **Thinking**: `generationConfig.thinkingConfig.thinkingBudget` dari `reasoning_effort` atau `reasoning.max_tokens`.

### Streaming

- SSE Gemini native (`streamGenerateContent?alt=sse`) → dinormalkan ke bentuk chunk OpenAI di `google.ts` `streamChatCompletion()`.
- Dialek tool-call in-line (`function_call` di teks) diselamatkan oleh detektor dialek yang sama.
- `thought_signature` dipertahankan pada tool call (#13).

---

## 5. Cakram Responses API (`/v1/responses`)

> **Sumber:** `server/src/routes/responses.ts`

### Tujuan

Codex CLI dan Agents SDK berbicara **Responses API**. Cakram ini tanpa estado: ia tidak menyimpan respons dan tidak berantai pada `previous_response_id`, sehingga klien harus mengirim seluruh percakapan di `input`. Ia menerjemahkan ke/dari chat completions sehingga mesin router/kuota/failover yang sama melayani keduanya.

### Terjemahan

| Responses API | Chat Completions |
|---------------|------------------|
| `input` (string atau array), `instructions` | `messages[]` (`instructions` → pesan system) |
| `previous_response_id` | diterima dan diabaikan. Sesi menempel memakai header `x-codex-session-id`, `session-id`, atau `x-session-id`, lain pesan pengguna pertama |
| `tools` (hanya `type: 'function'`; tipe tool lain dibuang), `tool_choice` | `tools` + `tool_choice` |
| `text.format` (json_schema) | `response_format: json_schema` |
| `reasoning` (`effort` / `max_tokens`; `summary` diabaikan) | `reasoning_effort` + anggaran thinking |
| `stream: true` | Event SSE Responses (`response.created` … `response.completed`) |

### Streaming

- Menahan rangkaian SSE sampai konten nyata pertama, sehingga kegagalan sebelum konten beralih secara tak terlihat.
- Teks mengalir sebagai `response.output_text.delta`; tool call mengalir sebagai item keluaran `function_call` (`response.output_item.added`, `response.function_call_arguments.delta` / `.done`).
- Field kenyamanan `output_text` pada objek respons akhir.

### Failover

- Berbagi `runFallbackLoop()` — anggaran retry, cooldown, jejak percobaan identik.
- Penyajian kehabisan dipetakan ke bentuk error Responses API.

---

## 6. Kompletesi Legasi (`/v1/completions`)

Adaptor tipis di atas loop fallback bersama:

- `prompt` + `suffix` → pesan chat (system: "code autocomplete engine", user: prefix/suffix).
- Respons: bentuk `text_completion` (choices[0].text).
- Streaming: `legacyCompletionChunk()` membungkus chunk upstream.
- Logika titik commit yang sama: header ditahan sampai teks pertama; token reasoning dihitung (#764).

---

## 7. Model Virtual Fusion (`model: "fusion"`)

> **Sumber:** `server/src/services/fusion.ts`

- Menyebarkan prompt ke **panel model beragam** paralel (vision/tools difilter per anggota).
- **Model hakim** menyintesiskan satu jawaban.
- Setiap pemanggilan bawah melalui **jalur normal** (cooldown, kuota, analitik).
- Streaming: frame `_fusion` tambahan untuk event panel/hakim, lalu sintesis hakim sebagai delta konten normal.
- Non-stream: tegakkan keluaran terstruktur pada output hakim (#516).
- Failover: anggota panel beralih di dalam rantai masing-masing. Hakim (hakim yang ditambal dulu, lalu rantai normal) berjalan di bawah batas waktu per token pertama, per percobaan, dan totalnya; kegagalan hakim → fallback ke terbaik-dari-panel.

---

## 8. Penanganan Error Di Tengah Stream

| Skenario | Sebelum Header | Sesudah Header |
|----------|----------------|---------------|
| Frame `{error}` in-band | Throw → failover | Tulis frame error + `[DONE]` → `committed` |
| Putus koneksi klien | `clientGone` → batalkan yang sedang berjalan, tanpa bench | `clientGone` → berhenti menarik, `committed` |
| Abort hedge (habisnya anggaran) | `abortInFlight()` → `HedgeAbortError` → loop berhenti, kehabisan `timedOut` | Sama |
| Penyelesaian kosong (tanpa teks, tanpa tool) | Throw `empty completion` → failover | Hanya reasoning yang dikirim: beralih ke model berbeda pada stream yang sama (#2519) |
| Kelas keluaran pemasok ("safe"/"unsafe") | Throw → failover (a961d93) | N/A |
| Dialek tool terdeteksi | Buffer → selamatkan di akhir atau failover | N/A |

---

## 9. Header yang Dikiripkan pada Setiap Respons

| Header | Nilai |
|--------|-------|
| `X-Request-ID` | UUID (atau `x-request-id` dari klien) |
| `X-Routed-Via` | `platform/model` (safeHeaderValue) |
| `X-Fallback-Attempts` | Hop yang gagal sebelum respons ini |
| `X-Fallback-Trail` | `platform/model keyN=class; …` (maks 10) |
| `X-Fallback-Detail` | **Opsional**: `platform/model keyN=outcome t=start+durationMs msg=summary; …` |
| `Retry-After` | Detik sampai kedaluwarsa cooldown terdekat (kehabisan 429) |
| `X-FreeLLM-Cache` | `HIT` / `MISS` / `OFF` (cache respons) |
| `X-FreeLLM-Compress` | Metadata pipeline kompresi |

---

## 10. Fungsi Kunci (proxy.ts)

| Fungsi | Tujuan |
|----------|---------|
| `runFallbackLoop(hooks)` | Loop percobaan bersama (lihat 04-degraded-mode) |
| `streamChunkText(chunk)` | Ekstrak `delta.content` (tahan frame tanpa choices) |
| `streamReasoningText(chunk)` | Ekstrak `delta.reasoning_content` / `delta.reasoning` |
| `restoreSessionReasoning(messages, reasoning, platform)` | #797: replay jejak thinking yang dibuang klien |
| `rememberReasoning(sessionKey, modelKey, reasoning)` | Simpan jejak per sesi |
| `rescueInlineToolCalls(text, tools)` | Ubah dialek in-line → `tool_calls` terstruktur |
| `repairToolArguments(args, schemas)` | Perbaiki JSON ganda-enkode terhadap skema permintaan |
| `normalizeOutboundContent(chunk)` | Koersi array `content` menjadi string |
| `sanitizeResponse(chunk)` | Tegakkan bentuk OpenAI: string `model`, `finish_reason` default `null`, buang `tool_calls: null` |

---

## 11. Konkurensi & Pembatalan

- **Putus koneksi klien**: `res.on('close')` → `clientGone = true`, `clientAbort.abort()` → fetch yang sedang berjalan dibatalkan, sewa dilepas segera.
- **Hedging** (1d2226a): pengendali `hedgeAbort`, `abortInFlight()` dipanggil saat anggaran wall-clock habis tengah percobaan. `HedgeAbortError` **bukan** kesehatan pemasok → tanpa cooldown/penalti (kecuali percobaan itu sendiri berjalan ≥75% anggaran), menyajikan kehabisan `timedOut`.
- **Plepasan sewa**: di blok `finally` setiap percobaan dalam `runFallbackLoop()` (`route.release()`), idempotent. Opsional pada `RouteResult` sehingga `TypeError` di `finally` tidak dapat menggantikan error upstream.

---

## 12. Pipeline Kompresi (Opsional)

Header `X-FreeLLM-Compress` → `compressRequest(messages, {header, tools, cacheControlPrefixLength})` → mengembalikan pesan terkompresi + kunci cache. Mesin: `lite`, `jsoncompact`, `dedup`, `aging`, `relevance`, `hard-budget`, `filter-definitions`, `custom-filters`, `toolfilter`, `read-lifecycle`. Kunci cache memasukkan `compression.cacheKey` sehingga tingkat kompresi yang berbeda tidak pernah bertabrakan.

---

## 13. Cache Respons (Opsional)

- **Cakupan**: streaming dan non-streaming, suhu dapat di-cache (`temperature ≤ 1` atau tak disetel), `X-FreeLLM-Cache: on` atau `RESPONSE_CACHE=1`.
- **Kunci**: SHA-256 atas permintaan kanonik (model, pesan, semua parameter sampling, tools, stop, response_format, n, seed, penalti, logit_bias, logprobs, top_logprobs, reasoning_effort, compression).
- **Penyimpan**: LRU di memori, gerbang TTL + suhu. Dua penyimpan — body JSON (disimpan ke SQLite) dan SSE streaming (hanya memori) — berbagi anggaran `RESPONSE_CACHE_MAX_ENTRIES` satu; `entries` pada statistik menghitung keduanya.
- **Hit**: mengembalikan body tersimpan, `X-Routed-Via: cache`, `X-FreeLLM-Cache: HIT`, **nol kuota pemasok terpakai**. Hit streaming memutar ulang SSE tersimpan byte per byte.
- **Penyimpan streaming**: frame hanya di-buffer bila permintaan dapat di-cache (sesuatu tidak disimpan dengan cache mati) dan dibuang di atas plafon replay 2 MB. Stream yang terpotong (`finish_reason: length`), gagal, atau dibatalkan tidak pernah disimpan.
