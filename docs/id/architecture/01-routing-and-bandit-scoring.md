[English](../en/architecture/01-routing-and-bandit-scoring.md) · **Bahasa Indonesia**

# Routing & Skor Bandit — Deep Dive

> **Sumber:** `server/src/services/router.ts`, `server/src/services/scoring.ts`

## 1. Ringkasan

Router memilih satu tuple `(platform, model, key)` per permintaan. Ini **bukan** load balancer round-robin — ini bandit kontekstual yang terus belajar dari trafik live dan menyusun skor dari lima sumbu ternormalisasi:

```
base = w_rel·reliability + w_speed·speed + w_intel·intelligence   (convex, weights sum to 1)
effective = base × headroomFactor × rateLimitFactor               (guardrail multipliers ∈ [floor, 1])
```

**Bobot** berasal dari strategi yang dapat dipilih (`balanced` / `smartest` / `fastest` / `reliable` / `custom` / `priority` / `decision`). Default-nya `balanced` (0.5 / 0.25 / 0.25). Operator dapat beralih strategi dari dasbor atau lewat `PUT /api/fallback/routing`.

Pemilihan key di dalam model didorong oleh `KeySelectionStrategy` terpisah (`auto` / `least-remaining` / `round-robin`), independen dari bandit peringkat model sehingga dua concern itu tidak saling mengganggu (#919, #930).

---

## 2. Pembangunan Rantai

Rantai fallback aktif bersumber dari (dalam urutan prioritas):

1. **Profil aktif** (tabel `profile_models`) — rantai bernama seperti "coding", "long-context"
2. **Global fallback_config** — rantai tunggal legasi
3. **Profil berdasarkan nama** — `auto:my-profile`
4. **Aliasan pengurutan global** — `auto:smart`, `auto:fast`, `auto:cheap`, `auto:reliable`, `auto:balanced`, bila tidak ada profil dengan nama itu

Setiap baris rantai (`ChainRow`) membawa metadata statis model (`intelligence_rank`, `size_label`, `monthly_token_budget`, batas rate, kapabilitas) plus **cakupan endpoint** (`''` untuk model katalog, `base_url` ternormalkan relay untuk model relay) sehingga dua relay yang melayani `model_id` yang sama dibobot dan dibatasi rate secara terpisah.

### Tingkat Pencocokan

`match_tier` (default 0) adalah **kunci pengurutan luar** yang mendominasi skor. Ia hanya disetel bila grup terpadu memecahkan slug (mis. `glm-4.7`) menjadi model spesifik provider (`z-ai/glm-4.5`) — anggota yang dicocokkan mendapat `match_tier = 1` sehingga tidak pernah mengalahkan permintaan `model_id` langsung, seberapa bagus angka live-nya pun.

---

## 3. Keandalan — Thompson Sampling dengan Posterior Beta

### Sampel Berbobot Peluruhan

Keandalan bukan tingkat keberhasilan mentah. Jendela analitik adalah 7 hari dengan **umur setengah 2 hari** peluruhan eksponensial:

```
weight(age_days) = 0.5^(age_days / 2)
```

Setiap bucket permintaan (digunakan untuk `platform, model_id, key_id, age_days`) menyumbang pseudo-count berbobot peluruhan ke `successes` dan `failures`. Timeout dihitung sebagai **kegagalan untuk keandalan** tetapi **menyumbang ke kecepatan** (latensi wall-clock, nol token).

Kegagalan terikat key/akun (402 atau dompet kosong, akun diblokir, key tidak valid) dicatat dengan `failure_attribution = 'key_scoped'`. Mereka menghitung terhadap keandalan key itu sendiri (pemilihan key di dalam model) tetapi bukan keandalan model. Baris yang dicatat sebelum tag ini ada terus menghitung sampai keluar dari jendela 7 hari.

### Posterior & Pengambilan Sampel

```
α = successes + community_successes + 1   (Beta(1,1) uniform prior)
β = failures  + community_failures  + 1
```

- **Routing (live)**: `reliability = sampleBeta(α, β)` — Thompson sampling. Eksplorasi otomatis dan sebanding dengan ketidakpastian.
- **Dasbor (tampilan)**: `reliability = α / (α + β)` — nilai harapan, stabil untuk pengurutan.

### Prior Komunitas (opsional)

Bila `routing_community_prior_enabled = 1`, hitungan teragregasi yang sudah dide-poison dari instance self-hosted lain disatukan ke posterior sebagai saldo awal. Setiap prior dibatasi pada **50 sampel efektif** sehingga bukti lokal (berbobot peluruhan, ratusan sampel di instalasi sibuk) selalu dominan dalam beberapa ratus permintaan.

### Lantai Eksplorasi (10%)

Bila `routing_explore_enabled = 1` (nonaktif secara default), model yang belum diukur (berbobot peluruhan `successes + failures < 5`) mendapat **peluang terjamin 10%** untuk dicoba lebih dulu, mencegah kelaparan oleh pesaing yang didominasi prior. Thompson sampling bandit sudah mengekplorasi; ini lantai keras.

---

## 4. Sumbu Kecepatan — Throughput + TTFB Yang Digabung

```
throughputScore(tok/s) = 1 - exp(-tok/s / 60)          # saturating, 60 tok/s ≈ 0.63
ttfbScore(ms)          = linear ramp 300ms→1.0 … 5000ms→0.0
speedScore             = 0.6·throughput + 0.4·ttfb       # when both present
```

- Tanpa sampel berhasil → mengembalikan `SPEED_PRIOR = 0.6` (optimis, sehingga model yang belum diukur tetap dieksplorasi untuk kecepatan).
- Hanya throughput (tanpa TTFB) → throughput saja.
- Hanya TTFB (tanpa throughput) → TTFB saja.

**Timeout menumbang kecepatan** (#619): timeout menyumbang latensi wall-clock yang dibatasi (maks 120s) ke penyebut throughput dengan **nol token output**, dan latensi yang sama sebagai sampel TTFB (yang jatuh lewat `TTFB_WORST_MS`, tidak mendapat kredit latensi). Model yang bergantung terus-terusan tidak lagi bisa mempertahankan angka kecepatan yang brilian.

### Tulis Kembali Peringkat Kecepatan Teramati

Setiap 10 menit, model dengan ≥20 sampel berbobot peluruhan yang memuat kecepatan (successes + timeout) dan tanpa override `speed_rank` yang disetel pengguna punya kecepatan teramati yang diproyeksikan kembali ke skala 1..10 `speed_rank` katalog (1 = tercepat). Ini menjaga preset urut-berdasarkan-kecepatan dasbor tetap jujur untuk model relay.

---

## 5. Sumbu Intelegensi — Peringkat Pertama Lapis, Terkompresi √-

```
tierValue: Frontier=4, Large=3, Medium=2, Small=1, unknown=0
intelligenceComposite = tierValue * 1000 - sqrt(rank) * 31
```

- **Lapis mendominasi secara mutlak**: peringkat terburuk dalam sebuah lapis (√1000·31 ≈ 980) tetap mengalahkan peringkat terbaik lapis di bawahnya (1000).
- **Edit peringkat terlihat**: kompresi √ membuat perubahan dari peringkat 1→3→10 menggerakkan sumbu terasa, alih-alih peringkat linear lama yang tenggelam oleh pengali lapis.
- Normalisasi min-max di rantai aktif ke [0,1].

Model kustom di-seed di lapis median katalog ("unknown" = tidak ada pendapat, bukan "terburuk").

---

## 6. Pengaman — Perkalian, Tidak Mengubah Urutan Model Baik

### Faktor Headroom (perlindungan kuota)

```
remaining = 1 - usedTokens / budgetTokens
if remaining >= rampStart:  factor = 1.0
else:                       factor = floor + (1 - floor) * (remaining / rampStart)
```

- `budgetTokens` = `monthly_token_budget` × `usableKeyCount(platform)` — menampung tier gratis N key.
- Anggaran tidak diketahui (0 atau NULL) → faktor = 1 (tanpa pendapat).

### Ambang Headroom yang Dapat Disetel (pengaturan: `routing_headroom_ramp_start`, `routing_headroom_floor`)

Ramp kini dapat disetel operator lewat `GET/PUT /api/settings/headroom` (#989, #899). Ambang dibaca **sekali per rantai** alih-alih per model:

| Pengaturan | Default | Tujuan |
|---------|---------|---------|
| `rampStart` (`HEADROOM_RAMP_START`) | 0.2 (sisa 20%) | Fraksi ketika penurunan dimulai |
| `floor` (`HEADROOM_FLOOR`) | 0.1 (10% skor) | Lantai skor pada sisa anggaran 0 |

Input operator di luar rentang / non-berhingga jatuh ke default alih-alih diam-diam diklem ke nilai yang sah tapi tidak dimaksudkan. **Ramp dan ambang yang sama** juga menggerakkan guardrail headroom jendela rate (lihat #8) — sepasang ambang yang disetel operator mengendalikan keduanya.

### Faktor Faktor Rate-Limit (penalti live)

```
penalty ∈ [0, 10]   (from 429 escalation ladder, decays 1 per 2 min)
factor = 1 - (penalty / 10) * 0.6   # at max penalty, keeps 40% of score
```

- Menurunkan keras tetapi tidak pernah mengeluarkan — model pulih saat penalti meluruh.

### Faktor Headroom Jendela Rate (penurunan RPD/TPD/RPM/TPM, #899)

Guardrail anggaran bulanan hanya punya pendapat tentang model yang mendeklarasikan `monthly_token_budget`. Bentuk tier gratis yang jauh lebih umum adalah batas permintaan atau token per hari (RPD/TPD ditambah RPM/TPM per menit), yang sebelumnya **biner**: gerbang keras menolak pada 100% dan router dengan gembira menyandikan model di #1 sampai permintaan yang menghabiskannya, lalu makan 429 dan jatuh.

Perbaikannya: ramp yang sama dapat disetel, digerakkan oleh **pemanfaatan jendela live** alih-alih token bulanan:

```
usedFraction = consumed / limit   (0 = idle, 1 = exhausted)  — worst of the four windows
factor = headroomRamp(1 - usedFraction, opts)                — same tunable thresholds
```

- `usedFraction` di-memoi di dalam `ratelimit.ts` sebagai **snapshot 5 detik** (`WINDOW_USAGE_TTL_MS = 5000`) — satu scan berkelompok `rate_limit_usage` ditambah satu baca `api_keys`, dibagikan oleh setiap entri setiap rantai. Gerbang keras tidak terpengaruh — mereka masih membaca jumlah live.
- `null` berarti model tidak menyatakan batas jendela, atau tidak punya key yang bisa dijadikan rute untuk diukur — faktor = 1 (tanpa pendapat).
- **Headroom gabungan**: router mengambil `Math.min(monthlyHeadroom, windowHeadroom)` — yang **lebih buruk** dari keduanya, bukan hasil kalinya (yang akan mendorong model rendah di keduanya ke floor², di bawah lantai yang disetel operator).

Key yang dipilih adalah **key yang memenuhi syarat dengan headroom terbesar** (yang akan dipilih Router berikutnya), bukan key terburuk — platform dengan satu key habis dan satu key diam tetap memroute dengan baik (#921).

### Penyesuaian Jam Sibuk (opsional, #760, #909)

Selama jendela sibuk yang dinyatakan operator, relay gratis penuh, jadi throughput mentah model adalah sinyal lebih lemah daripada keandalannya: sebagian bobot kecepatan dipindah ke keandalan.

| Parameter | Default | Tujuan |
|-----------|---------|---------|
| `enabled` | `false` | Opsional oleh desain — routing yang berubah diam-diam dengan wall clock mustahil dipahami |
| `startHour` / `endHour` | 18 / 6 (melintasi midnight) | Jendela di zona IANA operator |
| `timezone` | `UTC` | Nama IANA; dibaca via `Intl` (never `Date#getHours`, karena host sering UTC sementara trafik yang dilayannya tidak) |

- **Jumlah pergeseran**: `PEAK_SPEED_TO_RELIABILITY = 0.6` (60% bobot kecepatan pindah ke keandalan).
- **Strategi bebas** (`PEAK_EXEMPT_STRATEGIES`): `fastest` dan `reliable` **dikecualikan** — keduanya ujung sumbu kecepatan↔keandalan, dan operator yang memilih salah satu sudah memutuskan ujung yang mereka inginkan. `priority` dan `custom` juga tidak pernah ditulis ulang (pilihan eksplisit operator).
- Penyesuaian hanya berlaku untuk preset campuran (`balanced`, `smartest`), di mana menukar sebagian kecepatan untuk keandalan tetap di dalam rentang yang sudah dijelaskan preset.
- `peakAdjustedWeights()` mengembalikan `{ weights, adjusted }` — dasbor melabeli ringkasan bobot dari flag `adjusted`.
- `startHour === endHour` adalah jendela **kosong** (bukan 24 jam) — operator yang menyeret kedua ujung ke nilai yang sama berarti "tidak ada".

---

## 7. Override Bobot per Model (env: `MODEL_ROUTING_OVERRIDES`)

```
MODEL_ROUTING_OVERRIDES='{"gpt-4o": 0.5, "llama-3.3-70b": 1.5}'
```

Setiap nilai adalah pengali biasa dari 0 sampai 2; nilai lain diabaikan. Menskala **skor efektif akhir** (setelah pengaman) sehingga model lambat/lebur diturunkan tanpa dimatikan. Rantai `priority` manual tetap dapat memilihnya.

---

## 8. Pemilihan Key di Dalam Model (Bandit per Key)

Bila model punya beberapa key, key diurutkan oleh skor Thompson **per key**:

```
keyReliability = sampleBeta(α_key + community_α, β_key + community_β)
keySpeed       = speedScore(keyStats.tokPerSec, keyStats.avgTtfbMs)
keyScore       = 0.75·keyReliability + 0.25·keySpeed
```

Mengembalikan `null` (fall back ke round-robin) bila model punya kurang dari 2 key atau tidak ada key yang mencatat data. Menangkap key kedaluwarsa/kosong/terblokir wilayah yang tidak terlihat di bucket model yang digabung.

---

## 9. Loop Fallback & Diagnostik Kehabisan

Loop bersama (`lib/fallback-loop.ts`) menggerakkan setiap permukaan (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`, `/completions` legasi):

- **Maks percobaan** per permintaan: default 20 (`FALLBACK_MAX_RETRIES`), dapat disetel operator melalui pengaturan `fallback_max_attempts` / variabel env `FALLBACK_MAX_ATTEMPTS`, divalidasi ke [1, 100] (#2494).
- **Anggaran retry wall-clock** (default 45 detik, pengaturan `fallback_time_budget_ms`). Berhenti memulai percobaan baru setelah anggaran; percobaan pertama tetap diizinkan.
- **Hedging** (1d2226a): bila anggaran habis tengah percobaan, `abortInFlight()` membatalkan fetch upstream alih-alih menunggu hang.
- **Pemutus sirkuit**: `max_consecutive_upstream_fails` (default 0 = mati) menghentikan loop dengan 503 bila pool tampak tidak sehat.
- **Jejak per percobaan**: header `X-Fallback-Trail` + `X-Fallback-Detail` (opsional) dengan waktu dan ringkasan error yang diredaksi.
- **Kehabisan sinkron** (nol pemanggilan upstream): `RouteError.diagnostics` membawa satu baris per model yang dipertimbangkan dengan alasan ia tidak dapat melayani (tidak ada key, cooldown, batas pemasok, rpm/rpd, tpm/tpd, konteks terlalu kecil, …). `summarizeExhaustion()` merangkumnya menjadi pesan terbucket yang aman untuk klien (mis. "All models exhausted: 5 routes checked (3 rate-limited or on cooldown, 2 no usable key configured). Add more API keys or wait for rate limits to reset. Soonest reset ~2m.").

### Klasifikasi & Buku Besar Kegagalan

| Error | Lewati | Cooldown | Penalti Model | Pembelajaran Batas |
|-------|------|----------|---------------|----------------|
| 401 key tidak valid (juga 403 yang menyatakan API key tidak valid) | key saja | 5 menit (siklus health) | tidak | tidak |
| 402 pembayaran diperlukan (juga dompet kosong yang dikirim sebagai 429/403) | key saja | 24 jam | tidak (#2271) | tidak |
| 403 akun diblokir | key di setiap model platform; platform untuk permintaan ini | 24 jam | tidak (#2271) | tidak |
| 403 model dilarang | model | 24 jam (lihat aturan deret key di bawah) | ringan (1)\* | tidak |
| 429 harian habis | model+key | Retry-After, lain midnight UTC berikutnya (Gemini: midnight Pacific berikutnya, tidak pernah lebih singkat) | berat (3)\* | ya |
| 429 sementara (rpm/tpm) | key saja | 90 detik / tangga eskalasi | berat (3)\* | ya |
| 5xx / timeout / transport | **platform** (#788) | 90 detik / tangga | ringan (1)\* | tidak |
| penyelesaian kosong (hanya reasoning) | model (#2519) | **bebas** bila `finish_reason=length` (sampel 3 berturut-turut) | tidak | tidak |
| konteks terlalu besar (juga batas input model gratis, #2520) | model | — | tidak | ya (jendela konteks) |
| response_format diabaikan | model | — | tidak | tidak |

\* Hanya bila tidak ada key lain yang dapat dipakai model. Dengan atribusi momen pemasok aktif (`routing_provider_moment_attribution`), kegagalan 429 / 5xx / timeout / transport tidak mendapat penalti model.

- **Pemberhentian model-level** (#806): 3 kegagalan boleh diulang di beberapa key dalam 15 menit → bench model di **semua key**-nya selama 10 menit (heuristik, layak probe). Kegagalan terikat key/akun (401, 402, akun diblokir) dan cek-in APINex tidak menghitung (#2271).
- **Pemberhentian deret key-level** (#2490, #2429): 5 kegagalan pada minimal 3 model satu key, tersebar minimal 10 menit dan dalam 1 jam → bench key di **setiap model platform** selama 24 jam. 402 dan 403 polos (pemasok tidak memberi alasan) dihitung dalam deret terpisah. Setiap keberhasilan pada key mereset keduanya.
- **Penolakan ukuran** (#2520): percobaan yang ditolak karena permintaan terlalu besar dicatat sebagai `failure_attribution = 'request_size'` dan tidak menghitung terhadap keandalan model maupun key.
- **Batas deret penyelesaian kosong** (#751): 3 penyelesaian terpotong reasoning berturut-turut pada model+key yang sama membuka pengecualian.

---

## 10. Sesi Menempel

- Key = header `x-session-id` bila klien mengirimkannya, else SHA-1(first user message [:: strategyKey]). TTL 30 menit.
- Mencegah penggantian model tengah percakapan → lonjakan halusinasi.
- Memori jejak reasoning yang menempel sesi (#797): memulihkan `reasoning_content` yang dibuang klien saat replay, terbatas pada model yang memproduksinya.

---

## 11. Grup Model Terpadu (Unify)

Bila diaktifkan, model logis (mis. `glm-4.7`) menelurkan beberapa provider menjadi satu entri `/v1/models`. Routing **gagal penuh secara ketat di dalam grup** — pernah ke model lain. `match_tier = 1` pada anggota yang dipecahkan slug mencegah penggantian senyap.

---

## 12. Preset Strategi

| Strategi | Keandalan | Kecepatan | Intelegensi |
|----------|-------------|-------|--------------|
| balanced | 0.50 | 0.25 | 0.25 |
| smartest | 0.35 | 0.10 | 0.55 |
| fastest  | 0.35 | 0.55 | 0.10 |
| reliable | 0.70 | 0.15 | 0.15 |
| custom   | disetel pengguna (dinormalisasi) | | |
| priority | urutan manual + penalti 429 (peringkat padat + penalti) | | |
| decision | salah dari empat preset di atas, dipilih per permintaan oleh model keputusan | | |

### Routing Keputusan (opsional, #1354)

Bila `decision` terpilih, model keputusan (Models → Decision: Clef di Cloudflare, Mercury Decide di OpenRouter) membaca setiap permintaan dan menjawab satu pertanyaan `choice`: mana di antara `smartest` / `fastest` / `balanced` / `reliable` yang melayani itu paling baik. Bobot preset itu menilai rantai untuk permintaan itu saja. Tidak ada yang berubah lain: gerbang kapabilitas, pengaman, dan jalan failover tetap mencoba adalah sama seperti di bawah preset apa pun.

- **Apa yang dibacanya:** pembuka sistem prompt (400 karakter) dan pesan pengguna terbaru (1.600 karakter). Pernah seluruh percakapan.
- **Kapan menanyakan:** sekali per pesan pengguna. Jawaban di-cache pada teks yang ia nilai (30 menit), sehingga loop tool-call agen dalam satu pesan hanya menelan satu keputusan. Permintaan yang menambal model, atau yang sesi menempel sudah pemetakan ke satu, tidak pernah ditanyakan.
- **Bila ragu, Balanced:** probabilitas tertinggi di bawah keyakinan minimum (`routing_decision_min_probability`, default 0.5), keputusan memakan lebih dari 1.5 s, tidak ada model keputusan dengan key yang dapat dipakai, atau panggilan gagal.
- **Model mana yang memutuskan:** `routing_decision_model`, `auto` secara default (model keputusan aktif pertama dengan key). `auto` melewati jalur bebas JEV BeatAPI, yang 1 permintaan/menit tidak mampu mengikuti trafik chat; menambal satu secara eksplisit tetap berfungsi.
- **Kejelasan:** setiap respons yang dirute membawa `X-FreeLLM-Routing-Strategy: <preset>` (atau `balanced; fallback=<reason>`), keputusan dicatat di Models → Decision dengan klien `freellmapi-router`, dan `GET /api/fallback/routing` mengembalikan `decision: { model, minProbability, ready, counts, fallbacks, recent }`.

### Strategi Pemilihan Key (#919, #930, #2022)

Sengaja independen dari strategi routing — peringkat model dan pemilihan key adalah pilihan independen, dan menyatukannya ke enum strategi akan membuat kebijakan key ikut beralih (atau menonaktifkan) bandit model.

| Strategi | Perilaku |
|----------|----------|
| `auto` (default) | Skor bandit per key bila model punya ≥2 key dan minimal satu ada datanya, kalau tidak round-robin |
| `least-remaining` | Selain itu memperingkat berdasarkan kuota sisa teramati — key paling lapang pertama, sehingga key terdekat batasnya ditahan alih-alih menjadi berikutnya 429 |
| `round-robin` | Rotasi ketat atas key model dari cursor live, satu permintaan tiap key, mengabaikan skor per key; cooldown, batas rate, plafon, dan bench masih melewati key (#2022) |

- `least-remaining` dilapisi **di atas** urutan yang ada (peringkat bandit bila ada data, kalau tidak rotasi round-robin) — seri jatuh ke urutan itu alih-alih rowid.
- Kolam terikat akun (`<platform>::account`) **dilewati** untuk pemberat kuota sisa, karena setiap key melaporkan angka bersama dan mengurutkan ulang hanya akan mengacaukan rotasi (#919).
- Membaca headroom kuota melalui kueri `getKeyQuotaHeadroom()` yang difilter platform dan di-cache.
- Key yang belum pernah dilihat pemantau kuota mendapat `UNKNOWN_QUOTA_HEADROOM = 0.5` netral — tidak ada pendapat, bukan alasan untuk lebih disukai atau dihindari.
- Cursor `round-robin` adalah cursor memori yang sama yang dipakai rotasi legasi: satu per model (platform, id model, cakupan endpoint), per proses, dan mulai lagi di key pertama setelah restart.

---

## 13. Fungsi Kunci (router.ts)

| Fungsi | Tujuan |
|----------|---------|
| `routeRequest(...)` | Entri utama: memilih rute, menerapkan semua filter (vision, tools, sticky, group, response_format) |
| `orderChain(chain, strategy, sampled)` | Mengurutkan rantai menurut strategi; `sampled=true` untuk routing live, `false` untuk dasbor stabil |
| `scoreChainEntry(...)` | Menghitung lima sumbu + pengaman → skor akhir |
| `orderKeysByScore(entry, keys)` | Pengurutan Thompson per key |
| `orderKeysByRemainingQuota(entry, ordered)` | Mengurutkan ulang berdasarkan kuota sisa teramati (paling lapang pertama) |
| `quotaWeightingApplies(entry)` | Apakah pemberatan kuota sisa bermakna untuk entri rantai ini |
| `resolveRoutingChain(modelString)` | Memecahkan `auto`, `auto:smart`, `auto:profile-name` |
| `getKeySelectionStrategy()` / `setKeySelectionStrategy(s)` | Baca/tulis pengaturan `key_selection_strategy` |
| `getHeadroomThresholds()` / `setHeadroomThresholds(rampStart, floor)` | Baca/tulis ambang headroom yang dapat disetel |
| `getPeakHoursConfig()` / `setPeakHoursConfig(patch)` | Baca/tulis pengaturan jam sibuk |
| `getActiveRoutingWeights()` | Vektor bobot aktif + apakah penyesuaian sibuk memindahkannya |
| `recordRateLimitHit/recordModelFailure/recordSuccess` | Mutasi penalti |
| `summarizeExhaustion(diag, soonestResetMs)` | Pesan kehabisan yang aman untuk klien |

---

## 14. Fungsi Kunci (scoring.ts)

| Fungsi | Tujuan |
|----------|---------|
| `reliabilityPosterior(s, f, community?)` | Mengembalikan `{alpha, beta}` |
| `expectedReliability(s, f, community?)` | α/(α+β) deterministik |
| `sampleBeta(α, β)` | Marsaglia & Tsang lewat dua tarikan Gamma |
| `speedScore(tok/s, ttfbMs)` | Kecepatan [0,1] yang digabung |
| `intelligenceComposite(sizeLabel, rank)` | Komposit bersifat pertama lapis |
| `intelligenceScore(composite, min, max)` | Normalisasi min-max |
| `headroomFactor(used, budget, opts?)` | Pengali pengaman kuota (ambang dapat disetel) |
| `rateWindowHeadroomFactor(usedFraction, opts?)` | Pengaman pemanfaatan jendela live |
| `rateLimitFactor(penalty)` | Pengali pengaman penalti |
| `combineScore(inputs, weights)` | Basis konveks × pengaman |
| `peakAdjustedWeights(base, strategy, config, now)` | Pemberat ulang jam sibuk + apakah itu terpicu |
| `isPeakHours(config, now)` | Apakah `now` berada di dalam jendela yang disetel |

---

## 15. Kunci Cache v4 (#901)

Kunci cache respons yang cocok persis kini pada **versi 4**. Parameter sampling ber-default (`top_p: 1`, `n: 1`, `presence_penalty: 0`, `frequency_penalty: 0`) dinormalkan turun ke `undefined` sehingga klien yang selalu men-serialisasi seluruh himpunan parameter berbagi entri cache dengan yang menghilangkan default-nya. `reasoning_effort` dan `compression` juga ditambahkan ke kunci. Naikkan versi bila mengubah bentuk kunci — `v: 4` tertanam dalam JSON kanonik.
