[English](../en/README.md) · **Bahasa Indonesia**

# Dokumentasi FreeLLMAPI

Ini adalah titik masuk pengguna — mulai dari sini untuk memasang gateway, memanggil
API kompatibel OpenAI, menghubungi agen coding, dan memahami arsitektur tingkat
tinggi. [README](../../README.md) akar adalah gambaran produk; indeks ini membuat
Anda langsung bisa jalan.

## Panduan

- **[Instal & terapkan](install/01-install.md)** — memulai cepat, Docker Compose, pengembangan lokal, konfigurasi startup deklaratif, gambar Docker, cadangan data, aplikasi desktop, tempat data Anda tersimpan, serta FAQ tentang reset password, log dan uninstall.
- **[Referensi API](api/01-rest-api.md)** — completions chat, strategi routing `auto:*`, streaming, pemanggilan tool, vision, grounding Google Search Gemini, embeddings, header respons, dan permukaan Anthropic Messages.
- **[Pasang server MCP](clients/03-setup-mcp.md)** — biarkan agen Anda memasang FreeLLMAPI, menambah kunci penyedia gratis bersama Anda, dan menggunakannya.
- **[Agen yang didukung](clients/02-supported-agents.md)** — setiap agen yang bekerja dengan FreeLLMAPI beserta perintah pemasangan satu baris.
- **[Klien & agen coding](clients/01-agent-clients.md)** — klien kompatibel OpenAI, resep untuk Claude Code / Codex CLI / Cline / Continue / Aider / opencode / Cursor, server MCP, autocomplete editor, dan Context Handoff.
- **[Kompresi prompt](compression/01-compression-pipeline.md)** — mode sisi permintaan, pengaman, kontrol per permintaan, filter output tool kustom, statistik, dan API pratinjau.
- **[Transport proxy](proxy/OVERVIEW.md)** — transport proxy keluar — forward vs Fetch Relay, deteksi otomatis sistem, `TRUST_PROXY` untuk masuk; lihat [transport Fetch Relay](proxy/01-fetch-relay.md) untuk protokol relay dan referensi Cloudflare Worker.
- **[Arsitektur & internals](architecture/00-high-level-index.md)** — cara router bekerja, detail routing dan operasional, hal yang tidak didukung, keterbatasan jujur, dan tinjauan Ketentuan Layanan penyedia.

## Lainnya

- [Android dengan Termux](install/02-android-termux.md) — instalasi lokal eksperimen menggunakan driver SQLite bawaan Node.
- [Peringatan keamanan Windows dan verifikasi unduhan](install/04-windows-warnings.md): mengapa Windows SmartScreen atau Defender mungkin memperingatkan pada build yang tidak bertanda, serta cara memeriksa hash SHA-256.
- [Rantai fallback](fallback/01-named-chains.md) — siklus hidup rantai fallback bernama, 400 otoritatif untuk rantai kosong, routing `auto:<name>`, dan pengisian ulang katalog.
- [Deployment Docker](../../docker/README.md) — konfigurasi kontainer dan penyimpanan persisten.
- [Aplikasi desktop](../../desktop/README.md) — membangun dan memetakkan aplikasi Electron.
- [Panduan kontributor](../../CONTRIBUTING.md) — loop pengembangan, ekspektasi pengujian, dan kebijakan kontribusi.
- [Migrasi basis data](../../server/src/db/README.md) — membuat, menerapkan, memeriksa, dan membatalkan migrasi skema.

## Aset situs di berkas ini

- [`index.html`](../index.html) — halaman redirect ke freellmapi.co.
- [`install.sh`](../install.sh) — shim yang menjalankan installer Unix dari freellmapi.co/install.sh.
- [`install.ps1`](../install.ps1) — shim yang menjalankan installer PowerShell dari freellmapi.co/install.ps1.
- [`success.html`](../success.html) — halaman redirect ke freellmapi.co/success.