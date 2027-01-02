[English](../en/architecture/00-high-level-index.md) · **Bahasa Indonesia**

# Arsitektur & internals

[← Back to README](../../../README.md) · [Documentation index](../README.md) · [Deep-dive domain](OVERVIEW.md)

FreeLLMAPI adalah gateway OpenAI-compatible yang self-hosted, menumpuk tier gratis sekitar 87 provider di balik satu token bearer `freellmapi-…`. Sebuah proxy Express membuka `/v1/chat/completions` (plus `/v1/responses`, `/v1/messages`, `/v1/completions`, `/v1/embeddings` dan `/v1/models`) dan, untuk setiap permintaan, router memilih model terbaik yang sehat dan masih di bawah semua batas rate-nya, mendekripsi kunci upstream-nya di memori, lalu mengirim stream balik.

Karena tidak ada satu tier gratis pun cukup besar untuk diandalkan, router memperlakukan katalog sebagai rantai fallback terpool: ia membobot keandalan, kecepatan, kapabilitas, dan headroom secara live lewat bandit Thompson-sampling, menegakkan batas RPM/RPD/TPM/TPD dan batas lintas provider dengan ledger yang persisten, lalu failover sampai sampai 20 percobaan secara default (dapat dikonfigurasi, `fallback_max_attempts`) dalam anggaran wall-clock. Saat puncak rantai kehabisan kuota harian, endpointnya menurun secara halus ke tier sehat berikutnya. Batas harian per-model (RPD/TPD) memakai jendela geser 24 jam, kecuali Google, yang jendelanya dimulai di midnight Pacific. Batas harian lintas provider direset di midnight UTC.

Lihat [OVERVIEW.md](OVERVIEW.md) untuk deep-dive.

- [Cara kerjanya](#cara-kerjanya)
- [Belum didukung](#belum-didukung)
- [Keterbatasan](#keterbatasan)
- [Tinjauan Ketentuan Layanan](#tinjauan-ketentuan-layanan)

## Cara kerjanya

![Satu permintaan masuk, model gratis terbaik keluar — rantai fallback dengan skor live, cooldown, dan pelacakan kuota](../../../repo-assets/router-flow.png)

```
┌──────────────────┐   Bearer freellmapi-…   ┌─────────────────────────┐
│  OpenAI SDK /    │ ──────────────────────▶ │  Express proxy (:3001)  │
│  curl / any      │ ◀────────────────────── │  /v1/chat/completions   │
│  OpenAI client   │      streamed tokens    └────────────┬────────────┘
└──────────────────┘                                      │
                                                          ▼
                             ┌────────────────────────────────────────────────┐
                             │  Router                                        │
                             │   1. Pick highest-priority model that          │
                             │      (a) has a healthy key and                 │
                             │      (b) is under all its rate limits.         │
                             │   2. Decrypt key, call provider SDK.           │
                             │   3. On 429/5xx → cooldown + retry next model. │
                             └────────────────────────────────────────────────┘
                                          │
   ┌──────────────┬────────────┬──────────┴─────────┬─────────────┬──────────┐
   ▼              ▼            ▼                    ▼             ▼          ▼
 Google         Groq        Cerebras           OpenRouter        HF       …82 more
```

- **Router** (`server/src/services/router.ts`) — memilih model untuk setiap permintaan.
- **Rate-limit ledger** (`server/src/services/ratelimit.ts`) — counter RPM/RPD/TPM/TPD di memori yang ditopang SQLite, dengan cooldown pada 429.
- **Provider adapters** (`server/src/providers/*.ts`) — satu file per provider, mengimplementasikan kelas dasar `Provider`: `chatCompletion()` dan `streamChatCompletion()`.
- **Health service** (`server/src/services/health.ts`) — probe berkala menjaga status key tetap segar.
- **Dashboard** (`client/`) — permukaan admin React + Vite + shadcn/ui.
- **Storage** — SQLite (`better-sqlite3`; `node:sqlite` bawaan Node di Android, atau saat `better-sqlite3` tidak dapat dimuat) dengan enkripsi sampul AES-256-GCM untuk kunci.
- **Tool-call rescue** (`server/src/lib/tool-call-rescue.ts`) — model yang mengeluarkan tool call sebagai teks biasa alih-alih JSON terstruktur otomatis diselamatkan menjadi `tool_calls` nyata, dan permintaan tool hanya diarahkan ke model yang benar-benar mendukungnya.
- **Impor & ekspor key** — impor massal key dengan menempelkan file `.env` (dengan pratinjau dan pemilihan per-key), mengekspornya kembali sebagai JSON, `.env`, atau CSV.

> Strategi routing, skor bandit, akuntansi kuota dan cooldown, streaming, failover mode degraded, dan katalog provider tercakup dalam kedalaman implementasi di deep-dive — Lihat [OVERVIEW.md](OVERVIEW.md) untuk deep-dive.

## Belum didukung

Cakupannya sengaja sempit. Jika suatu fitur tidak ada di daftar fitur README dan juga tidak di bawah ini, anggap fitur itu belum ada.

- **`n > 1`** (beberapa completion per permintaan)
- **Penagihan per-user / auth multi-tenant** — per desain single-user

PR yang menambahkan salah satunya sangat diterima. Lihat [Contributing](../../../README.md#contributing).

## Keterbatasan

Menumpuk tier gratis punya pertukaran nyata. Jujurlah pada diri sendiri soal itu:

- **Kuota dan ketersediaan adalah plafonnya, bukan kelas model.** Katalog memang memuat baris kelas frontier — GPT-5.x, Grok 4.x, Kimi K3, DeepSeek V4 Pro, dan Gemini 3.x semuanya muncul di tier gratis seseorang. Yang tidak dapatkan Anda adalah akses *berkelanjutan* ke mereka: justru baris itu yang punya jatah harian terkecil, antrean terpanjang, dan peluang terbesar untuk ditarik atau dibungkus paywall pada pemberitahuan singkat. Rencanakan kapasitas dan uptime, bukan batas kapabilitas.
- **Inteligensi menurun seiring hari berjalan.** Model peringkat teratas Anda (biasanya Gemini 3.6 Flash, DeepSeek V4, Kimi K2.6) punya batas harian terendah. Setelah kena batasnya, router turun di rantai prioritas Anda ke model yang lebih kecil/lemah. Anda akan menyadari kecerdasan efektif endpoint menurun seiring hari. Ia pulih begitu jendela harian terbuka: batas per-model meluncur selama 24 jam (Gemini reset di midnight Pacific), dan batas harian lintas provider direset di midnight UTC.
- **Latensi sangat bervariasi.** Cerebras dan Groq sangat cepat; yang lain tidak. Anda dapatkan yang sedang tersedia.
- **Tier gratis bisa berubah tanpa pemberitahuan.** Provider sering memadatkan, melonggarkan, atau menghapus tier gratis. Saat itu terjadi Anda akan melihat 429 atau error auth sampai pembaruan katalog sampai ke Anda — instalasi berbasis live-feed mendapat perbaikannya dalam beberapa hari, instalasi gratis di jejak 30 hari. Skrip re-seed ada di `server/src/scripts/`.
- **Tanpa SLA, secara definisi.** Jika Anda butuh keandalan, pakai provider berbayar dengan kontrak.
- **First-order lokal.** Tidak ada auth multi-tenant. Jalankan ini untuk diri Anda sendiri; jangan paparkan ke internet.

## Tinjauan Ketentuan Layanan

Setup self-hosted, single-user, untuk pribadi telah ditinjau ulang terhadap ToS masing-masing provider (Mei 2026). Ringkasan:

| Provider | Verdict | Catatan |
|---|---|---|
| Google Gemini | ⚠️ Caution | ToS Maret 2026 mempersempit cakupan menjadi *"professional or business purposes, not for consumer use"* — proxy developer self-hosted masih dapat dipertahankan, tetapi klausulnya baru. |
| Groq | ✅ Likely OK | GroqCloud Services Agreement mengizinkan integrasi Customer Application. |
| Cerebras | ✅ Likely OK | Diizinkan; secara eksplisit melarang menjual/memindahkan API key. |
| Mistral | ✅ Likely OK | API diizinkan untuk penggunaan bisnis pribadi/internal. |
| OpenRouter | ✅ Likely OK | ToS April 2026 mempertajam klausul no-resale / no-competing-service; proxy pribadi single-user tetap aman. |
| Cloudflare Workers AI | ⚠️ Ambiguous | Tanpa klausul anti-proxy; tertutup oleh Self-Serve Subscription Agreement umum. |
| NVIDIA NIM | ⚠️ Caution | ToS uji coba §1.2 / §1.4: *"evaluation only, not production."* Akses gratis adalah batas rate 40 RPM berulang (sistem kredit 2025 sudah dihentikan), tetapi cakupan evaluation-only tetap berlaku. |
| Cohere | ❌ Avoid | Ketentuan §14 masih melarang *"personal, family or household purposes."* |
| Zhipu (open.bigmodel.cn) | ✅ Likely OK | Pengecualian riset pribadi/non-komersial masih ada di dokumentasi platform. |
| Z.ai (api.z.ai) | ⚠️ Caution | Baris baru — entitas Singapura (berbeda dari Zhipu CN). Klausul anti-traffic-redirect §III.3(l) mungkin dapat dibaca terhadap proxy; tidak ada pengecualian penggunaan pribadi yang eksplisit. |
| Ollama Cloud | ✅ Likely OK | Baris baru — rencana Free mengizinkan akses model cloud (1 concurrent, batas sesi 5 jam). Tidak ada klausul anti-proxy / anti-resale yang ditemukan. *(Integrasi dilacak di #14.)* |
| OVH AI Endpoints | ✅ Likely OK | Baris baru (Juni 2026) — akses anonim resmi terdokumentasi (2 req/min per IP per model). OVH menyimpan hak untuk memperkenalkan batas token/pemakaian. |
| AI Horde | ✅ Likely OK | Baris baru (Juni 2026) — commons gratis bertenaga komunitas dioperasikan oleh non-profit Haidra; penggunaan anonim secara resmi didukung (key `0000000000`, prioritas antrean terendah). Tidak ada klausul anti-proxy / anti-resale. Proxy OpenAI adalah pilot dan bisa dibatasi oleh pemakaian. *(Integrasi #345.)* |

Aturan praktis yang membuat sebagian besar provider tetap nyaman: **satu akun per provider**, **tanpa jual kembali**, **jangan bagikan endpoint Anda dengan manusia lain**, **jangan paksa tier gratis sebagai backend produksi berbayar**. Ini informasi, bukan nasihat hukum — baca ToS masing-masing provider dan putusakan sendiri.

Dihapus sejak tinjauan April 2026: integrasi langsung Moonshot dan MiniMax dihapus dari katalog (Moonshot — dipindah ke paid saja; MiniMax — dipertanggungjawabkan oleh rute OpenRouter `minimax/minimax-m2.5:free`).
