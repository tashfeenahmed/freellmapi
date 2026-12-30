[English](../en/architecture/02-quota-and-cooldown-engine.md) · **Bahasa Indonesia**

# Mesin Kuota & Cooldown — Deep Dive

> **Sumber:** `server/src/services/ratelimit.ts`, `server/src/services/cooldown-probe.ts`, `server/src/services/provider-quota.ts`

## 1. Ringkasan

Mesin kuota adalah **penjaga gerbang** antara router dan pemasok upstream. Ia melacak empat jendela bergerak per `(platform, model, key)` plus kolam lintas provider, menyimpan ke SQLite, dan mempelajari batas nyata dari body error pemasok. Cooldown menge-bench key/model yang gagal dengan tangga eskalasi, dan job probe latar memulihkan cooldown heuristik lebih awal.

---

## 2. Akuntansi Kuota Empat Dimensi

### Jendela per-(Platform, Model, Key)

| Jendela | Lebar | Kolom yang Disimpan | Fallback di Memori |
|--------|-------|------------------|-------------------|
| RPM    | 60 s  | `rpm_limit`      | `timestamps[]`    |
| RPD    | sliding 24 h (Google: sejak midnight Pacific) | `rpd_limit` | `timestamps[]` |
| TPM    | 60 s  | `tpm_limit`      | `{ts, tokens}[]`  |
| TPD    | sliding 24 h (Google: sejak midnight Pacific) | `tpd_limit` | `{ts, tokens}[]` |

- **Menit bergerak** untuk RPM/TPM; **24 jam bergerak** untuk RPD/TPD (`dailyWindowMs`). Google pengecualiannya: jendela RPD/TPD dimulai di midnight Pacific, saat kuota Gemini direset. Batas harian lintas provider di bawah memakai jendela berbeda: sejak midnight UTC terakhir.
- Tabel `rate_limit_usage`: satu baris per peristiwa token/permintaan dengan `kind = 'request' | 'tokens'`, `created_at_ms`.
- Retensi: 1 hari (dipangkas saat insert, dibatasi 1/menit).
- **Mode degraded**: bila tulis DB gagal, hitungan hanya ke jendela memori (dipangkas saat push supaya gangguan panjang tidak tumbuh tanpa batas).

### Pemakaian Provisional (Sewa Sedang Berjalan)

> **Penutupan check-then-act.** Antara pemilihan key dan tulis `recordRequest/recordTokens` setelah sukses, N permintaan konkuren akan membaca pra-cek yang sama bersama-sama melewati batas. **Sewa membuat permintaan yang sedang berjalan terlihat bagi pemanggil berikutnya.**

```typescript
acquireLease(platform, modelId, keyId, estimatedTokens) → leaseId
releaseLease(leaseId)  // in finally block, idempotent
```

- Sewa menghitung terhadap **kedua** jendela menit dan hari (permintaan yang berjalan termasuk di menit ini dan hari ini).
- Umur sewa maksimum (jaring pengaman untuk sewa bocor): maks(30 menit, 2 × timeout chat platform + 2 menit). Platform dengan `PROVIDER_TIMEOUT_<PLATFORM>=0` tidak pernah diumur.
- Batas konkurensi per key (opsional lewat dasbor atau `MAX_CONCURRENT_REQUESTS_PER_KEY[_PLATFORM]`). Dicek terakhir; bila semua kandidat sisa hanya sibuk, permintaan antre untuk slot (sampai 30 detik, atau batas waktu sendiri permintaan).

### Kolam Lintas-Provider

Beberapa pemasok menegakkan **satu kuota untuk seluruh akun**, bukan per model:

| Kolam | Pemasok | Konfigurasi |
|------|-----------|--------|
| Permintaan harian (sejak midnight UTC) | OpenRouter (1000/hari gratis, 50/hari <10 kredit), ModelScope (100, sekitar 125/hari teramati), Requesty (200→180 margin) | `PROVIDER_DAILY_REQUEST_CAP_<PLATFORM>` |
| Token harian (sejak midnight UTC) | NavyAI (150K/hari bersama, pengali model) | `PROVIDER_DAILY_TOKEN_CAP_<PLATFORM>` |
| Neuron harian | Cloudflare Workers AI (10K/hari per akun; dibatasi 9K, diukur lokal per akun dan model dari harga terbitkan Cloudflare, pemanggilan yang dibatalkan mempertahankan estimasinya) | `CLOUDFLARE_DAILY_NEURON_CAP` |
| Permintaan per menit | NVIDIA NIM (40 RPM lintas akun), APINex Free (5 RPM per key) | `PROVIDER_MINUTE_REQUEST_CAP_<PLATFORM>` |

- Dihitung dengan menjumlahkan jendela per-model untuk `platform + keyId` yang sama.
- Pengali token NavyAI diparse dari label `monthly_token_budget` (mis. `2x`) atau diturunkan dari `tpd_limit`.

### Kunci Kuota Provider (penggabungan lintas model)

`inferQuotaPoolKey(platform, modelId)` → string seperti `openrouter::free`, `google::project`, `nvidia::credit-pool`. Dipakai analitik dan routing untuk mengatribusikan pemakaian ke kolam bersama yang benar.

- `inferPoolForPlatform()` per platform memetakan setiap platform ke bentuk kunci kolamnya. Penggumpal dengan kolam gratis bersama tunggal (`routeway`, `bazaarlink`, `unorouter`, `orcarouter`, `xkiro`, `anyapi`, `navy`, `nara`, `sealion`, `aion`, `requesty`) dapat satu kolam; `openrouter` membedakan `:free` dari `:account`; yang lain beralih ke `::account` atau `::<modelId>`.
- `isSharedPool(platform)` (internal) bernilai true untuk platform yang menegakkan satu kuota untuk seluruh akun. Pemilihan `least-remaining` secara terpisah melewati model yang kunci kolamnya berakhiri `::account`, karena setiap key melaporkan angka yang sama.
- `provider-quota.ts` juga mengekspos `getKeyQuotaHeadroom(platform)` → baca `provider_quota_state` yang difilter platform dan di-cache (TTL 5s, lantai keyakinan ≥ 0.7, jendela kedaluwarsa diperlakukan penuh) yang strategi `least-remaining` router baca untuk memeringkat key berdasarkan anggaran sisa.

---

## 3. Tangkapan Pemanfaatan Jendela (untuk guardrail routing, #899)

Gerbang keras (`canMakeRequest` / `canUseTokens`) menjawab pertanyaan ya/tidak di jalur panas. Router juga butuh sinyal **bertingkat** — "berapa kuota jendela model ini sudah habis" — sehingga dapat mengarahkan trafik menjauhi model di 95% batas harian sebelum batas itu benar-benar menolak apa pun. Ini input ke `rateWindowHeadroomFactor` di `scoring.ts`.

### Tangkapan 5 Detik (`modelWindowUsedFraction`)

Biaya adalah seluruh kendala desain: ini berjalan per entri rantai per permintaan, dan bentuk naif adalah empat hitungan per model × key. Jadi ini:

- **Satu scan berkelompok** `rate_limit_usage` (menggantikan empat hitungan per model × key) ditambah satu baca `api_keys`, **di-memoi 5 detik** (`WINDOW_USAGE_TTL_MS = 5000`) dan dibagikan oleh setiap entri setiap rantai.
- Kerja per entri kemudian aritmetika murni di memori atas kolom batas model sendiri (yang router sudah punya).
- Gerbang keras di atas **tidak terpengaruh** — mereka masih membaca jumlah live, jadi tidak ada di sini yang bisa membuat permintaan lewat batas nyata.

### Pemilihan Key

Key yang dipilih adalah **key yang memenuhi syarat dengan headroom terbesar** (yang akan dipilih Router berikutnya), bukan key terburuk di akun — platform dengan satu key habis dan satu key diam tetap memroute dengan baik (#921). Sewa yang sedang berjalan sengaja **tidak** dihitung: mereka menutup persaingan check-then-act pada gerbang keras; ini sinyal arah yang dirata-ratakan atas seluruh jendela, dan memadatkan besaran per-permintaan ke snapshot yang di-cache akan membeli kebisingan, bukan akurasi.

### Perhitungan Tekanan

Key yang diukur di beberapa jendela mengambil yang **terburuk** di antaranya (batas yang mengikat adalah yang memberi 429). Mengembalikan `null` (tanpa pendapat) bila model tidak menyatakan batas jendela, tidak punya key yang bisa dijadikan rute untuk diukur, atau database tidak terjangkau.

---

## 4. Tangga Cooldown & Provenance

### Sumber (CooldownSource)

| Sumber | Arti | Layak Probe? |
|--------|---------|-----------------|
| `heuristic` | Tebakan kita sendiri (90 detik sementara, tangga eskalasi, bench kegagalan auth, penyelesaian kosong) | **Ya** |
| `authoritative` | Ditopang oleh Retry-After eksplisit pemasok atau reset kuota harian (fakta) | Tidak |
| `credit` | 402 kredit habis — validasi key tidak membuktikan apa pun tentang isi top-up | Tidak |
| `tier` | 403 model tidak di lapis — key valid tetapi model tetap terkunci | Tidak |
| `checkin` | Cek harian situs APINex Free (402). Operator dapat melanjutkan key itu | Tidak |

### Tangga Eskalasi (per model+key, 24 jam bergerak)

| Hit # | Durasi | Catatan |
|-------|----------|-------|
| 1 | 2 menit | |
| 2 | 10 menit | |
| 3 | 1 jam | |
| 4+ | 24 jam | |

- **429 RPM/TPM sementara** dengan penghitung harian sehat → cooldown pendek 90 detik, **tidak** menghitung ke tangga.
- **Kehabisan harian** (penghitung RPD/TPD ≥ batas) → mengambil langkah tangga (sampai 24 jam).
- **Batas tidak diketahui** (RPD/TPD NULL): heuristik — 2+ 429 dalam 1 jam → "praktis habis harian" → eskalasi **tetap dibatasi 10 menit** (`UNKNOWN_LIMIT_MAX_COOLDOWN_MS`). Mencegah Ollama/Cloudflare/dsb. menggulir 90 detik untuk selalu saat setiap permintaan 429.
- **Endpoint lokal** (loopback/RFC1918 `base_url`): dibatasi **5 detik**, tidak pernah eskalasi (#592).

### Penanganan Retry-After

```
if (retryAfterMs > ourBench) → bench = min(retryAfterMs, 24h), source = 'authoritative'
else → our bench stands, source = 'heuristic'
```

Reset yang dinyatakan pemasok menang; semuanya setelah itu adalah tebakan kita.

### Cooldown Khusus

| Pemicu | Durasi | Sumber |
|---------|----------|--------|
| 402 Pembayaran Diperlukan | 24 jam | `credit` |
| 403 Model Dilarang | 24 jam | `tier` |
| Deret 403 polos pada satu key (5 kegagalan, 3+ model, 10+ menit, dalam 1 jam) | 24 jam, setiap model platform | `tier` |
| Kuota harian habis (eksplisit) | Retry-After, lain midnight UTC berikutnya (Gemini: midnight Pacific berikutnya, atau Retry-After lebih panjang) | `authoritative` |
| Cek-in APINex diperlukan (402) | 15 menit | `checkin` |
| Kegagalan auth (401) | 5 menit (siklus health) | `heuristic` |
| Deret penyelesaian kosong (≥3) | tangga normal | `heuristic` |

---

## 5. Mempelajari Batas Nyata dari Body Error (#798)

Bila pemasok menolak dengan batas nyata di body, kita **menyimpannya** agar pra-cek menghentikan kita sebelum 413/429 berikutnya.

```typescript
// Groq 413: "...on tokens per minute (TPM): Limit 30000, Requested 33476"
parseProviderLimit(message) → { kind: 'tpm', limit: 30000 }
learnLimitFromError(modelDbId, err) → writes to models.tpm_limit if NULL or lower
```

- **Hanya mempersempit**: mengisi NULL atau **menurunkan** batas yang ada. Tidak pernah menaikkan — menghantam plafon berarti pra-cek kita sudah membiarkan terlalu banyak lewat.
- Prioritas sumbu: TPD → OTPM → ITPM → TPM → RPD → RPM (hari sebelum menit, token sebelum permintaan). ITPM ditulis ke `tpm_limit`; OTPM tidak punya kolom dan tidak disimpan.
- Butuh KEDUANYA "Limit N" dan kecocokan sumbu yang yakin — tanpa menebak.

---

## 6. Pemulihan Dini Cooldown-Probe (`cooldown-probe.ts`)

### Tujuan

Cooldown heuristik pesimis. Bila pemasok pulih lebih cepat (jendela menit berputar, insiden berakhir), kapasitas menganggur sampai timer habis. Job probe **memvalidasi key** dan membersihkan cooldown heuristik lebih awal.

### Algoritma

- **Interval pemindaian**: 60 detik (SELECT terindeks murah pada `rate_limit_cooldowns` dengan `source = 'heuristic'`).
- **Kematangan**: cooldown harus telah melayani ≥50% bench-nya **dan** tersisa ≥60 detik.
- **Backoff per key**: 2m → 4m → 8m → batas 15m (probe gagal = mundur, bench tetap).
- **Penundaan pertama saat pertama terlihat**: setelah restart, semua cooldown tersimpan terlihat sekaligus. Probe pertama dijadwalkan pada `now + jitter(0..45s)` untuk menghindari penghimpunan guntur.
- **Anggaran**: `COOLDOWN_PROBE_MAX_PER_PASS` (default 3, dapat disetel lewat env).
- **Pada probe valid**: bersihkan **semua** cooldown heuristik untuk key itu (melintasi model), catat event `cooldown_recovered`.
- **Tidak pernah memprobe**: cooldown authoritative/credit/tier (difilter saat kueri).

### Tombol Mati

`COOLDOWN_PROBE_DISABLED=1`

---

## 7. Fungsi Kunci (ratelimit.ts)

| Fungsi | Tujuan |
|----------|---------|
| `canMakeRequest(platform, modelId, keyId, limits)` | Pra-cek RPM+RPD + sewa yang sedang berjalan |
| `canUseTokens(platform, modelId, keyId, estTokens, limits)` | Pra-cek TPM+TPD + sewa yang sedang berjalan |
| `canUseProvider(platform, keyId)` | Batas permintaan harian lintas provider |
| `canUseProviderMinute(platform, keyId)` | Batas permintaan per menit lintas provider |
| `canUseProviderTokens(platform, keyId, modelId, estTokens)` | Batas token harian lintas provider |
| `recordRequest/recordTokens` | Akuntansi pasca-keberhasilan (DB; jendela memori saja bila tulis DB gagal) |
| `acquireLease/releaseLease` | Konkurensi yang sedang berjalan + pemakaian provisional |
| `getCooldownDecisionForLimit(...)` | Tangga penuh + Retry-After + provenance |
| `setCooldown(platform, modelId, keyId, durationMs, source)` | Simpan + memori |
| `isOnCooldown(platform, modelId, keyId)` | Cek DB → fallback memori → kedaluwarsa |
| `getProbeableCooldowns()` | Hanya heuristik, untuk job probe |
| `clearCooldownEarly(platform, modelId, keyId)` | Pemulihan probe (mempertahankan riwayat eskalasi) |
| `parseProviderLimit(message)` | Ekstrak `{kind, limit}` dari body error |
| `learnLimitFromError(modelDbId, err)` | Simpan bila mempersempit |
| `getSoonestCooldownExpiry()` | Untuk header `Retry-After` + pesan kehabisan |
| `modelWindowUsedFraction(model, limits, now)` | 0..1 pemanfaatan jendela pengikat (snapshot 5 detik) |
| `invalidateWindowUsage()` | Buang snapshot jendela yang di-memoi (uji) |

---

## 8. Fungsi Kunci (cooldown-probe.ts)

| Fungsi | Tujuan |
|----------|---------|
| `runCooldownProbePass(opts?)` | Satu pemindaian → probe key yang matang → bersihkan bila valid |
| `isRipe(cooldown, now)` | ≥50% dilayani + sisa ≥60 detik |
| `startCooldownProbe(scheduler)` | Mendaftarkan job interval 60 detik |
| `resetCooldownProbeState()` | Jangkar uji |

---

## 9. Skema Penyimpanan (tabel relevan)

```sql
-- Per-(platform,model,key) usage events
CREATE TABLE rate_limit_usage (
  platform TEXT, model_id TEXT, key_id INTEGER,
  kind TEXT CHECK(kind IN ('request','tokens')),
  tokens INTEGER, created_at_ms INTEGER
);
CREATE INDEX idx_rate_limit_usage_lookup
  ON rate_limit_usage(platform, model_id, key_id, kind, created_at_ms);

-- Cooldowns with provenance
CREATE TABLE rate_limit_cooldowns (
  platform TEXT, model_id TEXT, key_id INTEGER,
  expires_at_ms INTEGER, source TEXT NOT NULL DEFAULT 'heuristic',  -- heuristic | authoritative | credit | tier | checkin
  set_at_ms INTEGER,
  PRIMARY KEY (platform, model_id, key_id)
);

-- Server logs (warn/error only)
CREATE TABLE server_logs (
  id INTEGER PRIMARY KEY, level TEXT, source TEXT, provider TEXT,
  model TEXT, event TEXT, request_id TEXT, message TEXT, created_at_ms INTEGER
);
```

---

## 10. Variabel Lingkungan

| Variabel | Default | Tujuan |
|----------|---------|---------|
| `MAX_CONCURRENT_REQUESTS_PER_KEY` | null (tanpa batas) | Plafon konkurensi per key global |
| `MAX_CONCURRENT_REQUESTS_PER_KEY_<PLATFORM>` | null | Pengesetan spesifik platform |
| `PROVIDER_DAILY_REQUEST_CAP_<PLATFORM>` | lihat tabel | Batas permintaan harian lintas provider (0 = nonaktifkan) |
| `PROVIDER_DAILY_TOKEN_CAP_<PLATFORM>` | lihat tabel | Batas token harian lintas provider |
| `CLOUDFLARE_DAILY_NEURON_CAP` | 9000 | Neuron Workers AI per akun per hari UTC (0 = nonaktifkan) |
| `PROVIDER_MINUTE_REQUEST_CAP_<PLATFORM>` | lihat tabel | Batas permintaan per menit lintas provider |
| `COOLDOWN_PROBE_DISABLED` | 0 | Tombol mati untuk job probe |
| `COOLDOWN_PROBE_MAX_PER_PASS` | 3 | Probe per pemindaian 60 detik |
| `DEGRADED_HEALTHY_RATIO` | 0.5 | Ambang mode degraded (lihat 04-degraded-mode) |
| `DEGRADED_MIN_PROVIDERS` | 3 | Minimal pemasok untuk evaluasi degraded |
| `DEGRADED_ENTRY_GRACE_MS` | 60000 | Waktu di bawah ambang sebelum masuk |
| `DEGRADED_EXIT_GRACE_MS` | 120000 | Waktu di atas ambang sebelum keluar |

---

## 11. Diagram Alur: Permintaan → Pemeriksaan Kuota → Penyetusan → Akun

```
routeRequest()
  ├─ isOnCooldown()          → heuristic/authoritative bench
  ├─ canUseProvider()        → provider daily request cap
  ├─ canUseProviderMinute()  → provider minute request cap
  ├─ canUseKeyConcurrency()  → per-key concurrency cap
  ├─ canMakeRequest()        → RPM + RPD + in-flight leases
  ├─ canUseTokens()          → TPM + TPD + in-flight leases
  ├─ canUseProviderTokens()  → provider daily token cap
  └─ checkMonthlyBudget()    → monthly key caps
        ↓
acquireLease()  (provisional usage now visible to next caller)
        ↓
dispatch to provider
        ↓
success:
  recordRequest()  → DB
  recordTokens()   → DB
  clear cooldown hits / null-limit hits
always (loop's finally):
  route.release()  → releaseLease()
failure (retryable):
  recordRetryableFailure() → cooldownDecisionForError() → setCooldown()
  recordRateLimitHit() / recordModelFailure() (model penalty)
  learnLimitFromError()    (if provider reported ceiling)
  skipKeys.add(platform:modelId:keyId)
  skipModels.add(modelDbId) on 403/404/context-too-large
  skipPlatforms.add(platform) on 5xx/timeout (#788)
```
