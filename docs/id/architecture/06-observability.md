[English](../en/architecture/06-observability.md) · **Bahasa Indonesia**

# Observabilitas — Deep Dive

> **Sumber:** `server/src/lib/server-logs.ts`, `server/src/routes/logs.ts`, `server/src/lib/request-log.ts`, `server/src/lib/log-redaction.ts`, `server/src/lib/attempt-trace.ts`

## 1. Penyaji Log Server (`server-logs.ts`)

> **Panduan untuk pengguna:** penyaji dasbor, penyimpanan dua lapisnya, API polling (`/api/logs`, yang juga mengembalikan jumlah per level, dan `/api/logs/clear`), variabel lingkungan, dan implementasi klien React didokumentasikan di **[`logs/01-server-logs-viewer.md`](../logs/01-server-logs-viewer.md)**. Bagian ini mencakup internals yang sengaja tidak dimasukkan dalam panduan itu.

Penyimpan menyimpan ring memori 1000 entri (semua level) plus tabel SQLite `server_logs` yang persisten (hanya warn/error) di balik satu ruang id berbasis `sinceId`. Untuk kontrak yang dilihat operator (kapasitas lapis, retensi, semantik cursor, bentuk permintaan/respons), lihat [Panduan Penyaji Log Server](../logs/01-server-logs-viewer.md#two-tier-store) dan [Kontrak API-nya](../logs/01-server-logs-viewer.md#api-contract).

### Jalur Ingest

```
console.log/warn/error/debug/trace
    │
    ▼
lib/log-redaction.ts (console wrapper)
    ├─ redacts secrets (API keys, tokens, auth headers, etc.)
    ▼
server-logs.ts.recordConsoleLine(level, args)
    ├─ formats args (Error → stack, objects → inspect depth 2)
    ├─ noise filter + length cap
    ├─ pushes to ring (splice if > 1000)
    └─ if level ∈ {warn, error} → persist(entry) → INSERT INTO server_logs
```

**Pengaman reentransi:**
- `mirroring` — `providerLog()` mencerminkan ke stdout lewat console yang dibungkus; mencegah ingest ganda.
- `persisting` — lapis DB dapat mencatat (busy timeout, izin); melewati tulis persist tapi ring masih menerima.
- `seeding` — probe seed boot membaca DB, yang bisa mencatat.

### Log Provider Terstruktur

```typescript
providerLog(level, message, { provider, model, event, requestId })
```

- Dicatat dengan metadata untuk penyaringan dasbor **dan** dicerminkan ke stdout (di-redaksi).
- Dipakai oleh: Health checker, Cooldown probe, Model probe, Model retirement, Budget alerts.

### Boot Preload

Pada ingest pertama (atau pemanggilan eksplisit `initServerLogs()`):
1. Isi `lastId` dari `MAX(id)` di `server_logs`.
2. Preload 200 baris persisten terbaru (baru-pertama, dibalik ke tertua-pertama di ring).
3. Menganotasi ulang entri ring pra-DB **di atas** maksimum persisten (ID unik lintas lapis).

### Kueri & Pemeliharaan

API kueri publik (`queryLogs({ levels, q, provider, event, sinceId, limit })`), lencana jumlah per level (`levelCounts()`), dan perilaku clear/reset (`clearLogs()`, `resetServerLogsForTest()`) diatur dalam [Kontrak API Penyaji Log Server](../logs/01-server-logs-viewer.md#api-contract). Penghitung ID dipertahankan lintas `clearLogs()` sehingga cursor dasbor tidak pernah melihat id duplikat.

### Logger file desktop

Aplikasi desktop tidak punya terminal teramat, jadi ia menyalurkannya setiap baris konsol ke **logger file** (`desktop/src/logger.ts`, ditambahkan di `90aaa5b`) alih-alih mengandalkan ring memori: `<data dir>/logs/freeapi.log`, plus satu `freeapi.log.1` yang dirotasi setiap 1 MB. Pembungkus redaksi yang sama mengalir ke ring (server) dan ke file (desktop), sehingga rahasia tidak mencapai file juga. Kode reset password desktop muncul di sini — lihat [FAQ Install & deploy](../install/01-install.md#where-are-the-logs).

---

## 2. Analitik Permintaan (`request-log.ts`)

### Baris per Permintaan (`requests` table)

| Kolom | Sumber |
|--------|--------|
| `platform`, `model_id`, `key_id` | RouteResult |
| `request_type` | `'chat'` (default), `'embedding'`, `'moderation'`, `'rerank'`, `'search'`, atau modality baris media (mis. `'image'`, `'transcription'`) |
| `status` | `'success' \| 'error' \| 'canceled'` |
| `input_tokens`, `output_tokens` | Pemakaian pemasok + estimasi |
| `latency_ms` | Wall-clock |
| `ttfb_ms` | Token pertama (isi ATAU reasoning) |
| `error` | Pesan pemasok yang sudah diredaksi |
| `created_at` | Timestamp (SQLite `datetime('now')`, UTC) |
| `client_ip` | IP pemanggil, disimpan apa adanya (tidak di-hash) dan ditampilkan pada pemanggilan terbaru dasbor. `REQUEST_ANALYTICS_LOG_CLIENT=false` menyimpan `NULL` alih-alih |
| `client_user_agent` | `User-Agent` pemanggil, 256 karakter pertama (opt-out sama) |
| `client_agent` | Keluarga klien yang diklasifikasikan dari permintaan (opt-out sama) |
| `served_model` | Model yang dilaporkan upstream (observabilitas) |
| `attempts_request_id` | Pada baris kegagalan tengah tangga: baris terminal yang memegang jejak percobaan |
| `caller` | Jalan jalur gateway yang menghasilkan permintaan |

### `execution_id` dan dimensi `caller`

Setiap body JSON yang dikirim rute chat completion — sukses, replay cache/idempotency, dan error sama-sama — membawa `execution_id` di level teratas yang memegang nilai yang sama dengan header `X-Request-ID`, sehingga klien yang hanya menyimpan body respons masih bisa menemukan barisnya dan jejak percobaannya. Itu ditandai pada salinan keluar, sehingga hit cache yang direplay melaporkan id *permintaan itu*, bukan yang mengisi cache. Frame streaming menghilangkannya (header memikirkannya di sana).

`requests.caller` mencatat permukaannya: hari ini setiap jalur inferensi menulis `http` (proxy OpenAI-compatible, `/v1/responses`, `/v1/messages`, kawat Ollama dan Gemini, sub-pemanggilan fusion, dan `ask_freellmapi`). Alat inferensi MCP sengaja memutar melalui rute `/v1/chat/completions` lokal yang sama, sehingga mewarisi routing, fallback, cache, akuntansi token, dan penanganan error identik alih-alih menjaga implementasi inferensi kedua. Alat `/mcp` lain adalah pemanggilan introspeksi/kontrol lokal. Playground dasbor juga memanggil endpoint HTTP yang sama seperti klien lain. Kolomnya bebas bentuk, sehingga permukaan baru tidak butuh migrasi.

### Jejak Percobaan (`request_attempts` table)

Satu baris per percobaan:

| Kolom | Tujuan |
|--------|---------|
| `request_id` | FK ke baris `requests` terminal |
| `ordinal` | 0-based |
| `platform`, `model_id` | Apa yang dicoba |
| `key_ordinal`, `key_label` | Ordinal key per-permintaan dan label key pada saat percobaan (bukan id key) |
| `outcome` | `ok` / `committed` / `client_abort` atau `AttemptErrorClass` (auth, rate_limited, upstream_error, ...) |
| `start_offset_ms`, `duration_ms` | Offsets dari awal tangga, wall-clock per percobaan |
| `error_summary` | Pesan pemasok yang diredaksi (≤200 karakter) |

- Ditulis satu kali per permintaan setelah respons selesai, termasuk percobaan akhir yang berhasil. Header `X-Fallback-Trail` / `X-Fallback-Detail` berasal dari jejak memori yang sama, bukan dari tabel ini.
- Memungkinkan drill-down per permintaan di dasbor.

### Agregat (`request_hourly` table + total seumur hidup di `settings`)

`logRequest()` memperbarui satu baris `request_hourly` per jam (permintaan, jumlah sukses/error, token input/output) dan total seumur hidup `total_requests` / `total_input_tokens` / `total_output_tokens` dalam transaksi yang sama, sehingga total bertahan saat baris mentah dipangkas. Grafik dasbor (jendela 24 jam / 7 hari / 30 hari / 90 hari):
- Latensi p50 / p95 / p99
- TTFB p50 / p95
- Throughput token
- Tingkat keberhasilan
- Penghematan biaya estimasi
- Rincian per-provider / per-model / per-key

---

## 3. Redaksi Log (`log-redaction.ts`)

### Apa yang Diredaksi

| Pola | Pengganti |
|---------|-------------|
| `Bearer <token>` | `Bearer [redacted]` |
| `x-api-key: <key>` | `x-api-key: ***` |
| `x-goog-api-key: <key>` | `x-goog-api-key: ***` |
| awalan key pemasok yang dikenali (`sk-`, `gsk_`, `AIza…`, `hf_`, `freellmapi-`, …) | `[redacted-key]` |
| `api_key=`, `token=`, `secret=`, `password=`, `encryption_key=`, … di string kueri, dump env, dan body JSON | `<name>=[redacted-key]` |
| JWT, kunci gabungan bertitik, run alfanumerik 32+ karakter | `[redacted-token]` |

- Satu lewat di pembungkus konsol → **semua** jalur log (konsol, providerLog, baris boot) diredaksi.
- Idempoten: teks yang sudah diredaksi tetap lewat tanpa perubahan.

---

## 4. Tracing Attempt (`attempt-trace.ts`)

### Lingkup AsyncLocalStorage

Setiap permintaan mendapat lingkup `AsyncLocalStorage<RequestTrace>`:

```typescript
interface RequestTrace {
  records: AttemptTraceRecord[];
  requestRowIds: number[]; // `requests` rows logged in this run; the last is the terminal row
}

interface AttemptTraceRecord {
  ordinal: number;         // 0-based position in the ladder
  platform: string;
  modelId: string;
  keyOrdinal: number;      // 1-based per request
  keyLabel: string | null; // api_keys.label at attempt time
  outcome: AttemptOutcome; // 'ok' | 'committed' | 'client_abort' | AttemptErrorClass
  startOffsetMs: number;   // relative to request start
  durationMs: number;
  errorSummary: string | null; // redacted, ≤200 chars
}
```

- `runWithRequestTrace(trace, fn)` membungkus loop fallback.
- `runFallbackLoop()` mencatat offset awal, durasi, hasil, dan ringkasan setiap percobaan.
- `getRequestTrace()` membaca lingkup saat ini (untuk header `X-Fallback-Detail`).

### Hasil

| Hasil | Arti |
|---------|---------|
| `ok` | Percobaan menghasilkan respons klien |
| `committed` | Stream menyiapkan byte nyata, lalu berakhir tanpa penyelesaian bersih |
| `client_abort` | Klien memutus sambungan tengah percobaan; buku besar kegagalan tidak berjalan |
| `AttemptErrorClass` (`rate_limited`, `timeout`, `auth`, …) | Percobaan gagal dan loop beralih |

---

## 5. Endpoint Kesehatan (`/api/health`, `/livez`, `/readyz`, `/v1/providers`)

| Endpoint | Tujuan |
|----------|---------|
| `GET /livez` | Proses hidup: DB terjangkau dan kunci enkripsi dimuat, selain itu 503 (liveness k8s) |
| `GET /readyz` | Siap melayani: DB terjangkau dan setidaknya satu key aktif dengan status `healthy` atau `unknown`, selain itu 503 dengan `reason`. Ini tidak melihat cooldown atau jendela rate: gateway yang pemasoknya semuanya rate limited selama sementara tetap siap, sehingga orchestrator tidak merestart atau mengurasnya. Gunakan `/v1/providers` untuk status itu |
| `GET /v1/providers` | Kunci API seragam. Keadaan per-provider untuk meta-gateway: `{providers: [{platform, name, status, keys, resume_at?, cooling_routes?, last_error?, requests_remaining_pct?}], counts}`. `status` hanya `rate_limited` bila tidak ada model aktif provider yang punya key yang bisa dipakai sekarang (pengecekan yang sama yang dipakai routing dan `/v1/models` `execution_status`); satu model atau key yang pending tidak menandai provider. Jendela rate penuh (rpm/rpd/tpm/tpd, batas lintas provider, anggaran bulanan yang sudah habis) dihitung sama dengan cooldown, karena routing juga melewati key itu. `resume_at` (hanya dengan `rate_limited`) adalah momen paling awal sebuah rute pending membuka lagi; ia tidak ada bila tidak ada rute yang punya cooldown, yaitu bila hanya jendela rate yang menghalangi provider. `cooling_routes` (opsional) menghitung rute (model, key) yang sedang pending, sehingga provider `healthy` dengan beberapa rute pending tetap terlihat. |
| `GET /api/health` | Otentikasi dasbor. Status penuh: `{platforms: [{platform, hasProvider, totalKeys, healthyKeys, rateLimitedKeys, invalidKeys, errorKeys, unknownKeys, enabledKeys}], keys: [...], quotaStates, degradation, keyStore: {decryptable}}` |

- Mode degraded dilaporkan melalui `degradation.getDegradationStatus()`.
- Kesehatan provider dari status `api_keys` (healthy/unknown/rate_limited/invalid/error).

---

## 6. Header Tracing Routing (Setiap Respons)

| Header | Nilai |
|--------|-------|
| `X-Request-ID` | UUID (atau `x-request-id` klien) |
| `X-Routed-Via` | `platform/model` (safeHeaderValue) |
| `X-Fallback-Attempts` | Hop yang gagal sebelum keberhasilan/kesalahan |
| `X-Fallback-Trail` | `platform/model keyN=class; …` (maks 10, 1KB) |
| `X-Fallback-Detail` | **Opt-in**: `platform/model keyN=outcome t=start+dur msg=summary; …` (2KB) |
| `Retry-After` | Detik sampai kedaluwarsa cooldown terdekat (kehabisan 429) |
| `X-FreeLLM-Cache` | `HIT` / `MISS` / `OFF` (cache respons) |
| `X-FreeLLM-Compress` | Metadata pipeline kompresi |

---

## 7. Halaman Analitik Dasbor

| Halaman | Sumber Data |
|------|-------------|
| **Analytics** | `requests` + `request_hourly` + total seumur hidup; statistik cache respons dari `GET /api/cache/stats` |
| **Models** | Latensi, token, tingkat keberhasilan, penghematan biaya per model |
| **Keys** | Kesehatan, pemakaian, cooldown, riwayat validasi ulang per key |
| **Logs** | ring `server_logs` + tersimpan (filter oleh level, provider, pencarian) |

---

## 8. Fungsi Kunci (server-logs.ts)

| Fungsi | Tujuan |
|----------|---------|
| `recordLogEntry(options)` | Satu titik ingest (tab konsol, providerLog, boot preload) |
| `recordConsoleLine(level, args)` | Dipanggil pembungkus log-redaction |
| `providerLog(level, message, meta)` | Terstruktur + cermin stdout |
| `initServerLogs()` | Paksa seed/preload (rute memanggil pada poll pertama) |
| `queryLogs(query)` | Terfilter, terbit, berbasis cursor |
| `levelCounts()` | Lencana dasbor |
| `currentMaxId()` | Atap cursor |
| `clearLogs()` | Kosongkan kedua lapis (penghitung ID dipertahankan) |
| `resetServerLogsForTest()` | Simulasi cold-start uji |

---

## 9. Fungsi Kunci (request-log.ts)

| Fungsi | Tujuan |
|----------|---------|
| `logRequest(platform, modelId, keyId, status, inTokens, outTokens, latencyMs, error, ttfbMs, requestedModel, servedModel, caller, failureAttribution)` | Sisipkan baris permintaan + perbarui `request_hourly` dan total seumur hidup |
| `persistRequestAttempts(trace)` | Sisipkan banyak jejak percobaan, dikunci ke baris terminal |

---

## 10. Variabel Lingkungan

| Variabel | Default | Tujuan |
|----------|---------|---------|
| `RESPONSE_CACHE` | `0` | Aktifkan cache respons (opsional) |
| `REQUEST_MAX_TOKENS_BUDGET` | `0` (mati) | Plafon token per permintaan |
| `FALLBACK_TIME_BUDGET_MS` | `45000` | Anggaran retry (memengaruhi kesalahan) |
| `MAX_CONSECUTIVE_UPSTREAM_FAILS` | `0` (mati) | Ambang pemutus sirkuit |
| `FALLBACK_MAX_ATTEMPTS` | `20` | Plafon hop failover (1–100; menyetel `fallback_max_attempts` lebih berpriority) |
| `FALLBACK_DETAIL_HEADER` | `0` | Opt-in X-Fallback-Detail |
| `COOLDOWN_PROBE_DISABLED` | `0` | Tombol mati untuk job probe |

---

## 11. Privasi & Keamanan

- **Tanpa PII di log**: body permintaan tidak pernah dicatat. Hanya metadata (model, platform, token, latensi, error yang diredaksi).
- **Redaksi lebih dulu**: pembungkus konsol menredaksi sebelum `server-logs` pernah melihat barisnya.
- **Desain single-user**: tidak perlu isolasi log multi-tenant.
- **First-order lokal**: log tidak pernah meninggalkan mesin kecuali operator mengonfigurasi pengirim log eksternal.

---

## 12. Tabel

```sql
-- Server logs (warn/error only, persists across restarts)
CREATE TABLE server_logs (
  id INTEGER PRIMARY KEY,
  level TEXT CHECK(level IN ('warn','error')),
  source TEXT, provider TEXT, model TEXT, event TEXT, request_id TEXT,
  message TEXT, created_at_ms INTEGER
);

-- Per-request analytics
CREATE TABLE requests (
  id INTEGER PRIMARY KEY,
  platform TEXT, model_id TEXT, key_id INTEGER,
  request_type TEXT, status TEXT,
  input_tokens INTEGER, output_tokens INTEGER,
  latency_ms INTEGER, ttfb_ms INTEGER,
  error TEXT, created_at TEXT,
  requested_model TEXT, served_model TEXT,
  client_ip TEXT, client_user_agent TEXT, client_agent TEXT,
  caller TEXT, model_db_id INTEGER, media_model_db_id INTEGER,
  failure_attribution TEXT, attempts_request_id INTEGER
);

-- Per-attempt trail
CREATE TABLE request_attempts (
  id INTEGER PRIMARY KEY,
  request_id INTEGER REFERENCES requests(id) ON DELETE CASCADE, ordinal INTEGER,
  platform TEXT, model_id TEXT, key_ordinal INTEGER, key_label TEXT,
  outcome TEXT, start_offset_ms INTEGER, duration_ms INTEGER,
  error_summary TEXT
);

-- Hourly aggregates (updated by logRequest in the same transaction)
CREATE TABLE request_hourly (
  hour TEXT PRIMARY KEY,
  total_requests INTEGER, success_count INTEGER, error_count INTEGER,
  input_tokens INTEGER, output_tokens INTEGER
);
```
