[English](../en/architecture/OVERVIEW.md) · **Bahasa Indonesia**

# Domain Arsitektur — Ringkasan & Indeks File

## Cakupan

Domain ini memegang deep-dive implementasi untuk arsitektur sisi server FreeLLMAPI. Setiap file memperluas satu subsistem dengan penunjuk sumber, rumus skor, mesin state, dan riwayat berlabel commit. Untuk ringkasan tingkat tinggi — apa sistem ini, bagaimana permintaan mengalir, batasan yang jujur, dan tinjauan ToS provider — lihat indeks tingkat tinggi [00-high-level-index.md](00-high-level-index.md).

## Indeks file

| File | Cakupan |
|------|-------|
| [`01-routing-and-bandit-scoring.md`](01-routing-and-bandit-scoring.md) | Router bandit berbasis Thompson-sampling, posterior keandalan, bobot faktor (keandalan/kecepatan/intelegensi/headroom/rate-limit), ambang headroom yang dapat disetel (#989), faktor headroom jendela rate (#899), penyesuaian jam sibuk (#909), pemilihan key least-remaining (#930), lantai eksplorasi 10%, loop fallback dengan diagnostik kehabisan per-model, cache key v4 |
| [`02-quota-and-cooldown-engine.md`](02-quota-and-cooldown-engine.md) | Akuntansi RPM/RPD/TPM/TPD, sewa konkurensi, tangga cooldown (90 detik → 2 menit → 10 menit → 1 jam → 1 hari), pemulihan dini berbasis probe, back-off dari body/header error (#798), penggabungan kuota provider (openrouter::free, google::project), snapshot pemanfaatan jendela 5 detik (#899) |
| [`03-streaming-pipeline.md`](03-streaming-pipeline.md) | Streaming hanya SSE (nol WebSocket), OpenAI chat/completions, rendering block tool_use Anthropic Messages, Gemini `/v1beta`, shim Responses API, penanganan error di tengah stream |
| [`04-degraded-mode-and-failover.md`](04-degraded-mode-and-failover.md) | Mesin state mode degraded (f412e97), hedging/abort saat habisnya anggaran retry (1d2226a), header X-Fallback-Detail (8cb75ac), failover klasifikasi bare safe/unsafe (a961d93), referensi silang replay Idempotency-Key (`36b877d`/`95bc46f`, `X-Routed-Via: idempotency`) |
| [`05-catalog-sync.md`](05-catalog-sync.md) | Sinkronisasi katalog tanda tangan langsung dari freellmapi.co, gerbang usia model (30 hari), tier premium/gratis, seeding migrasi vs katalog hosted |
| [`06-observability.md`](06-observability.md) | Internals observabilitas: jalur ingest server-logs, log provider terstruktur, boot preload, analitik permintaan, redaksi log, tracing attempt, header health/routing-trace, logger file desktop `freeapi.log`. Viewer log untuk operator dan API polling ada di [logs/](../logs/01-server-logs-viewer.md). |
| [`CHANGELOG.md`](CHANGELOG.md) | Riwayat revisi dokumen untuk domain ini, ditanam dari commit-relevan arsitektur |

## Cara deep-dive pasang

[00-high-level-index.md](00-high-level-index.md) root tetap indeks tingkat tinggi (ringkasan dua paragraf sistem, diagram alur permintaan, batasan dan ToS). File-file di atas adalah deep-dive: mulai dari `01` (skor bandit & routing) dan `02` (kuota & cooldown) untuk inti router, lalu `03`/`04` untuk streaming dan failover mode degraded, `05` untuk sinkronisasi katalog, dan `06` untuk internals observabilitas. Viewer log untuk operator dan API polling didokumentasikan terpisah di [`logs/`](../logs/01-server-logs-viewer.md) dan di-cross-link dari `06`.

## Navigasi

- ← [Root dokumentasi](../README.md)
- ↑ [Indeks arsitektur tingkat tinggi](00-high-level-index.md)
