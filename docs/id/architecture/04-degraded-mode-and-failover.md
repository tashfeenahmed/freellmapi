[English](../en/architecture/04-degraded-mode-and-failover.md) · **Bahasa Indonesia**

# Mode Degraded & Failover — Deep Dive

> **Sumber:** `server/src/services/degradation.ts`, `server/src/lib/fallback-loop.ts`, `server/src/routes/proxy.ts`, `server/src/services/ratelimit.ts`, `server/src/services/idempotency.ts`

> **Referensi silang:** kontrak yang dilihat klien untuk `Idempotency-Key` (header, replay/409/miss, sidik jari, TTL, contoh curl) ada di [`../api/02-idempotency.md`](../api/02-idempotency.md). Berkas ini mencatat bagaimana replay itu berinteraksi dengan failover.

## 1. Mesin State Mode Degraded (f412e97)

### Tujuan

Bila sebagian besar pemasok aktif gagal serentak, probing per permintaan dan eksplorasi bandit hanya membakar anggaran retry pada rute mati. Mesin state mode degraded melacak **rasio pemasok sehat** (dipengaruhi pass health terjadwal) dan membalik gateway ke status degraded bila rasio tetap di bawah ambang selama periode bertahan.

### Mesin State

```
┌─────────────┐     ratio < threshold for DEGRADED_ENTRY_GRACE_MS     ┌─────────────┐
│   normal    │ ─────────────────────────────────────────────────────▶ │  degraded   │
└─────────────┘                                                       └─────────────┘
      ▲                                                                     │
      │     ratio ≥ threshold for DEGRADED_EXIT_GRACE_MS                  │
      └────────────────────────────────────────────────────────────────────┘
```

### Parameter (dapat disetel env)

| Variabel | Default | Arti |
|----------|---------|---------|
| `DEGRADED_HEALTHY_RATIO` | 0.5 | Fraksi pemasok yang harus punya ≥1 key dapat dipakai |
| `DEGRADED_MIN_PROVIDERS` | 3 | Minimal pemasok aktif untuk evaluasi (deployments satu pemasok tidak berfluktuasi) |
| `DEGRADED_ENTRY_GRACE_MS` | 60,000 | Waktu di bawah ambang sebelum masuk degraded |
| `DEGRADED_EXIT_GRACE_MS` | 120,000 | Waktu di atas ambang sebelum keluar (lebih lama = histerisis) |

### Tangkapan Kesehatan

```typescript
interface HealthSnapshot {
  healthyProviders: number  // enabled providers with ≥1 key in {healthy, unknown}
  totalProviders: number    // enabled providers with ≥1 key (any status)
  ratio: number             // healthy / total (1 if total=0)
}
```

- `unknown` dihitung sehat (key yang belum diprobes = dapat dipakai sampai probe menyatakan sebaliknya).
- Dihitung dari tabel `api_keys` pada setiap pass health + sesuai permintaan (dasbor, entri router).

### Perubahan Perilaku di Mode Degraded

| Aspek | Normal | Degraded |
|--------|--------|----------|
| Eksplorasi bandit | Lantai 10% (bila diaktifkan) | **Nonaktif** — bertahan pada urutan skor pemasok sehat tersisa |
| Router | `isDegraded()` diperiksa saat waktu routing | Sama |
| Endpoint health | Melaporkan `state: 'normal'` | Melaporkan `state: 'degraded', degradedAt: timestamp` |
| Pencatatan | — | `console.warn` saat masuk, `console.log` saat keluar |

### API

```typescript
isDegraded(): boolean                    // read-only, used by router
getDegradationStatus(): DegradationStatus // {healthyProviders, totalProviders, ratio, state, degradedAt}
updateDegradationState(now?): DegradationStatus // call after every health pass
resetDegradationState()                  // tests, post-start re-probe
```

---

## 2. Anggaran Retry & Hedging (1d2226a)

### Anggaran Retry Wall-Clock

- **Default**: 45 detik (`FALLBACK_TIME_BUDGET_MS`, pengaturan `fallback_time_budget_ms`, 0 = nonaktifkan).
- **Dicek SEBELUM memulai setiap retry** (percobaan ≥ 1). Percobaan 0 selalu berjalan; percobaan 1 selalu berjalan (jadi failover secara struktural mungkin meski percobaan 0 habiskan seluruh anggaran).
- **Penyajian kehabisan**: `timedOut: true` + `budgetMs` di `ExhaustionContext` → pesan memuat "(stopped early: retry time budget 45s exceeded)" (di jalur 429: "(retry time budget 45s exceeded)").

### Hedging (Batalkan yang Sedang Berjalan)

> Sebelum v2: anggaran hanya menolak *memulai* retry berikutnya. Sebuah percobaan yang macet bisa berjalan menit, menghalangi rantai.
>
> **v2 (1d2226a)**: Bila anggaran habis tengah percobaan, `abortInFlight()` membatalkan fetch upstream lewat `AbortController` (melewati sebagai `CompletionOptions.signal`).

```typescript
// In fallback-loop.ts
abortInFlight: () => hedgeAbort.abort(newHedgeAbortError())
```

- `HedgeAbortError` **bukan** kesehatan pemasok → tanpa cooldown, tanpa penalti, tanpa pembelajaran batas. Pengecualian: bila percobaan yang dibatalkan itu sendiri berjalan ≥75% anggaran (`HEDGE_BENCH_MIN_SILENT_FRACTION`), ia dicatat sebagai kegagalan retryable biasa (cooldown dan penalti).
- Menyajikan kehabisan `timedOut` (bukan kegagalan pemasok).
- Permukaan streaming memanggil `ctx.disarmHedge()` pada byte pertama / bilas header — melewati titik itu jawaban sudah dalam perjalanan, membunuhnya akan memotong respons sehat tanpa manfaat failover.

### Pengaman Pemutus Sirkuit

- `max_consecutive_upstream_fails` (pengaturan `max_consecutive_upstream_fails`, default 0 = nonaktifkan).
- Plafon hop: `fallback_max_attempts` (pengaturan `fallback_max_attempts` / env `FALLBACK_MAX_ATTEMPTS`, default 20, divalidasi ke [1, 100], #2494). Anggaran wall-clock di atas tetap batas waktu nyata.
- Menghitung kegagalan upstream retryable berurutan lintas loop percobaan.
- Terpicu → `breakerFails` di `ExhaustionContext` → **503 service_unavailable** dengan kode "upstream_unhealthy".
- "Pool yang aktif tampak tidak sehat sekarang, jadi kandidat tersisa dilewati alih-alih membakar kuota di atasnya."

---

## 3. Header X-Fallback-Detail (8cb75ac)

### Tujuan

`X-Fallback-Trail` memberi tahu **hop mana yang habis dan mengapa**. `X-Fallback-Detail` menambahkan **berapa lama biayanya** — bagian yang tidak dapat direkonstruksi agen (respons 40 detik: satu pemasok macet 39s vs empat gagal cepat).

### Format

```
X-Fallback-Detail: platform/model keyN=outcome t=startOffset+durationMs msg=summary; +N more
```

- **Waktu per hop** + pesan pemasok yang diredaksi.
- **Opsional**: `FALLBACK_DETAIL_HEADER=1` atau pengaturan `expose_fallback_detail_header` (pengaturan yang menang).
- **Anggaran**: total 2048 karakter, ringkasan pesan 120 karakter, maks 10 hop ditampilkan.
- **Hanya hop gagal**: hop yang sedang melayani tidak diketahui saat header masih terbuka (dicatat setelah dispatch kembali).

### Contoh

```
X-Fallback-Detail: google/gemini-2.5-pro key1=rate_limited t=0+1205ms msg=429 Quota exceeded; groq/llama-3.3-70b key2=upstream_error t=1205+3450ms msg=503 Service unavailable; +1 more
```

### Implementasi

```typescript
// fallback-loop.ts
formatAttemptDetail(records: AttemptTraceRecord[]): string
// AttemptTraceRecord: {platform, modelId, keyOrdinal, outcome, startOffsetMs, durationMs, errorSummary}

// Set on response (before flush):
if (isFallbackDetailHeaderEnabled() && records?.length) {
  res.setHeader('X-Fallback-Detail', safeHeaderValue(formatAttemptDetail(records), 2048));
}
```

---

## 4. Failover Klasifikasi Safe/Unsafe Polos (a961d93)

### Masalah

Beberapa relay (hari ini hanya Kilo) mengeluarkan kata klasifikasi `"safe"` atau `"unsafe"` polos sebagai **seluruh penyelesaian** alih-alih jawaban yang diminta. Ini filter konten upstream, bukan output model.

### Perbaikan

```typescript
// proxy.ts, after non-stream completion:
const text = completionTextFromChat(result);
if (!text) { throw empty completion... }

// #809: fail over on relay's bare classification output
if (isUpstreamClassificationOutput(text, route.platform)) {
  throw Object.assign(
    new Error(`empty completion from ${route.displayName} (upstream classification output)`),
    result.choices?.[0]?.finish_reason === 'length' ? { skipBench: true } : {},
  );
}
```

- `isUpstreamClassificationOutput(text, platform)` memeriksa `"safe"` / `"unsafe"` eksak (tidak peka huruf, di-trim) pada platform di `CLASSIFICATION_RELAY_PLATFORMS` (hari ini hanya `kilo`). Di platform lain ia juga cocok dengan pemberitahuan kuota relay in-band singkat ("to prevent abuse of free resources…").
- Ditangani seperti penyelesaian kosong: **fail over**, `skipBench: true` bila `finish_reason === 'length'` (reasoning menghabiskan anggaran).
- Jalur streaming: pemeriksaan yang sama pada teks teragregasi di akhir stream.

---

## 5. Loop Fallback Seragam (`lib/fallback-loop.ts`)

### Berbagi oleh Semua Permukaan

| Permukaan | Rute | Penyetusan |
|---------|-------|----------|
| `/v1/chat/completions` | `proxy.ts` | Streaming SSE + non-stream |
| `/v1/responses` | `responses.ts` | Pembingan Responses API |
| `/v1/messages` | `anthropic.ts` | Event SSE Anthropic |
| `/v1/completions` | `proxy.ts` | Legacy text_completion SSE |

### Kontrak Loop

```typescript
interface FallbackHooks {
  maxRetries?: number;              // default getFallbackMaxAttempts() (20)
  timeBudgetMs?: number;            // default getFallbackTimeBudgetMs()
  breakerLimit?: number;            // default getMaxConsecutiveUpstreamFails()
  attemptLog?: AttemptRecord[];     // mutated, used for X-Fallback-Trail
  state: FallbackState;             // skipKeys, skipModels, skipPlatforms
  clientGone?: () => boolean;       // checked before each retry
  abortInFlight?: () => void;       // hedging (v2)
  route(attempt): RouteResult;      // throws RouteError on synchronous exhaustion
  dispatch(route, attempt, ctx): Promise<'done' | 'committed'>;
  logFailure(route, err, attempt): void;
  onFatal(route, err, attempt): void;           // non-retryable → 502
  onRoutingExhausted(lastError, routeErr, exhaustion, info): void; // zero attempts
  onExhausted(exhaustion, info): void;          // retries exhausted
}
```

### Klasifikasi Percobaan (recordRetryableFailure)

| Error | Cakupan Lewati | Cooldown | Penalti Model | Pembelajaran Batas |
|-------|------------|----------|---------------|----------------|
| 401 key tidak valid (juga 403 yang menyatakan API key tidak valid) | key | 5 menit | tidak | tidak |
| 402 pembayaran diperlukan (juga dompet kosong yang dikirim sebagai 429/403) | **key, setiap model platform** (#1239) | 24 jam | tidak (#2271) | tidak |
| 403 akun diblokir | **key, setiap model platform**; platform untuk permintaan ini | 24 jam | tidak (#2271) | tidak |
| 403 model dilarang, atau paket tidak mencakup model | **model** | 24 jam | ringan (1)\* | tidak |
| 403 akun harus melakukan sesuatu dulu: tautkan Discord, verifikasi alamat e-mail, tambah kartu (#2706) | key | 24 jam | tidak | tidak |
| deret 402 atau deret 403 polos pada satu key (#2490, #2429) | **key, setiap model platform** | 24 jam | sama dengan kegagalan tunggal | tidak |
| 429 harian habis | model+key | Retry-After, lain midnight UTC berikutnya (Gemini: midnight Pacific berikutnya, tidak pernah lebih singkat) | **berat (3)**\* | ya |
| 429 sementara (rpm/tpm) | key | 90 detik / tangga | berat (3)\* | ya |
| 5xx / timeout / transport | **platform** (#788) | 90 detik / tangga | ringan (1)\* | tidak |
| penyelesaian kosong (hanya reasoning) | **model** (#2519) | bebas bila `finish_reason=length` (sampel 3 berturut-turut) | tidak | tidak |
| konteks terlalu besar (juga batas input model gratis, #2520) | model | — | tidak | ya (jendela konteks) |
| response_format diabaikan | model | — | tidak | tidak |
| argumen tool tidak valid | key | — | tidak | tidak |

\* Hanya bila tidak ada key lain yang dapat dipakai model itu. Dengan atribusi momen pemasok aktif (`routing_provider_moment_attribution`), kegagalan 429 / 5xx / timeout / transport tidak mendapat penalti model.

### Pemberhentian Model-level (#806)

- 3 kegagalan retryable lintas key dalam 15 menit → bench model di **semua key**-nya selama 10 menit (heuristik, layak probe).
- Kegagalan terikat key/akun (401, 402, akun diblokir) dan cek-in APINex tidak menghitung: mereka tidak mengatakan apa pun tentang model (#2271).
- Permintaan yang berhasil mengosongkan jendela kegagalan.

### Batas Deret Penyelesaian Kosong (#751)

- 3 penyelesaian terpotong reasoning berturut-turut pada model+key yang sama → pengecualian dibuka → cooldown/penalti/pembelajaran batas normal berlaku.
- Direset pada keberhasilan atau kegagalan yang biasa dihitung.

### Lewati Level Pemasok (#788)

- 5xx / timeout / transport / degraded → `skipPlatforms.add(platform)`.
- Seluruh pemasok dikeluarkan untuk permintaan ini — loop pindah ke pemasok berikutnya alih-alih membakar satu hop per key.

### Penyajian Kehabisan (exhaustedRetryError)

**Aggregasi paling-spesifik-lebih-dulu atas kelas percobaan:**

1. **Semua auth** → 502 `provider_error` (`provider_authentication_failed`) — berbeda dari rate-limit, pernah menyalahkan key klien.
2. **Semua context_too_large** → 413 `invalid_request_error` (`context_length_exceeded`).
3. **Semua model_not_found** → 404 `invalid_request_error` (`model_not_found`).
4. **Error terakhir = 400 degraded** (NVIDIA NIM) → 503 `service_unavailable` (`provider_degraded`).
5. **Semua provider_bad_request** (atau legasi tanpa jejak, error terakhir = bad request pemasok) → 400 `invalid_request_error` (`provider_rejected_request`). Jejak campuran dengan hanya sebagian hop bad request jatuh ke 9 — bentuk hop terakhir saja tidak pernah menyalahkan permintaan pemanggil (#1239).
6. **Semua method_not_allowed** (405 dari masukan relay) → 502 `provider_error` (`upstream_failed`), dengan pesan yang menyebut masukannya, bukan permintaannya.
7. **Pemutus sirkuit** → 503 `service_unavailable` (`upstream_unhealthy`).
8. **Semua UNAVAILABLE_UNTIL_KNOWN_TIME** (rate_limited, daily_quota_exhausted, out_of_credits, forbidden) → 429 `rate_limit_error` (`rate_limit_exceeded`) dengan `retryAtMs` + `Retry-After`.
9. **Campuran/lain** → 502 `provider_error` (`upstream_failed`) — pernah 500 (bug kita). Pesan memuat tally per kelas (`provider_bad_request ×5, out_of_credits ×3`) dan hanya mengatakan "bukan masalah permintaan Anda" bila tidak ada hop yang menolak permintaan sisi pemasok.

**Akun atau paket ditolak (#2706):** bila 403 yang menyatakan apa yang harus dilakukan pengguna adalah satu-satunya hal yang menghalangi di setiap rute, jawabannya 400 `permission_error` (`provider_account_action_required`). Ia mengutip pemasok dan tidak punya `Retry-After`. Permintaan selama bench 24 jam mendapat jawaban sama: `getAccountRefusal` membaca alasannya kembali dari log permintaan. Ini 400 karena agen coding membaca 403 sebagai masalah login mereka sendiri. Dalam rantai campuran, 8 dan 9 berlaku, dan 429 hanya menghitung rute lain.

**Kehabisan sinkron (nol percobaan):** `routingExhaustionBody(routeErr)` memetakan diagnostik ke taksonomi sama:
- Semua konfigurasi (tanpa key, tanpa pemasok) → 400 `no_providers_configured`, karena agen mengulang 503 berkali-kali sebelum menampilkannya; 503 saat key aktif hanya gagal cek health-nya
- Semua too_large (+ konfigurasi) → 413 `context_length_exceeded`
- Sebagian time_bound, sisanya konfigurasi/too_large → 429 dengan `retryAtMs`
- Lain → 429 `routing_exhausted`

---

## 6. Jejak Percobaan & Header

### X-Fallback-Attempts

Jumlah hop gagal sebelum respons ini (saat keberhasilan DAN kehabisan).

### X-Fallback-Trail

```
platform/model key1=class; platform/model key2=class; +N more
```

- `class` ∈ `AttemptErrorClass` (auth, out_of_credits, daily_quota_exhausted, model_not_found, forbidden, context_too_large, provider_bad_request, method_not_allowed, empty_completion, format_ignored, invalid_tool_arguments, timeout, rate_limited, upstream_error, error).
- Maks 10 ditampilkan, batas 1024 karakter.

### X-Fallback-Detail (opsional)

Lihat §3 di atas.

---

## 7. Fungsi Kunci (degradation.ts)

| Fungsi | Tujuan |
|----------|---------|
| `computeHealthSnapshot()` | Membaca `api_keys` → `{healthyProviders, totalProviders, ratio}` |
| `updateDegradationState(now)` | Langkah mesin state, dipanggil setelah pass health |
| `isDegraded()` | Gerbang router |
| `getDegradationStatus()` | Dasbor + endpoint health |
| `resetDegradationState()` | Uji / probe ulang saat boot |

---

## 8. Fungsi Kunci (fallback-loop.ts)

| Fungsi | Tujuan |
|----------|---------|
| `runFallbackLoop(hooks)` | Loop utama |
| `newFallbackState()` | `{skipKeys, skipModels, skipPlatforms}` baru |
| `cooldownDecisionForError(route, err)` | Tangga + Retry-After + provenance |
| `recordRetryableFailure(route, err, state, now)` | Buku besar lengkap |
| `recordAuthFailure(route, state)` | 401: lewati key, bench 5 menit, pemicu validasi ulang |
| `recordUpstreamSuccess(route, tokens)` | Akun + kosongkan deret + tandai key sehat |
| `exhaustedRetryError(lastError, maxRetries, ctx)` | Status terminal + body yang jujur |
| `routingExhaustionBody(routeErr)` | Kehabisan nol percobaan dari diagnostik |
| `setFallbackHeaders(res, failedAttempts, trail)` | X-Fallback-Attempts + X-Fallback-Trail |
| `setExhaustionHeaders(res, body)` | Retry-After dari `retryAtMs` |
| `formatAttemptTrail(attempts)` | Jejak percobaan di dalam pesan kehabisan (`keyN: class`); nilai header dibangun di `setFallbackHeaders` |
| `formatAttemptDetail(records)` | Nilai X-Fallback-Detail |
| `isFallbackDetailHeaderEnabled()` | Pengaturan → env → false |
| `getFallbackTimeBudgetMs()` | Pengaturan → env → 45 detik |
| `msUntilNextUtcMidnight()` | Bench kuota harian bila tanpa Retry-After (non-Google) |
| `msUntilNextPacificMidnight()` | Bench kuota harian untuk Google (Gemini reset di midnight Pacific) |

---

## 9. Alur: Permintaan Masuk ke Gateway Degraded

```
request → /v1/chat/completions
  ├─ isDegraded() = true
  │   └─ router: exploration DISABLED, scored order only
  ├─ runFallbackLoop()
  │   ├─ attempt 0: route() → best healthy model
  │   ├─ dispatch() → 429 daily exhausted
  │   │   └─ recordRetryableFailure() → cooldown (authoritative: Retry-After, else next UTC midnight; Gemini: midnight Pacific)
  │   │   └─ skipKeys.add() (daily exhausted = this model+key)
  │   ├─ attempt 1: route() → next healthy (skipKeys honored)
  │   ├─ ... budget check before each retry ...
  │   ├─ budget exceeded mid-attempt 3
  │   │   └─ abortInFlight() → HedgeAbortError
  │   │   └─ loop stops, timedOut exhaustion
  │   └─ onExhausted() → 429 with X-Fallback-Detail + Retry-After
  └─ response headers: X-Fallback-Attempts, X-Fallback-Trail, X-Fallback-Detail
```

---

## 10. Replay Idempotency-Key — Interaksi Failover

> Kontrak lengkap untuk klien: [`../api/02-idempotency.md`](../api/02-idempotency.md). Bagian ini adalah referensi silang arsitektur.

### Posisinya di Jalur Permintaan

```
request → /v1/chat/completions
  ├─ [BEFORE routing, after the response-cache lookup] Idempotency lookup  (proxy.ts:~2488-2535)
  │   ├─ hit + fingerprint matches  → replay 200 with X-Routed-Via: idempotency (zero cost, no routing)
  │   ├─ hit + fingerprint differs → 409 idempotency_key_conflict (fail fast, no provider hit)
  │   └─ miss / streaming / no key → runFallbackLoop() → provider
  └─ [AFTER success, non-stream only] Persist response if finish_reason !== 'length'
      └─ storeIdempotencyResult(keyHash, fingerprint, 200, body)  (proxy.ts:~3461-3476)
```

Pencarian terjadi **setelah** pencarian cache respons (cache `HIT` mengembalikan lebih dulu; cache di-kunci oleh isi permintaan, idempotency terikat pemanggil per hash key) dan **sebelum** `newFallbackState()` — replay tidak pernah masuk loop fallback, tidak pernah menyentuh `routeRequest`, dan tidak pernah menghabiskan sewa kuota.

### Apa yang Disimpan / Diterapkan

- Hanya sidik jari `SHA-256(key)` + `SHA-256(model+messages+temperature/top_p/max_tokens/tools/tool_choice + opsi pembuatan: stop, parallel_tool_calls, parameter sampling)` yang disimpan; kunci mentah tidak pernah disimpan (`hashIdempotencyKey`, `computeIdempotencyFingerprint` di `server/src/services/idempotency.ts:46-70`).
- `response_status` + `response_body` (body `outboundBody` yang telah dibersihkan yang diterima klien) diterapkan apa adanya. Replay tidak membawa header `X-Fallback-*` dan tidak menulis baris analitik — semantik biaya nol sama seperti cache `HIT`.
- Streaming (`stream: true`) dan turn terpotong (`finish_reason === 'length'`) tidak pernah disimpan — konsisten dengan cache respons.

### Tidak Di-gabung Saat Sedang Berjalan (95bc46f)

Permintaan kedua dengan `Idempotency-Key` yang sama yang datang **saat yang pertama masih berjalan** **tidak** digabung: hanya klaim **selesai** yang dapat diklaim, jadi keduanya dijalankan. `storeIdempotencyResult` kedua menggantikan yang pertama. Melindungi jendela itu memerlukan klaim `pending` dengan TTL singkat agar crash tidak bisa mengunci key untuk 24 jam — sengaja di luar cakupan (`idempotency.ts:17-20`).

### TTL & Kedaluwarsa

- `IDEMPOTENCY_TTL_MS` (default `24 jam`, `idempotencyTtlMs()` di `idempotency.ts:40-42`, guard `envNum`) menetapkan `expires_at_ms = now + ttl`.
- Baris kedaluwarsa di-sweep lalai per `key_hash` pada `storeIdempotencyResult` berikutnya (`DELETE WHERE key_hash = ? AND expires_at_ms <= ?`) plus indeks `idx_idempotency_claims_expires`; pencarian di mana `expires_at_ms <= now` adalah `miss`.

### Interaksi dengan Mode Degraded & Hedging

- Replay `idempotency` melewati `isDegraded()` sepenuhnya — ia sudah sukses dan tidak berkonsultasi dengan gerbang eksplorasi router.
- Sebuah `miss` yang kemudian masuk loop fallback tunduk pada aturan normal mode degraded (eksplorasi nonaktif, anggaran retry, hedging via `abortInFlight`). Jalur `409` tidak pernah masuk loop.
- `HedgeAbortError` dan kegagalan lain yang bukan kesehatan pemasok yang menyebabkan kehabisan `timedOut` tidak menyimpan klaim untuk `Idempotency-Key` itu — percobaannya tidak sukses.

Lihat [`../api/02-idempotency.md`](../api/02-idempotency.md) untuk kontrak header, rincian sidik jari, body `409`, TDD per bidang, dan contoh ulang `curl` lengkap.
