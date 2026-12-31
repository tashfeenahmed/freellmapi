<div align="center">

# FreeLLMAPI

**10,1 miliar token per bulan.  87 provider LLM gratis. 1.313 endpoint model gratis. Satu endpoint yang kompatibel dengan OpenAI.**

Gabungkan free tier dari banyak provider, ditambah endpoint chat, embedding, image, dan audio OpenAI-compatible kustom, di belakang satu API `/v1`. Kunci disimpan terenkripsi. Router memilih model terbaik yang tersedia untuk setiap permintaan, beralih ke penyedia berikutnya saat salah satu terkena rate limit, dan melacak penggunaan per kunci sehingga Anda tetap di bawah setiap cap free tier.

[![CI](https://github.com/tashfeenahmed/freellmapi/actions/workflows/ci.yml/badge.svg)](https://github.com/tashfeenahmed/freellmapi/actions/workflows/ci.yml)
[![GitHub stars](https://img.shields.io/github/stars/tashfeenahmed/freellmapi?style=flat&logo=github&color=yellow)](https://github.com/tashfeenahmed/freellmapi/stargazers)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](../../LICENSE)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](#contributing)
[![Docker image](https://img.shields.io/badge/ghcr.io-freellmapi-2496ED?logo=docker&logoColor=white)](https://github.com/tashfeenahmed/freellmapi/pkgs/container/freellmapi)
[![Ask DeepWiki](https://img.shields.io/badge/DeepWiki-Ask-blue)](https://deepwiki.com/tashfeenahmed/freellmapi)

**[freellmapi.co](https://freellmapi.co/?utm_source=github&utm_medium=readme&utm_campaign=repository&utm_content=readme_top)** · telusuri katalog lengkap: 736 keluarga model, 1.313 endpoint gratis

[English](../../README.md) · [简体中文](README.zh-cn.md) · [العربية](README.ar.md) · [Português (Brasil)](README.pt-BR.md) · [Русский](README.ru.md) · [日本語](README.ja.md) · [Tiếng Việt](README.vi.md) · [Türkçe](README.tr.md) · [廣東話](README.zh-HK.md) · [한국어](README.ko.md) · [O'zbekcha](README.uz.md) · [Беларуская](README.be.md) · **Bahasa Indonesia**

<p align="center">
  <a href="https://github.com/tashfeenahmed/freellmapi/releases/latest"><img src="../../repo-assets/badges/macos.svg" height="48" alt="Download for macOS"></a>
  <a href="https://apps.microsoft.com/detail/9PBN6G8K2B7F"><img src="../../repo-assets/badges/microsoft-store.svg" height="48" alt="Get it from Microsoft Store"></a>
  <a href="https://github.com/tashfeenahmed/freellmapi/releases/latest"><img src="../../repo-assets/badges/windows.svg" height="48" alt="Download for Windows"></a>
  <a href="../en/install/01-install.md#docker-compose"><img src="../../repo-assets/badges/docker.svg" height="48" alt="Self-host with Docker"></a>
  <a href="https://play.google.com/store/apps/details?id=co.freellmapi.app"><img src="../../repo-assets/badges/play-store.svg" height="48" alt="Get it on Google Play"></a>
  <a href="https://apps.apple.com/app/id6804648934"><img src="../../repo-assets/badges/app-store.svg" height="48" alt="Download on the App Store"></a>
</p>

![Dashboard FreeLLMAPI — halaman Models dengan anggaran token bulanan](../../repo-assets/github-hero.png)


Router Anda memperbarui katalog modelnya sendiri dari feed yang ditandatangani: model gratis baru, perubahan kuota, dan perbaikan kompatibilitas mendarat tanpa `git pull`. Instalasi gratis mendapatkan snapshot bulanan, sehingga model mencapai mereka 30 hari setelah bergabung dengan feed live; router premium mendapatkannya hari yang sama.
**[Hidupkan di freellmapi.co](https://freellmapi.co/?utm_source=github&utm_medium=readme&utm_campaign=premium&utm_content=readme_top#pricing)** ($19/tahun, batalkan kapan saja).

</div>

---

## Daftar Isi

- [Mengapa Proyek Ini Ada](#mengapa-proyek-ini-ada)
- [Provider yang Didukung](#provider-yang-didukung)
- [CLI & Agen Coding yang Kompatibel](#cli--agen-coding-yang-kompatibel)
- [Perbandingan](#perbandingan)
- [Fitur](#fitur)
- [Mulai Cepat](#mulai-cepat)
- [Aplikasi Desktop](#aplikasi-desktop)
- [Bekerja dengan Klien yang Kompatibel OpenAI](#bekerja-dengan-klien-yang-kompatibel-openai)
- [Bahasa](#bahasa)
- [Premium (katalog live)](#premium-katalog-live)
- [Menggunakan API](#menggunakan-api)
- [Tangkapan Layar](#tangkapan-layar)
- [Cara Kerjanya](#cara-kerjanya)
- [FAQ](#faq)
- [Keterbatasan](#keterbatasan)
- [Kontribusi](#kontribusi)
- [Penafian](#penafian)

**Panduan:** [Instal & Deploy](../en/install/01-install.md) · [Referensi API](../en/api/01-rest-api.md) · [Klien & Agen Coding](../en/clients/01-agent-clients.md) · [Kompresi Prompt](../en/compression/01-compression-pipeline.md) · [Arsitektur & Internal](../en/architecture/00-high-level-index.md) · [Indeks Dokumentasi](../en/README.md) · [Panduan Kontributor](../../CONTRIBUTING.md)

## Mengapa Proyek Ini Ada

Setiap laboratorium AI serius kini menyediakan free tier, beberapa juta token per bulan, beberapa ribu permintaan per hari. Setiap free tier sendiri hanyalah sesuatu yang terbatas. Digabungkan, mereka mencapai sekitar **10,1 miliar token per bulan** kapasitas inferensi yang berfungsi, di seluruh **736 keluarga model / 1.313 endpoint provider** dari yang kecil-cepat hingga yang cukup canggih.

Masalahnya adalah menumpuknya satu per satu itu merepotkan: delapan puluh tujuh SDK yang berbeda, delapan puluh tujuh rate limit yang berbeda, delapan puluh tujuh tempat sebuah permintaan bisa gagal. FreeLLMAPI meringkas semua itu menjadi satu endpoint yang kompatibel OpenAI. Arahkan perpustakaan klien OpenAI apa pun ke server lokal Anda, dan itu akan merute secara transparan melalui provider yang telah Anda tambahkan kunci-nya.

Dan lanskap free tier berubah setiap minggu: provider meluncurkan model, mencabutnya, dan mengubah kuota tanpa pemberitahuan. FreeLLMAPI melacak semuanya untuk Anda. Router menarik katalog model yang ditandatangani dari [freellmapi.co](https://freellmapi.co) sendiri, jadi instalasi Anda selalu up-to-date tanpa `git pull`. Lihat [Premium (katalog live)](#premium-katalog-live) untuk kecepatan pembaharuan.

![Free tier yang ditumpuk — ~10,1M token inferensi gratis per bulan di 87 provider](../../repo-assets/free-tier.png)

## Provider yang Didukung

<div align="center">
<table>
<tr>
<td align="center" width="150"><img src="../../repo-assets/providers/google.png" width="44" alt="Google"><br/><b>Google</b></td>
<td align="center" width="150"><picture><source media="(prefers-color-scheme: dark)" srcset="../../repo-assets/providers/groq-dark.png"><img src="../../repo-assets/providers/groq.png" width="44" alt="Groq"></picture><br/><b>Groq</b></td>
<td align="center" width="150"><img src="../../repo-assets/providers/cerebras.png" width="44" alt="Cerebras"><br/><b>Cerebras</b></td>
<td align="center" width="150"><picture><source media="(prefers-color-scheme: dark)" srcset="../../repo-assets/providers/opencode-dark.png"><img src="../../repo-assets/providers/opencode.png" width="44" alt="OpenCode Zen"></picture><br/><b>OpenCode Zen</b></td>
</tr>
<tr>
<td align="center"><img src="../../repo-assets/providers/mistral.png" width="44" alt="Mistral"><br/><b>Mistral</b></td>
<td align="center"><img src="../../repo-assets/providers/openrouter.png" width="44" alt="OpenRouter"><br/><b>OpenRouter</b></td>
<td align="center"><img src="../../repo-assets/providers/cloudflare.png" width="44" alt="Cloudflare"><br/><b>Cloudflare</b></td>
<td align="center"><img src="../../repo-assets/providers/cohere.png" width="44" alt="Cohere"><br/><b>Cohere</b></td>
</tr>
<tr>
<td align="center"><img src="../../repo-assets/providers/zhipu.png" width="44" alt="Z.ai (Zhipu)"><br/><b>Z.ai (Zhipu)</b></td>
<td align="center"><img src="../../repo-assets/providers/nvidia.png" width="44" alt="NVIDIA"><br/><b>NVIDIA</b></td>
<td align="center"><img src="../../repo-assets/providers/huggingface.png" width="44" alt="HuggingFace"><br/><b>HuggingFace</b></td>
</tr>
<tr>
<td align="center"><a href="https://modelscope.cn"><b>ModelScope</b><br/>Qwen3 · DeepSeek V4 · GLM-5 (needs Aliyun cn binding)</a></td>
</tr>
</table>

<i>… dan 75 provider gratis lainnya</i>

</div>

Tambahan provider **kustom** — arahkan model chat, embedding, image, atau audio ke endpoint OpenAI-compatible apa pun (llama.cpp, LM Studio, vLLM, Ollama lokal, atau gateway remote) dari halaman Keys.

Daftar penuh yang selalu up-to-date ada di **[freellmapi.co/models](https://freellmapi.co/models.html)** dengan rate limit per model, jendela konteks, dan anggaran token gratis. [@ignamiranda](https://github.com/ignamiranda) menaudit dukungan vision dan tools, dan [@Zcross091](https://github.com/Zcross091) menyumbangkan [proposal ekspor katalog tiga status](https://github.com/tashfeenahmed/freellmapi/pull/2329).

## CLI & Agen Coding yang Kompatibel

<div align="center">
<table>
<tr>
<td align="center" width="150"><img src="../../repo-assets/agents/claude-code.png" width="44" alt="Claude Code"><br/><b>Claude Code</b></td>
<td align="center" width="150"><img src="../../repo-assets/agents/codex.png" width="44" alt="Codex CLI"><br/><b>Codex CLI</b></td>
<td align="center" width="150"><img src="../../repo-assets/agents/gemini-cli.png" width="44" alt="Gemini CLI"><br/><b>Gemini CLI</b></td>
<td align="center" width="150"><img src="../../repo-assets/agents/cursor.png" width="44" alt="Cursor"><br/><b>Cursor</b></td>
</tr>
<tr>
<td align="center"><img src="../../repo-assets/agents/cline.png" width="44" alt="Cline"><br/><b>Cline</b></td>
<td align="center"><img src="../../repo-assets/agents/roo-code.png" width="44" alt="Roo Code"><br/><b>Roo Code</b></td>
<td align="center"><img src="../../repo-assets/agents/opencode.png" width="44" alt="OpenCode"><br/><b>OpenCode</b></td>
<td align="center"><img src="../../repo-assets/agents/aider.png" width="44" alt="Aider"><br/><b>Aider</b></td>
</tr>
</table>

<i>… dan Continue, Goose, Qwen Code, Kilo Code, Crush, Zed, JetBrains AI, DeepSeek Harness, MiMo Code, AtomCode, OpenClaw, Hermes Agent, Pi, Reasonix, ZCode dan klien OpenAI, Anthropic, Gemini, atau Ollama apa pun yang kompatibel</i>

</div>

Sebagian besar agen mengonfigurasi dirinya sendiri dengan satu perintah yang membaca katalog live Anda, mencadangkan konfigurasi yang ada dan menggabungkannya:

```bash
npx freellmapi setup-claude --url http://localhost:3001 --api-key <unified-key>
```

[Semua agen yang didukung dan perintah setup-nya →](../en/clients/02-supported-agents.md) · [Biarkan agen mengaturnya (MCP) →](../en/clients/03-setup-mcp.md) · [Resep per alat, server MCP, dan URL token →](../en/clients/01-agent-clients.md)

## Perbandingan

![Feature comparison against OpenRouter, LiteLLM, and Portkey](../../repo-assets/comparison.png)

Berdasarkan dokumentasi publik, Juli 2026 — koreksi dipersilakan.

## Fitur

![Feature overview](../../repo-assets/features.png)

- **Setiap permukaan gaya OpenAI** — `/v1/chat/completions`, `/v1/responses` (yang dibutuhkan Codex CLI), `/v1/completions` (autocomplete ghost-text editor), `/v1/images/generations`, `/v1/videos/generations`, `/v1/audio/speech`, `/v1/audio/transcriptions`, `/v1/embeddings`, dan `/v1/models` — streaming dan non-streaming, dari SDK resmi atau klien OpenAI-compatible apa pun. [Referensi API →](../en/api/01-rest-api.md)
- **Anthropic Messages API** — `/v1/messages` memakai format wire Anthropic melalui router yang sama, sehingga **Claude Code** dan SDK resmi Anthropic berjalan terhadap pool gratis Anda. [Detail →](../en/api/01-rest-api.md#anthropic--claude-clients) Nama model Claude adalah alias rute, bukan bukti bahwa Claude yang dihosting Anthropik menghasilkan balasan. Secara default, model gratis dari pool Anda menuliskan jawaban kecuali Anda mem-lock keluarga ke provider yang menyajikan model Claude asli. Field `model` respons Anthropik melaporkan model yang dipilih untuk rute yang berhasil. `X-Routed-Via` menambahkan pasangan provider/model. [@Claven07](https://github.com/Claven07) menyumbangkan [pelaporan served-model](https://github.com/tashfeenahmed/freellmapi/pull/2320) mengikuti [laporan @hamzamas002022-wq](https://github.com/tashfeenahmed/freellmapi/issues/2257).
- **Native Gemini + Ollama surfaces** — Gemini CLI dapat menggunakan `/v1beta` (`generateContent`, streaming, token counting, models), sementara opt-in Ollama emulation menyajikan NDJSON chat/generate, tags, metadata, dan embeddings untuk Zed, JetBrains, dan klien model lokal lainnya.
- **Fusion (sintesis multi-model)** — minta model virtual `fusion` dan router membagikan prompt Anda ke panel model gratis yang beragam secara paralel, lalu sebuah model penilai menyintesis satu jawaban dari draft-draftnya. [Detail →](../en/api/01-rest-api.md#fusion-multi-model-synthesis)
- **Generasi gambar, video & ucapan** — `/v1/images/generations`, `/v1/videos/generations`, dan `/v1/audio/speech` diroute melalui penyedia yang menyajikan model media; gambar dan ucapan juga menerima endpoint media OpenAI-compatible kustom. Pekerjaan video dinormalisasi di seluruh penyedia sinkron dan antrean dan mengembalikan MP4 yang selesai.
- **Pemanggilan alat & output terstruktur** — `tools` gaya OpenAI round-trip di seluruh provider (plain-text tool calls dikonversi menjadi `tool_calls` sungguhan), ditambah `response_format`, `seed`, `logprobs`, penalti, dan sisa parameter sampling yang diteruskan per provider.
- **Smart routing, tujuh strategi** — skor kecepatan/kapasitas/keandalan model secara live merangking rantai Anda; otomatis mencoba model berikutnya pada 429/5xx dengan cooldown dan rotasi kunci. [Rute secara detail →](../en/architecture/00-high-level-index.md#how-it-works)
- **Model & profil terpadu** — model yang sama di beberapa provider terkondensi ke satu entri dengan failover dalam grup yang ketat; profil rantai fallback bernama (rantai coding, rantai vision) dapat diubah dari dashboard atau per permintaan melalui `auto:<profile>`, dan rantai kustom dapat diubah nama secara langsung dari chain manager.
- **Pelacakan rate per kunci** — penghitung RPM/RPD/TPM/TPD per `(platform, model, key)` yang belajar batas atas yang dilaporkan provider, sehingga rute selalu di bawah setiap cap.
- **Katalog model yang diperbarui sendiri** — router menyinkronkan katalog yang ditandatangani dari freellmapi.co dua kali sehari: model baru, perubahan kuota, dan perbaikan quirk provider mendarat otomatis. Instalasi gratis melacak snapshot bulanan, yang bergabung dengan model 30 hari setelah ia mendarat di feed live; router premium mendapatkannya hari yang sama. [Premium →](#premium-katalog-live)
- **Sesi lengkap & konteks handoff** — percakapan tetap pada satu model selama 30 menit; catatan handoff ringkas opsional menjaga thread koherensi saat perpindahan tengah obrolan terjadi. [Detail →](../en/clients/01-agent-clients.md#context-handoff)
- **Kompresi prompt (opt-in)** — pipa request bersama, fail-open dapat mendeduplikasi prompt, memfilter output alat, mengkompresi JSON berulang, dan memangkas konteks yang usang sebelum lookup cache dan routing. [Detail →](../en/compression/01-compression-pipeline.md)
- **Kunci terenkripsi, satu token keluar** — kunci provider dienkripsi AES-256-GCM di SQLite dan didekripsi di memori per request; aplikasi Anda hanya sekali melihat satu bearer token terpadu `freellmapi-…`.
- **Dashboard admin & analitik** — UI React untuk mengelola kunci, mengurutkan rantai, menjalankan playground, dan membaca analitik p50/p95/TTFT selama jendela 24h–90d; login-gated, tema gelap/terang, [61 bahasa](#bahasa).
- **Server MCP siap-ChatGPT & dokumen interaktif** — ChatGPT dan klien MCP lainnya dapat memanggil inferensi FreeLLMAPI, mencantumkan model yang dapat digunakan, memeriksa metadata kesehatan/penggunaan/cache/routing provider, dan mengelola strategi rute melalui `/mcp`; viewer OpenAPI bebas dependensi ada di `/v1/docs`. [ChatGPT dan agen coding →](../en/clients/01-agent-clients.md#mcp-server)
- **Kesenangan ops** — response cache opt-in, cadangan DB terenkripsi, pemeriksaan kesehatan kunci berkala, impor/ekspor kunci massal, konfigurasi startup deklaratif. [Instal & Deploy →](../en/install/01-install.md)
- **Berjalan di mana pun Node 20+ berjalan** — Windows, macOS, server Linux, atau SBC ARM kecil (termasuk Raspberry Pi). ~40 MB RSS saat idle di balik PM2 / systemd / supervisor apa pun yang Anda sukai.

Cakupan sengaja sempit — lihat [yang belum didukung](../en/architecture/00-high-level-index.md#not-yet-supported).

## Mulai Cepat

**Biarkan agen Anda mengerjakannya.** Tambahkan server MCP setup, lalu katakan "Atur FreeLLMAPI untuk saya". Agen menginstal router, membuka halaman tempat Anda menambahkan kunci provider gratis, dan mengujinya. Anda menyetujui setiap langkah, dan kunci Anda tidak pernah masuk ke dalam obrolan.

```bash
claude mcp add --scope user freellmapi -- npx -y freellmapi mcp   # Claude Code
codex mcp add freellmapi -- npx -y freellmapi mcp                 # Codex CLI
```

[Agen lain dan semua alat →](../en/clients/03-setup-mcp.md) Atau instal sendiri:

**One-liner** (Docker diperlukan — menyiapkan `~/freellmapi`, menghasilkan kunci enkripsi, menarik citra, dan memulai kontainer):

```bash
curl -fsSL https://freellmapi.co/install.sh | bash
```

Membaca sebelum mem-piping ke bash? [Skrip ada di sini](https://freellmapi.co/install.sh). Menjalankannya ulang aman: `.env` Anda (dan kunci enkripsi) dipertahankan dan kontainer memperbarui ke `:latest`.

Buka http://localhost:3001, tambahkan kunci provider Anda di halaman **Keys**, urutkan **Fallback Chain** sesuai selera, dan ambil kunci API terpadu Anda dari header halaman **Keys**. Kunci terpadu ini adalah yang Anda arahkan ke OpenAI SDK.

Kunjungan pertama membuat akun dashboard. Instalasi default menerbitkan port hanya pada mesin ini (`127.0.0.1`), sehingga browser pada mesin ini membuat akun tanpa kode. Jika port terbuka ke LAN (`HOST_BIND=0.0.0.0`), Anda menggunakan `docker run` biasa, atau reverse proxy di depan, formulir meminta kode setup sekali pakai. Server mencetaknya ke log saat startup: baca dengan `docker compose logs freellmapi`. Instalasi sebelumnya mempertahankan `docker-compose.yml` lama dan meminta kode hingga file tersebut diperbarui.

Pada Windows, jalur termudah adalah aplikasi desktop dari **[Microsoft Store](https://apps.microsoft.com/detail/9PBN6G8K2B7F)**: itu ditandatangani (jadi Smart App Control membiarkan berjalan) dan memperbarui dirinya sendiri. Instalasi `.exe` di [Releases](https://github.com/tashfeenahmed/freellmapi/releases/latest) adalah aplikasi yang sama, tidak ditandatangani (di bawah). Pada Android, lihat [panduan Termux eksperimental](../en/install/02-android-termux.md).

Seluruhnya — Docker Compose, pengembangan lokal, konfigurasi startup deklaratif, build produksi, akses LAN, dan cadangan — ada di **[docs/en/install/01-install.md](../en/install/01-install.md)**.

## Aplikasi Desktop

Aplikasi menu-bar asli ada di [`desktop/`](../../desktop): seluruh router + dashboard berjalan lokal dari tray Anda, dengan popover kaca yang menunjukkan statistik permintaan live.

![Aplikasi desktop FreeLLMAPI](../../repo-assets/desktop.png)

**[Unduh dari Releases](https://github.com/tashfeenahmed/freellmapi/releases/latest)** — `.dmg` macOS dan penginstal `.exe` Windows dilampirkan pada setiap rilis. Pada Windows, pilih versi **[Microsoft Store](https://apps.microsoft.com/detail/9PBN6G8K2B7F)**: itu ditandatangani, jadi Smart App Control tidak memblokirnya, dan Store menjaga agar tetap diperbarui. Tidak perlu akun atau kata sandi untuk diatur: satu-satunya kredensial yang Anda perlukan adalah kunci API terpadu dari popover tray. Langkah build dari sumber dan di mana data Anda tinggal: [docs/en/install/01-install.md#desktop-app](../en/install/01-install.md#desktop-app).

**Windows tanpa Store:** jika Store tidak akan menginstalnya (misalnya "Something went wrong"), buka [rilis terbaru](https://github.com/tashfeenahmed/freellmapi/releases/latest) dan unduh `FreeLLMAPI-Setup-<version>.exe` (penginstal, memperbarui dirinya sendiri) atau `FreeLLMAPI-<version>-win.zip` (portable: ekstrak dan jalankan `FreeLLMAPI.exe`). Keduanya tidak ditandatangani, jadi SmartScreen atau Defender Windows mungkin memperingatkan Anda. Periksa hash SHA-256 file sebelum Anda menjalankan atau memulihkannya: lihat [peringatan keamanan Windows dan verifikasi unduhan](../en/install/04-windows-warnings.md). Smart App Control tidak memiliki pengecualian per aplikasi: jika memblokir, gunakan build Store atau [Docker](../en/install/01-install.md#docker-compose) sebagai gantinya.

Untuk macOS 12 Monterey atau lebih baru, pilih **arm64 (Apple Silicon)** atau **x64 (Intel)**. Kedua build Mac juga menyertakan unduhan ZIP.

## Bekerja dengan Klien yang Kompatibel OpenAI

Semuanya yang dapat menargetkan base URL OpenAI-compatible bekerja: atur ke `http://localhost:3001/v1` dengan kunci terpadu dari dashboard. Setiap generator mendukung `--dry-run`; `npx freellmapi launch` (Claude Code) dan `launch-codex` (Codex) menjaga kredensial agar tidak ada dalam file konfigurasi. Router juga memiliki [server MCP milik sendiri](../en/clients/01-agent-clients.md#mcp-server) di `/mcp`.

**ChatGPT** terhubung ke router lokal yang sama melalui Secure MCP Tunnel pribadi. Tool `ask_freellmapi` MCP merute tugas yang diminta ChatGPT melalui `/v1/chat/completions` dan mengembalikan jawaban dengan metadata served-model, fallback, cache, eksekusi, dan token. Base URL dan autentikasi bearer tinggal di konfigurasi klien tunnel; model default ditentukan dengan `MCP_INFERENCE_DEFAULT_MODEL` (`auto` saat tidak diatur). Tidak ada kunci yang dimasukkan ke Git atau ke URL MCP. **[Setup ChatGPT →](../en/clients/01-agent-clients.md#chatgpt-private-secure-mcp-tunnel)**
`ask_freellmapi` MCP tool routes a ChatGPT-requested task through `/v1/chat/completions` and
returns the answer with served-model, fallback, cache, execution, and token metadata. Base
URL and bearer authentication live in the tunnel-client configuration; the default model is
set with `MCP_INFERENCE_DEFAULT_MODEL` (`auto` when unset). No key belongs in Git or in the
MCP URL. **[ChatGPT setup →](../en/clients/01-agent-clients.md#chatgpt-private-secure-mcp-tunnel)**

Kunci provider dapat dikelola dari terminal juga, dengan token sesi dashboard (`FREELLMAPI_DASHBOARD_TOKEN` atau `--token`): `npx freellmapi keys add|list|remove|test <platform>`, di mana `keys test` memeriksa kembali kunci yang tersimpan. Lihat [cli/README.md](../../cli/README.md#provider-keys).

FreeLLMAPI lokal-pertama dan single-user oleh desain. Kunci provider Anda tinggal di database SQLite Anda, dienkripsi saat diam, dan permintaan berjalan dari mesin Anda ke penyedia upstream yang Anda aktifkan.

## Bahasa

Dashboard tersedia dalam **61 bahasa** (menu tray desktop dalam 6). UI otomatis mendeteksi bahasa browser/sistem pada pemuatan pertama dan Anda dapat beralih kapan saat dari **⋯ → Settings**; pilihan diingat. Bahasa kanan-ke-kiri (العربية, עברית, فارسی, اردو) membalikkan seluruh tata letak secara otomatis, dan hanya kamus bahasa aktif yang dimuat — sisanya tidak pernah menyentuh bandwidth Anda.
auto-detects your browser/system language on first load and you can switch any
time from **⋯ → Settings**; the choice is remembered. Right-to-left languages
(العربية, עברית, فارسی, اردو) flip the whole layout automatically, and only the
active language's dictionary is loaded — the rest never touch your bandwidth.

<img src="https://flagcdn.com/24x18/us.png" srcset="https://flagcdn.com/48x36/us.png 2x" width="24" height="18" alt="United States" title="United States"> <img src="https://flagcdn.com/24x18/cn.png" srcset="https://flagcdn.com/48x36/cn.png 2x" width="24" height="18" alt="China" title="China"> <img src="https://flagcdn.com/24x18/es.png" srcset="https://flagcdn.com/48x36/es.png 2x" width="24" height="18" alt="Spain" title="Spain"> <img src="https://flagcdn.com/24x18/fr.png" srcset="https://flagcdn.com/48x36/fr.png 2x" width="24" height="18" alt="France" title="France"> <img src="https://flagcdn.com/24x18/br.png" srcset="https://flagcdn.com/48x36/br.png 2x" width="24" height="18" alt="Brazil" title="Brazil"> <img src="https://flagcdn.com/24x18/it.png" srcset="https://flagcdn.com/48x36/it.png 2x" width="24" height="18" alt="Italy" title="Italy"> <img src="https://flagcdn.com/24x18/in.png" srcset="https://flagcdn.com/48x36/in.png 2x" width="24" height="18" alt="India" title="India"> <img src="https://flagcdn.com/24x18/sa.png" srcset="https://flagcdn.com/48x36/sa.png 2x" width="24" height="18" alt="Saudi Arabia" title="Saudi Arabia"> <img src="https://flagcdn.com/24x18/bd.png" srcset="https://flagcdn.com/48x36/bd.png 2x" width="24" height="18" alt="Bangladesh" title="Bangladesh"> <img src="https://flagcdn.com/24x18/ru.png" srcset="https://flagcdn.com/48x36/ru.png 2x" width="24" height="18" alt="Russia" title="Russia"> <img src="https://flagcdn.com/24x18/pk.png" srcset="https://flagcdn.com/48x36/pk.png 2x" width="24" height="18" alt="Pakistan" title="Pakistan"> <img src="https://flagcdn.com/24x18/id.png" srcset="https://flagcdn.com/48x36/id.png 2x" width="24" height="18" alt="Indonesia" title="Indonesia"> <img src="https://flagcdn.com/24x18/de.png" srcset="https://flagcdn.com/48x36/de.png 2x" width="24" height="18" alt="Germany" title="Germany"> <img src="https://flagcdn.com/24x18/jp.png" srcset="https://flagcdn.com/48x36/jp.png 2x" width="24" height="18" alt="Japan" title="Japan"> <img src="https://flagcdn.com/24x18/ke.png" srcset="https://flagcdn.com/48x36/ke.png 2x" width="24" height="18" alt="Kenya" title="Kenya"> <img src="https://flagcdn.com/24x18/tr.png" srcset="https://flagcdn.com/48x36/tr.png 2x" width="24" height="18" alt="Türkiye" title="Türkiye"> <img src="https://flagcdn.com/24x18/vn.png" srcset="https://flagcdn.com/48x36/vn.png 2x" width="24" height="18" alt="Vietnam" title="Vietnam"> <img src="https://flagcdn.com/24x18/kr.png" srcset="https://flagcdn.com/48x36/kr.png 2x" width="24" height="18" alt="South Korea" title="South Korea"> <img src="https://flagcdn.com/24x18/ir.png" srcset="https://flagcdn.com/48x36/ir.png 2x" width="24" height="18" alt="Iran" title="Iran"> <img src="https://flagcdn.com/24x18/th.png" srcset="https://flagcdn.com/48x36/th.png 2x" width="24" height="18" alt="Thailand" title="Thailand"> <img src="https://flagcdn.com/24x18/pl.png" srcset="https://flagcdn.com/48x36/pl.png 2x" width="24" height="18" alt="Poland" title="Poland"> <img src="https://flagcdn.com/24x18/ua.png" srcset="https://flagcdn.com/48x36/ua.png 2x" width="24" height="18" alt="Ukraine" title="Ukraine"> <img src="https://flagcdn.com/24x18/mm.png" srcset="https://flagcdn.com/48x36/mm.png 2x" width="24" height="18" alt="Myanmar" title="Myanmar"> <img src="https://flagcdn.com/24x18/ro.png" srcset="https://flagcdn.com/48x36/ro.png 2x" width="24" height="18" alt="Romania" title="Romania"> <img src="https://flagcdn.com/24x18/nl.png" srcset="https://flagcdn.com/48x36/nl.png 2x" width="24" height="18" alt="Netherlands" title="Netherlands"> <img src="https://flagcdn.com/24x18/my.png" srcset="https://flagcdn.com/48x36/my.png 2x" width="24" height="18" alt="Malaysia" title="Malaysia"> <img src="https://flagcdn.com/24x18/ph.png" srcset="https://flagcdn.com/48x36/ph.png 2x" width="24" height="18" alt="Philippines" title="Philippines"> <img src="https://flagcdn.com/24x18/ng.png" srcset="https://flagcdn.com/48x36/ng.png 2x" width="24" height="18" alt="Nigeria" title="Nigeria"> <img src="https://flagcdn.com/24x18/et.png" srcset="https://flagcdn.com/48x36/et.png 2x" width="24" height="18" alt="Ethiopia" title="Ethiopia"> <img src="https://flagcdn.com/24x18/uz.png" srcset="https://flagcdn.com/48x36/uz.png 2x" width="24" height="18" alt="Uzbekistan" title="Uzbekistan"> <img src="https://flagcdn.com/24x18/az.png" srcset="https://flagcdn.com/48x36/az.png 2x" width="24" height="18" alt="Azerbaijan" title="Azerbaijan"> <img src="https://flagcdn.com/24x18/lk.png" srcset="https://flagcdn.com/48x36/lk.png 2x" width="24" height="18" alt="Sri Lanka" title="Sri Lanka"> <img src="https://flagcdn.com/24x18/np.png" srcset="https://flagcdn.com/48x36/np.png 2x" width="24" height="18" alt="Nepal" title="Nepal"> <img src="https://flagcdn.com/24x18/kh.png" srcset="https://flagcdn.com/48x36/kh.png 2x" width="24" height="18" alt="Cambodia" title="Cambodia"> <img src="https://flagcdn.com/24x18/gr.png" srcset="https://flagcdn.com/48x36/gr.png 2x" width="24" height="18" alt="Greece" title="Greece"> <img src="https://flagcdn.com/24x18/cz.png" srcset="https://flagcdn.com/48x36/cz.png 2x" width="24" height="18" alt="Czechia" title="Czechia"> <img src="https://flagcdn.com/24x18/hu.png" srcset="https://flagcdn.com/48x36/hu.png 2x" width="24" height="18" alt="Hungary" title="Hungary"> <img src="https://flagcdn.com/24x18/se.png" srcset="https://flagcdn.com/48x36/se.png 2x" width="24" height="18" alt="Sweden" title="Sweden"> <img src="https://flagcdn.com/24x18/il.png" srcset="https://flagcdn.com/48x36/il.png 2x" width="24" height="18" alt="Israel" title="Israel"> <img src="https://flagcdn.com/24x18/dk.png" srcset="https://flagcdn.com/48x36/dk.png 2x" width="24" height="18" alt="Denmark" title="Denmark"> <img src="https://flagcdn.com/24x18/fi.png" srcset="https://flagcdn.com/48x36/fi.png 2x" width="24" height="18" alt="Finland" title="Finland"> <img src="https://flagcdn.com/24x18/no.png" srcset="https://flagcdn.com/48x36/no.png 2x" width="24" height="18" alt="Norway" title="Norway"> <img src="https://flagcdn.com/24x18/sk.png" srcset="https://flagcdn.com/48x36/sk.png 2x" width="24" height="18" alt="Slovakia" title="Slovakia"> <img src="https://flagcdn.com/24x18/bg.png" srcset="https://flagcdn.com/48x36/bg.png 2x" width="24" height="18" alt="Bulgaria" title="Bulgaria"> <img src="https://flagcdn.com/24x18/hr.png" srcset="https://flagcdn.com/48x36/hr.png 2x" width="24" height="18" alt="Croatia" title="Croatia"> <img src="https://flagcdn.com/24x18/rs.png" srcset="https://flagcdn.com/48x36/rs.png 2x" width="24" height="18" alt="Serbia" title="Serbia"> <img src="https://flagcdn.com/24x18/lt.png" srcset="https://flagcdn.com/48x36/lt.png 2x" width="24" height="18" alt="Lithuania" title="Lithuania"> <img src="https://flagcdn.com/24x18/tw.png" srcset="https://flagcdn.com/48x36/tw.png 2x" width="24" height="18" alt="Taiwan" title="Taiwan"> <img src="https://flagcdn.com/24x18/pt.png" srcset="https://flagcdn.com/48x36/pt.png 2x" width="24" height="18" alt="Portugal" title="Portugal"> <img src="https://flagcdn.com/24x18/ge.png" srcset="https://flagcdn.com/48x36/ge.png 2x" width="24" height="18" alt="Georgia" title="Georgia"> <img src="https://flagcdn.com/24x18/kz.png" srcset="https://flagcdn.com/48x36/kz.png 2x" width="24" height="18" alt="Kazakhstan" title="Kazakhstan">

Daftar lengkap lokal ada di
[`client/src/i18n/locale-config.ts`](../../client/src/i18n/locale-config.ts).

Enam lokal asli telah ditinjau manusia; yang lebih baru diterjemahkan secara mesin dan membaik saat penutur asli mengirim koreksi — satu PR string adalah kontribusi pertama yang bagus.
translated and improve as native speakers send corrections — a one-string PR is
a great first contribution.

Terjemahan tinggal di [`client/src/i18n/locales/`](../../client/src/i18n/locales) sebagai file JSON datar. Untuk memperbaiki string, edit nilai dalam file JSON lokal. Untuk tambah bahasa, copy `en.json`, terjemahkan nilai, dan daftarkan lokal di `client/src/i18n/locale-config.ts` (dan `desktop/src/i18n.ts` untuk string tray strings); `npm test` memeriksa setiap lokal untuk key/placeholder parity — PR dipersilakan.
flat JSON files. To fix a string, edit the value in the locale's JSON file. To
add a language, copy `en.json`, translate the values, and register the locale in
`client/src/i18n/locale-config.ts` (and `desktop/src/i18n.ts` for the tray
strings); `npm test` checks every locale for key/placeholder parity — PRs
welcome.

## Premium (katalog live)

Router menjaga katalog model agar tetap segar sendiri: ia menarik katalog yang ditandatangani dari [freellmapi.co](https://freellmapi.co) dua kali sehari dan menerapkan model baru, perubahan kuota, dan perbaikan quirk provider ke DB lokal Anda. Pilihan enable/disable Anda dan provider kustom tidak pernah disentuh, dan setiap unduhan diverifikasi terhadap kunci Ed25519 yang dipin sebelum diterapkan.
from [freellmapi.co](https://freellmapi.co) twice a day and applies new models,
quota changes, and provider quirk fixes to your local DB. Your own
enable/disable choices and custom providers are never touched, and every
download is verified against a pinned Ed25519 key before it is applied.

Katalog saat ini melacak **87 provider**, **736 keluarga model**, **1.313 endpoint provider/model gratis** (1.137 chat, 29 image, 41 audio, 68 embeddings, 19 transkripsi, 6 video, 13 keputusan), dan sekitar **10,1 miliar token per bulan** kapasitas free tier yang terdaftar. Telusuri seluruhnya di **[freellmapi.co/models](https://freellmapi.co/models.html)**.
free provider/model endpoints** (1,137 chat, 29 image, 41 audio, 68 embeddings,
19 transcription, 6 video, 13 decision), and roughly **10.1 billion tokens per
month** of listed free-tier capacity. Browse the full set at
**[freellmapi.co/models](https://freellmapi.co/models.html)**.

Instalasi gratis menarik katalog yang sama yang ditandatangani, tetapi dari snapshot bulanan: model bergabung padanya 30 hari setelah ia mendarat di feed live, jadi build gratis saat ini tertinggal sekitar 303 model. Tidak ada yang kedaluwarsa dan tidak ada yang terkekang — hanya tiba lebih lama.
model joins it 30 days after it lands in the live feed, so the free build
currently sits about 303 models behind. Nothing expires and nothing is
crippled — it just arrives later.

Premium menjaga katalog yang ditandatangani tetap live di setiap router yang Anda jalankan. Ketika provider meluncurkan model gratis yang kuat, secara diam-diam memperketat kuota, atau merusak format wire, router feed live menerima pembaruan hari yang sama kami mengirimkannya.
launches a strong free model, quietly tightens a quota, or breaks a wire format,
live-feed routers receive the update the same day we ship it.

**[Hidupkan di freellmapi.co →](https://freellmapi.co/?utm_source=github&utm_medium=readme&utm_campaign=premium&utm_content=readme_bottom#pricing)**

- $19/tahun atau $49 sekali, seumur hidup. Checkout Stripe; batalkan kapan saja, self-serve.
- Satu kunci `fla_` mencakup setiap router yang Anda jalankan: desktop, homelab, Raspberry Pi.
- Aktifkan di dashboard di bawah **Premium**; batalkan atau kelola penagihan self-serve di [freellmapi.co/manage](https://freellmapi.co/manage).
  self-serve at [freellmapi.co/manage](https://freellmapi.co/manage).
- Router itu sendiri tetap berlisensi MIT dan sepenuhnya gratis, selamanya. Premium hanya feed live, dan itu yang membiayai pengujian model harian dan pemeliharaan katalog yang menjaga katalog tetap bekerja.
  the live feed, and it's what funds the daily model testing and catalog
  maintenance that keeps the catalog working.

Server katalog tidak pernah melihat prompt, completions, atau kunci provider Anda — router tetap sepenuhnya self-hosted baik dengan atau tanpa Premium.
router stays fully self-hosted either way.

## Menggunakan API

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:3001/v1",
    api_key="freellmapi-your-unified-key",
)

response = client.chat.completions.with_raw_response.create(
    model="auto",  # let the router pick; or "auto:fast", "auto:smart", a profile, or a model id
    messages=[{"role": "user", "content": "Summarise the fall of Rome in one sentence."}],
)
completion = response.parse()
print(completion.choices[0].message.content)
print("Routed via:", response.headers.get("x-routed-via"))
```

Streaming, strategi rute `auto:*`, pemanggilan tool, masukan visi, grounding pencarian Google Gemini, embeddings, dan permukaan Anthropic Messages — dengan contoh curl dan Python untuk masing-masing — semuanya ada di **[docs/en/api/01-rest-api.md](../en/api/01-rest-api.md)**. Setiap respons membawa header `X-Routed-Via: <platform>/<model>` sehingga Anda dapat melihat provider yang benar-benar melayani. [@Zcross091](https://github.com/Zcross091) menyumbangkan [perbaikan ikuti-nya 1min.ai](https://github.com/tashfeenahmed/freellmapi/pull/2330) yang dilaporkan oleh [@missh4undler](https://github.com/tashfeenahmed/freellmapi/issues/2315).

## Tangkapan Layar

### Model

Pilih strategi rute dan lihat anggaran token bulanan terisi di seluruh armada penyedia. Setiap model menunjukkan skor keandalan, kecepatan, dan kecerdasan live — urutan di bawah ini adalah cara permintaan diroute saat ini.

![Halaman Model](../../repo-assets/models.png)

### Kunci

Kelola kredensial provider dan ambil kunci API terpadu yang aplikasi Anda gunakan. Setiap kunci menunjukkan titik status dan kapan terakhir kali dicek kesehatannya.

![Halaman Kunci](../../repo-assets/keys.png)

### Playground

Kirim chat completion melalui router dan lihat provider mana yang melayani, dengan ID model dan latensi tercetak langsung di pesan. Lampirkan file dengan tombol, drag-and-drop, atau tempel: gambar (PNG/JPEG/WebP/GIF) diperkecil di browser dan dikirim sebagai bagian konten gambar ke model yang mendukung visi, dan file teks (TXT/MD/CSV/JSON/LOG) disisipkan ke dalam prompt sebagai blok bergantian.

![Halaman Playground](../../repo-assets/playground.png)

### Analitik

Volume permintaan, tingkat keberhasilan, token masuk dan keluar, latensi rata-rata, dan perincian per provider selama jendela 24h / 7d / 30d / 90d.

![Halaman Analitik](../../repo-assets/analytics.png)

## Cara Kerjanya

![Satu permintaan masuk, model gratis terbaik keluar — rantai fallback dengan skor live, cooldown, dan pelacakan kuota](../../repo-assets/router-flow.png)

Satu permintaan masuk, model gratis terbaik keluar: router memilih model prioritas tertinggi dengan kunci sehat yang berada di bawah semua rate limit-nya, mendekripsi kunci di memori, dan memanggil provider — pada 429/5xx ia menunggu kunci tersebut dan mencoba model berikutnya dalam rantai Anda. Penjelasan komponen, internasionalisasi rute, dan detail operasional ada di **[docs/en/architecture/00-high-level-index.md](../en/architecture/00-high-level-index.md)**. [@rome-xi](https://github.com/rome-xi) memperbaiki [cooldown lintas model](https://github.com/tashfeenahmed/freellmapi/pull/2310) setelah [laporan @gladorya](https://github.com/tashfeenahmed/freellmapi/issues/2309).

## FAQ

**Apakah saya membutuhkan kata sandi?** Tidak untuk aplikasi desktop — dashboard masuk sendiri dengan akun lokal tersembunyi, jadi tidak ada yang perlu diatur dan tidak ada yang perlu dilupakan. Buka dari ikon tray → **Open Dashboard**, atau di browser apa pun pada komputer yang sama (misalnya http://127.0.0.1:31415); keduanya masuk sendiri. Perangkat lain yang mencapai aplikasi melalui akses LAN masih melihat formulir masuk. Instalasi server (Docker, one-liner, `npm run dev`) memiliki akun email + kata sandi.

**Saya lupa kata sandi pada instalasi server.** Klik **Forgot password?** di halaman login. Tidak ada email untuk mengirim tautan, jadi kode sekali pakai dicetak ke log server — baca dengan `docker compose logs -f freellmapi` (atau di terminal yang menjalankan server, atau di file log desktop), lalu masukkan pada formulir reset. Kode bertahan 15 menit.

**Di mana log?** Di log kontainer untuk Docker, di terminal untuk run sumber, dan di `<data dir>/logs/freeapi.log` untuk aplikasi desktop — dapat diakses dari menu tray **Open Logs Folder**.

**Bagaimana uninstall?** Hapus aplikasi (Sampah di macOS, *Pengaturan → Aplikasi* di Windows, `docker compose down -v` untuk Docker), lalu hapus direktori data: `%APPDATA%\FreeLLMAPI\`, `~/Library/Application Support/FreeLLMAPI/`, atau `~/.config/FreeLLMAPI/`. Uninstall tidak pernah menyentuh folder tersebut sendiri.

Jawaban lebih panjang, per metode instalasi: **[docs/en/install/01-install.md#faq-passwords-logs-uninstall](../en/install/01-install.md#faq-passwords-logs-uninstall)**.

## Keterbatasan

Menumpuk free tier memiliki kompromi nyata: tidak ada model frontier, latensi bervariasi, tidak ada SLA — dan kecerdasan efektif endpoint menurun di akhir hari saat model utama mencapai cap harian mereka, dan pulih saat cap di-reset. Sebagian besar hitungan harian menggunakan jendela 24 jam bergulir, Google me-reset pada tengah malam Pasifik, dan model yang didatangi oleh error kuota harian eksplisit kembali pada tengah malam UTC berikutnya atau saat Retry-After provider berakhir. Baca daftar jujur di **[docs/en/architecture/00-high-level-index.md#limitations](../en/architecture/00-high-level-index.md#limitations)** sebelum membangun sesuatu yang nyata di atas ini.

## Kontribusi

Kontributor sangat dipersilakan! Lihat [CONTRIBUTING.md](../../CONTRIBUTING.md) untuk loop dev, harapan PR, dan kebijakan kontribusi AI/LLM (versi singkat: dipersilakan, standar kualitas sama dengan PR lainnya). PR pertama yang baik:

- **Tambah provider** — copy `server/src/providers/openai-compat.ts` sebagai templat, wire ke `server/src/providers/index.ts`, tanam modelnya dalam migrasi baru di bawah `server/src/db/migrations/`, tambah uji di `server/src/__tests__/providers/`.
- **Tambah endpoint** — permukaan OpenAI-compatible lainnya (misalnya `/v1/realtime`). Kelas basis provider dapat tumbuh metode baru; adapter menyatakan yang didukungnya.
- **Perbaiki router** — rute sadar biaya (tradeoff termurah-sehat-tercepat), prioritas tertimbang latensi yang lebih baik, regional pinning.
- **Kecantikan dashboard** — grafik di halaman Analitik, UX rotasi kunci, impor massal kunci dari `.env`.
- **Dokumen** — lebih banyak contoh, cuplikan perpustakaan klien untuk Go/Rust/dll., resep deploy untuk Docker atau Fly.

`npm install && npm run dev` mendapatkan Anda server di :3001 dan dashboard di :5173, keduanya dengan HMR. Untuk setup yang dapat diulangi, gunakan `./scripts/dev-bootstrap.sh` di Bash atau `.\scripts\dev-bootstrap.ps1` di PowerShell; masing-masing mempertahankan `.env` yang ada. PR harus menyertakan uji, menjaga suite yang ada tetap hijau (`npm test`), dan cocok dengan default tsconfig yang sudah ada di repo. Alur kerja migrasi database dan loop kontributor lengkap ada di [CONTRIBUTING.md](../../CONTRIBUTING.md).

### Contributors

<a href="https://github.com/moaaz12-web"><img src="https://images.weserv.nl/?url=github.com/moaaz12-web.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@moaaz12-web" /></a>
<a href="https://github.com/AdityaxDeore"><img src="https://images.weserv.nl/?url=github.com/AdityaxDeore.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@AdityaxDeore" /></a>
<a href="https://github.com/lukasulc"><img src="https://images.weserv.nl/?url=github.com/lukasulc.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@lukasulc" /></a>
<a href="https://github.com/VinhPhamAI"><img src="https://images.weserv.nl/?url=github.com/VinhPhamAI.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@VinhPhamAI" /></a>
<a href="https://github.com/deadc"><img src="https://images.weserv.nl/?url=github.com/deadc.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@deadc" /></a>
<a href="https://github.com/zhangyu1324"><img src="https://images.weserv.nl/?url=github.com/zhangyu1324.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@zhangyu1324" /></a>
<a href="https://github.com/kentpan"><img src="https://images.weserv.nl/?url=github.com/kentpan.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@kentpan" /></a>
<a href="https://github.com/stephenzwj"><img src="https://images.weserv.nl/?url=github.com/stephenzwj.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@stephenzwj" /></a>
<a href="https://github.com/chongjiazhen"><img src="https://images.weserv.nl/?url=github.com/chongjiazhen.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@chongjiazhen" /></a>
<a href="https://github.com/vjsai"><img src="https://images.weserv.nl/?url=github.com/vjsai.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@vjsai" /></a>
<a href="https://github.com/long2ice"><img src="https://images.weserv.nl/?url=github.com/long2ice.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@long2ice" /></a>
<a href="https://github.com/sadesguy"><img src="https://images.weserv.nl/?url=github.com/sadesguy.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@sadesguy" /></a>
<a href="https://github.com/hodlmybeer69-bit"><img src="https://images.weserv.nl/?url=github.com/hodlmybeer69-bit.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@hodlmybeer69-bit" /></a>
<a href="https://github.com/phoenixikkifullstack"><img src="https://images.weserv.nl/?url=github.com/phoenixikkifullstack.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@phoenixikkifullstack" /></a>
<a href="https://github.com/jtbrennan-git"><img src="https://images.weserv.nl/?url=github.com/jtbrennan-git.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@jtbrennan-git" /></a>
<a href="https://github.com/praveenkumarpranjal"><img src="https://images.weserv.nl/?url=github.com/praveenkumarpranjal.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@praveenkumarpranjal" /></a>
<a href="https://github.com/nordbyte"><img src="https://images.weserv.nl/?url=github.com/nordbyte.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@nordbyte" /></a>
<a href="https://github.com/mybropro"><img src="https://images.weserv.nl/?url=github.com/mybropro.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@mybropro" /></a>
<a href="https://github.com/danscMax"><img src="https://images.weserv.nl/?url=github.com/danscMax.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@danscMax" /></a>
<a href="https://github.com/jhash"><img src="https://images.weserv.nl/?url=github.com/jhash.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@jhash" /></a>
<a href="https://github.com/JammyJames1234"><img src="https://images.weserv.nl/?url=github.com/JammyJames1234.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@JammyJames1234" /></a>
<a href="https://github.com/coffcoe"><img src="https://images.weserv.nl/?url=github.com/coffcoe.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@coffcoe" /></a>
<a href="https://github.com/Sumit4codes"><img src="https://images.weserv.nl/?url=github.com/Sumit4codes.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Sumit4codes" /></a>
<a href="https://github.com/meliani"><img src="https://images.weserv.nl/?url=github.com/meliani.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@meliani" /></a>
<a href="https://github.com/thedavidweng"><img src="https://images.weserv.nl/?url=github.com/thedavidweng.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@thedavidweng" /></a>
<a href="https://github.com/bharvey42"><img src="https://images.weserv.nl/?url=github.com/bharvey42.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@bharvey42" /></a>
<a href="https://github.com/yuvrxj-afk"><img src="https://images.weserv.nl/?url=github.com/yuvrxj-afk.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@yuvrxj-afk" /></a>
<a href="https://github.com/v0rtex1223"><img src="https://images.weserv.nl/?url=github.com/v0rtex1223.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@v0rtex1223" /></a>
<a href="https://github.com/nicyoong"><img src="https://images.weserv.nl/?url=github.com/nicyoong.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@nicyoong" /></a>
<a href="https://github.com/Aldo-f"><img src="https://images.weserv.nl/?url=github.com/Aldo-f.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Aldo-f" /></a>
<a href="https://github.com/Tazrif-Raim"><img src="https://images.weserv.nl/?url=github.com/Tazrif-Raim.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Tazrif-Raim" /></a>
<a href="https://github.com/m1nuzz"><img src="https://images.weserv.nl/?url=github.com/m1nuzz.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@m1nuzz" /></a>
<a href="https://github.com/suantea"><img src="https://images.weserv.nl/?url=github.com/suantea.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@suantea" /></a>
<a href="https://github.com/OhOkThisIsFine"><img src="https://images.weserv.nl/?url=github.com/OhOkThisIsFine.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@OhOkThisIsFine" /></a>
<a href="https://github.com/LoneRifle"><img src="https://images.weserv.nl/?url=github.com/LoneRifle.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@LoneRifle" /></a>
<a href="https://github.com/ita333"><img src="https://images.weserv.nl/?url=github.com/ita333.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ita333" /></a>
<a href="https://github.com/barbotkonv"><img src="https://images.weserv.nl/?url=github.com/barbotkonv.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@barbotkonv" /></a>
<a href="https://github.com/Naster17"><img src="https://images.weserv.nl/?url=github.com/Naster17.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Naster17" /></a>
<a href="https://github.com/StealthTensor"><img src="https://images.weserv.nl/?url=github.com/StealthTensor.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@StealthTensor" /></a>
<a href="https://github.com/EmranAhmed"><img src="https://images.weserv.nl/?url=github.com/EmranAhmed.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@EmranAhmed" /></a>
<a href="https://github.com/itsfuad"><img src="https://images.weserv.nl/?url=github.com/itsfuad.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@itsfuad" /></a>
<a href="https://github.com/RobinHoodO"><img src="https://images.weserv.nl/?url=github.com/RobinHoodO.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@RobinHoodO" /></a>
<a href="https://github.com/hmm183"><img src="https://images.weserv.nl/?url=github.com/hmm183.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@hmm183" /></a>
<a href="https://github.com/duemilionidieuro-bot"><img src="https://images.weserv.nl/?url=github.com/duemilionidieuro-bot.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@duemilionidieuro-bot" /></a>
<a href="https://github.com/cagedbird043"><img src="https://images.weserv.nl/?url=github.com/cagedbird043.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@cagedbird043" /></a>
<a href="https://github.com/jasnoorgill"><img src="https://images.weserv.nl/?url=github.com/jasnoorgill.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@jasnoorgill" /></a>
<a href="https://github.com/Joey9024"><img src="https://images.weserv.nl/?url=github.com/Joey9024.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Joey9024" /></a>
<a href="https://github.com/AskingConical"><img src="https://images.weserv.nl/?url=github.com/AskingConical.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@AskingConical" /></a>
<a href="https://github.com/ProAlit"><img src="https://images.weserv.nl/?url=github.com/ProAlit.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ProAlit" /></a>
<a href="https://github.com/hjhhoni"><img src="https://images.weserv.nl/?url=github.com/hjhhoni.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@hjhhoni" /></a>
<a href="https://github.com/immanuelsavio"><img src="https://images.weserv.nl/?url=github.com/immanuelsavio.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@immanuelsavio" /></a>
<a href="https://github.com/Slyker"><img src="https://images.weserv.nl/?url=github.com/Slyker.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Slyker" /></a>
<a href="https://github.com/wells1013"><img src="https://images.weserv.nl/?url=github.com/wells1013.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@wells1013" /></a>
<a href="https://github.com/evgkrsk"><img src="https://images.weserv.nl/?url=github.com/evgkrsk.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@evgkrsk" /></a>
<a href="https://github.com/aaronjmars"><img src="https://images.weserv.nl/?url=github.com/aaronjmars.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@aaronjmars" /></a>
<a href="https://github.com/Robs87"><img src="https://images.weserv.nl/?url=github.com/Robs87.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Robs87" /></a>
<a href="https://github.com/dashitongzhi"><img src="https://images.weserv.nl/?url=github.com/dashitongzhi.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@dashitongzhi" /></a>
<a href="https://github.com/QingJ01"><img src="https://images.weserv.nl/?url=github.com/QingJ01.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@QingJ01" /></a>
<a href="https://github.com/3215"><img src="https://images.weserv.nl/?url=github.com/3215.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@3215" /></a>
<a href="https://github.com/saifulaiub123"><img src="https://images.weserv.nl/?url=github.com/saifulaiub123.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@saifulaiub123" /></a>
<a href="https://github.com/PietFourie"><img src="https://images.weserv.nl/?url=github.com/PietFourie.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@PietFourie" /></a>
<a href="https://github.com/mhmdkrmabd"><img src="https://images.weserv.nl/?url=github.com/mhmdkrmabd.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@mhmdkrmabd" /></a>
<a href="https://github.com/DemeulemeesterxMaxime"><img src="https://images.weserv.nl/?url=github.com/DemeulemeesterxMaxime.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@DemeulemeesterxMaxime" /></a>
<a href="https://github.com/HoodBlah"><img src="https://images.weserv.nl/?url=github.com/HoodBlah.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@HoodBlah" /></a>
<a href="https://github.com/SeanPedersen"><img src="https://images.weserv.nl/?url=github.com/SeanPedersen.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@SeanPedersen" /></a>
<a href="https://github.com/andersmmg"><img src="https://images.weserv.nl/?url=github.com/andersmmg.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@andersmmg" /></a>
<a href="https://github.com/chirag127"><img src="https://images.weserv.nl/?url=github.com/chirag127.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@chirag127" /></a>
<a href="https://github.com/allababbot"><img src="https://images.weserv.nl/?url=github.com/allababbot.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@allababbot" /></a>
<a href="https://github.com/johan-droid"><img src="https://images.weserv.nl/?url=github.com/johan-droid.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@johan-droid" /></a>
<a href="https://github.com/redenfire"><img src="https://images.weserv.nl/?url=github.com/redenfire.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@redenfire" /></a>
<a href="https://github.com/itzpingcat"><img src="https://images.weserv.nl/?url=github.com/itzpingcat.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@itzpingcat" /></a>
<a href="https://github.com/kairwang01"><img src="https://images.weserv.nl/?url=github.com/kairwang01.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@kairwang01" /></a>
<a href="https://github.com/gongjurenzhangwei"><img src="https://images.weserv.nl/?url=github.com/gongjurenzhangwei.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@gongjurenzhangwei" /></a>
<a href="https://github.com/jsonring"><img src="https://images.weserv.nl/?url=github.com/jsonring.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@jsonring" /></a>
<a href="https://github.com/1029734570"><img src="https://images.weserv.nl/?url=github.com/1029734570.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@1029734570" /></a>
<a href="https://github.com/86TheCactus"><img src="https://images.weserv.nl/?url=github.com/86TheCactus.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@86TheCactus" /></a>
<a href="https://github.com/AmiroKD"><img src="https://images.weserv.nl/?url=github.com/AmiroKD.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@AmiroKD" /></a>
<a href="https://github.com/ecryptomillionaire-dev"><img src="https://images.weserv.nl/?url=github.com/ecryptomillionaire-dev.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ecryptomillionaire-dev" /></a>
<a href="https://github.com/4riful"><img src="https://images.weserv.nl/?url=github.com/4riful.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@4riful" /></a>
<a href="https://github.com/fix2015"><img src="https://images.weserv.nl/?url=github.com/fix2015.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@fix2015" /></a>
<a href="https://github.com/iisyw"><img src="https://images.weserv.nl/?url=github.com/iisyw.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@iisyw" /></a>
<a href="https://github.com/xsfhacg"><img src="https://images.weserv.nl/?url=github.com/xsfhacg.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@xsfhacg" /></a>
<a href="https://github.com/noobix"><img src="https://images.weserv.nl/?url=github.com/noobix.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@noobix" /></a>
<a href="https://github.com/nandukmelath"><img src="https://images.weserv.nl/?url=github.com/nandukmelath.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@nandukmelath" /></a>
<a href="https://github.com/NirvanaCh7"><img src="https://images.weserv.nl/?url=github.com/NirvanaCh7.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@NirvanaCh7" /></a>
<a href="https://github.com/Mohamed3nan"><img src="https://images.weserv.nl/?url=github.com/Mohamed3nan.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Mohamed3nan" /></a>
<a href="https://github.com/Arman-Espiar"><img src="https://images.weserv.nl/?url=github.com/Arman-Espiar.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Arman-Espiar" /></a>
<a href="https://github.com/MetaMysteries8"><img src="https://images.weserv.nl/?url=github.com/MetaMysteries8.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@MetaMysteries8" /></a>
<a href="https://github.com/lujun880726"><img src="https://images.weserv.nl/?url=github.com/lujun880726.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@lujun880726" /></a>
<a href="https://github.com/qq97693453"><img src="https://images.weserv.nl/?url=github.com/qq97693453.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@qq97693453" /></a>
<a href="https://github.com/emv33"><img src="https://images.weserv.nl/?url=github.com/emv33.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@emv33" /></a>
<a href="https://github.com/ousamabenyounes"><img src="https://images.weserv.nl/?url=github.com/ousamabenyounes.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ousamabenyounes" /></a>
<a href="https://github.com/yfdyh000"><img src="https://images.weserv.nl/?url=github.com/yfdyh000.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@yfdyh000" /></a>
<a href="https://github.com/s-uryansh"><img src="https://images.weserv.nl/?url=github.com/s-uryansh.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@s-uryansh" /></a>
<a href="https://github.com/arsalanyavari"><img src="https://images.weserv.nl/?url=github.com/arsalanyavari.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@arsalanyavari" /></a>
<a href="https://github.com/RoboMWM"><img src="https://images.weserv.nl/?url=github.com/RoboMWM.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@RoboMWM" /></a>
<a href="https://github.com/gaurang-py"><img src="https://images.weserv.nl/?url=github.com/gaurang-py.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@gaurang-py" /></a>
<a href="https://github.com/ddy4633"><img src="https://images.weserv.nl/?url=github.com/ddy4633.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ddy4633" /></a>
<a href="https://github.com/UrbsKali"><img src="https://images.weserv.nl/?url=github.com/UrbsKali.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@UrbsKali" /></a>
<a href="https://github.com/hb-0"><img src="https://images.weserv.nl/?url=github.com/hb-0.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@hb-0" /></a>
<a href="https://github.com/xyblue135"><img src="https://images.weserv.nl/?url=github.com/xyblue135.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@xyblue135" /></a>
<a href="https://github.com/Icesenator"><img src="https://images.weserv.nl/?url=github.com/Icesenator.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Icesenator" /></a>
<a href="https://github.com/ZER0-auto"><img src="https://images.weserv.nl/?url=github.com/ZER0-auto.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ZER0-auto" /></a>
<a href="https://github.com/tashdroid"><img src="https://images.weserv.nl/?url=github.com/tashdroid.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@tashdroid" /></a>
<a href="https://github.com/Patrickleondev"><img src="https://images.weserv.nl/?url=github.com/Patrickleondev.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Patrickleondev" /></a>
<a href="https://github.com/hiiamwaffledev"><img src="https://images.weserv.nl/?url=github.com/hiiamwaffledev.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@hiiamwaffledev" /></a>
<a href="https://github.com/w0fv1"><img src="https://images.weserv.nl/?url=github.com/w0fv1.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@w0fv1" /></a>
<a href="https://github.com/oppih"><img src="https://images.weserv.nl/?url=github.com/oppih.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@oppih" /></a>
<a href="https://github.com/n3dhir"><img src="https://images.weserv.nl/?url=github.com/n3dhir.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@n3dhir" /></a>
<a href="https://github.com/ksp2000"><img src="https://images.weserv.nl/?url=github.com/ksp2000.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ksp2000" /></a>
<a href="https://github.com/quabynahdavis"><img src="https://images.weserv.nl/?url=github.com/quabynahdavis.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@quabynahdavis" /></a>
<a href="https://github.com/qinghuanandejiangshi"><img src="https://images.weserv.nl/?url=github.com/qinghuanandejiangshi.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@qinghuanandejiangshi" /></a>
<a href="https://github.com/qatcod"><img src="https://images.weserv.nl/?url=github.com/qatcod.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@qatcod" /></a>
<a href="https://github.com/CooperSheroy"><img src="https://images.weserv.nl/?url=github.com/CooperSheroy.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@CooperSheroy" /></a>
<a href="https://github.com/shahidbeig-a11y"><img src="https://images.weserv.nl/?url=github.com/shahidbeig-a11y.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@shahidbeig-a11y" /></a>
<a href="https://github.com/Kaban15"><img src="https://images.weserv.nl/?url=github.com/Kaban15.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Kaban15" /></a>
<a href="https://github.com/efcunha"><img src="https://images.weserv.nl/?url=github.com/efcunha.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@efcunha" /></a>
<a href="https://github.com/sukaimi"><img src="https://images.weserv.nl/?url=github.com/sukaimi.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@sukaimi" /></a>
<a href="https://github.com/rome-xi"><img src="https://images.weserv.nl/?url=github.com/rome-xi.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@rome-xi" /></a>
<a href="https://github.com/bsi-bcp"><img src="https://images.weserv.nl/?url=github.com/bsi-bcp.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@bsi-bcp" /></a>
<a href="https://github.com/rodion-gudz"><img src="https://images.weserv.nl/?url=github.com/rodion-gudz.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@rodion-gudz" /></a>
<a href="https://github.com/bjornmage"><img src="https://images.weserv.nl/?url=github.com/bjornmage.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@bjornmage" /></a>
<a href="https://github.com/kenanlabs"><img src="https://images.weserv.nl/?url=github.com/kenanlabs.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@kenanlabs" /></a>
<a href="https://github.com/xzyj50609"><img src="https://images.weserv.nl/?url=github.com/xzyj50609.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@xzyj50609" /></a>
<a href="https://github.com/Ahmedtahoon2"><img src="https://images.weserv.nl/?url=github.com/Ahmedtahoon2.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Ahmedtahoon2" /></a>
<a href="https://github.com/Inference1"><img src="https://images.weserv.nl/?url=github.com/Inference1.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Inference1" /></a>
<a href="https://github.com/yzhkali"><img src="https://images.weserv.nl/?url=github.com/yzhkali.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@yzhkali" /></a>
<a href="https://github.com/levonk"><img src="https://images.weserv.nl/?url=github.com/levonk.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@levonk" /></a>
<a href="https://github.com/tripstar6000"><img src="https://images.weserv.nl/?url=github.com/tripstar6000.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@tripstar6000" /></a>
<a href="https://github.com/alkank"><img src="https://images.weserv.nl/?url=github.com/alkank.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@alkank" /></a>
<a href="https://github.com/Yi-111-a"><img src="https://images.weserv.nl/?url=github.com/Yi-111-a.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Yi-111-a" /></a>
<a href="https://github.com/The88788"><img src="https://images.weserv.nl/?url=github.com/The88788.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@The88788" /></a>
<a href="https://github.com/ac1982"><img src="https://images.weserv.nl/?url=github.com/ac1982.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ac1982" /></a>
<a href="https://github.com/agammann"><img src="https://images.weserv.nl/?url=github.com/agammann.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@agammann" /></a>
<a href="https://github.com/Claven07"><img src="https://images.weserv.nl/?url=github.com/Claven07.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Claven07" /></a>
<a href="https://github.com/AymenJeddou"><img src="https://images.weserv.nl/?url=github.com/AymenJeddou.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@AymenJeddou" /></a>
<a href="https://github.com/Thibaultjaigu"><img src="https://images.weserv.nl/?url=github.com/Thibaultjaigu.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Thibaultjaigu" /></a>
<a href="https://github.com/silvertakana"><img src="https://images.weserv.nl/?url=github.com/silvertakana.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@silvertakana" /></a>
<a href="https://github.com/sidhunt"><img src="https://images.weserv.nl/?url=github.com/sidhunt.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@sidhunt" /></a>
<a href="https://github.com/rubicon"><img src="https://images.weserv.nl/?url=github.com/rubicon.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@rubicon" /></a>
<a href="https://github.com/JoAdo07"><img src="https://images.weserv.nl/?url=github.com/JoAdo07.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@JoAdo07" /></a>
<a href="https://github.com/igormutton"><img src="https://images.weserv.nl/?url=github.com/igormutton.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@igormutton" /></a>
<a href="https://github.com/georgeatparallel"><img src="https://images.weserv.nl/?url=github.com/georgeatparallel.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@georgeatparallel" /></a>
<a href="https://github.com/BNTiyan"><img src="https://images.weserv.nl/?url=github.com/BNTiyan.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@BNTiyan" /></a>
<a href="https://github.com/ChaosCom"><img src="https://images.weserv.nl/?url=github.com/ChaosCom.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ChaosCom" /></a>
<a href="https://github.com/Alexis12119"><img src="https://images.weserv.nl/?url=github.com/Alexis12119.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Alexis12119" /></a>
<a href="https://github.com/kevin9327"><img src="https://images.weserv.nl/?url=github.com/kevin9327.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@kevin9327" /></a>
<a href="https://github.com/ilya-bogin-keenable"><img src="https://images.weserv.nl/?url=github.com/ilya-bogin-keenable.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ilya-bogin-keenable" /></a>
<a href="https://github.com/harsHdokyc"><img src="https://images.weserv.nl/?url=github.com/harsHdokyc.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@harsHdokyc" /></a>
<a href="https://github.com/ALANDVO"><img src="https://images.weserv.nl/?url=github.com/ALANDVO.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ALANDVO" /></a>
<a href="https://github.com/HyperionBurn"><img src="https://images.weserv.nl/?url=github.com/HyperionBurn.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@HyperionBurn" /></a>
<a href="https://github.com/emirhantasli"><img src="https://images.weserv.nl/?url=github.com/emirhantasli.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@emirhantasli" /></a>
<a href="https://github.com/jayhemnani9910"><img src="https://images.weserv.nl/?url=github.com/jayhemnani9910.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@jayhemnani9910" /></a>
<a href="https://github.com/ignamiranda"><img src="https://images.weserv.nl/?url=github.com/ignamiranda.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ignamiranda" /></a>
<a href="https://github.com/MoriDanWork"><img src="https://images.weserv.nl/?url=github.com/MoriDanWork.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@MoriDanWork" /></a>
<a href="https://github.com/suvshox-oss"><img src="https://images.weserv.nl/?url=github.com/suvshox-oss.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@suvshox-oss" /></a>
<a href="https://github.com/Swidan0"><img src="https://images.weserv.nl/?url=github.com/Swidan0.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Swidan0" /></a>
<a href="https://github.com/w21180239"><img src="https://images.weserv.nl/?url=github.com/w21180239.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@w21180239" /></a>
<a href="https://github.com/kjgggggg"><img src="https://images.weserv.nl/?url=github.com/kjgggggg.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@kjgggggg" /></a>
<a href="https://github.com/TheoCui-Saulcy"><img src="https://images.weserv.nl/?url=github.com/TheoCui-Saulcy.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@TheoCui-Saulcy" /></a>
<a href="https://github.com/MatthewRobertDunn"><img src="https://images.weserv.nl/?url=github.com/MatthewRobertDunn.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@MatthewRobertDunn" /></a>
<a href="https://github.com/nk-batman21"><img src="https://images.weserv.nl/?url=github.com/nk-batman21.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@nk-batman21" /></a>
<a href="https://github.com/PowerTokens"><img src="https://images.weserv.nl/?url=github.com/PowerTokens.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@PowerTokens" /></a>
<a href="https://github.com/navzo"><img src="https://images.weserv.nl/?url=github.com/navzo.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@navzo" /></a>
<a href="https://github.com/motasimfuad"><img src="https://images.weserv.nl/?url=github.com/motasimfuad.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@motasimfuad" /></a>
<a href="https://github.com/thedevil11255"><img src="https://images.weserv.nl/?url=github.com/thedevil11255.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@thedevil11255" /></a>
<a href="https://github.com/kvianAR"><img src="https://images.weserv.nl/?url=github.com/kvianAR.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@kvianAR" /></a>
<a href="https://github.com/TanmayShah29"><img src="https://images.weserv.nl/?url=github.com/TanmayShah29.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@TanmayShah29" /></a>
<a href="https://github.com/heydryft"><img src="https://images.weserv.nl/?url=github.com/heydryft.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@heydryft" /></a>
<a href="https://github.com/leucds2018-hub"><img src="https://images.weserv.nl/?url=github.com/leucds2018-hub.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@leucds2018-hub" /></a>
<a href="https://github.com/zhangkom"><img src="https://images.weserv.nl/?url=github.com/zhangkom.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@zhangkom" /></a>
<a href="https://github.com/noahkhomer18"><img src="https://images.weserv.nl/?url=github.com/noahkhomer18.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@noahkhomer18" /></a>
<a href="https://github.com/mentallyunstable-lab"><img src="https://images.weserv.nl/?url=github.com/mentallyunstable-lab.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@mentallyunstable-lab" /></a>
<a href="https://github.com/indraoverflow"><img src="https://images.weserv.nl/?url=github.com/indraoverflow.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@indraoverflow" /></a>
<a href="https://github.com/KHKRUTIK"><img src="https://images.weserv.nl/?url=github.com/KHKRUTIK.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@KHKRUTIK" /></a>
<a href="https://github.com/lxymvl"><img src="https://images.weserv.nl/?url=github.com/lxymvl.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@lxymvl" /></a>
<a href="https://github.com/tevasas"><img src="https://images.weserv.nl/?url=github.com/tevasas.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@tevasas" /></a>
<a href="https://github.com/FabioLeitao"><img src="https://images.weserv.nl/?url=github.com/FabioLeitao.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@FabioLeitao" /></a>
<a href="https://github.com/dirtious15"><img src="https://images.weserv.nl/?url=github.com/dirtious15.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@dirtious15" /></a>
<a href="https://github.com/eltociear"><img src="https://images.weserv.nl/?url=github.com/eltociear.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@eltociear" /></a>
<a href="https://github.com/Aniketchavan7"><img src="https://images.weserv.nl/?url=github.com/Aniketchavan7.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Aniketchavan7" /></a>
<a href="https://github.com/flipcyde101"><img src="https://images.weserv.nl/?url=github.com/flipcyde101.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@flipcyde101" /></a>
<a href="https://github.com/FNICKE"><img src="https://images.weserv.nl/?url=github.com/FNICKE.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@FNICKE" /></a>
<a href="https://github.com/georgehadji"><img src="https://images.weserv.nl/?url=github.com/georgehadji.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@georgehadji" /></a>
<a href="https://github.com/MuhammadAhmadRaza087"><img src="https://images.weserv.nl/?url=github.com/MuhammadAhmadRaza087.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@MuhammadAhmadRaza087" /></a>
<a href="https://github.com/prascli"><img src="https://images.weserv.nl/?url=github.com/prascli.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@prascli" /></a>
<a href="https://github.com/SASU004"><img src="https://images.weserv.nl/?url=github.com/SASU004.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@SASU004" /></a>
<a href="https://github.com/SHMOUKE"><img src="https://images.weserv.nl/?url=github.com/SHMOUKE.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@SHMOUKE" /></a>
<a href="https://github.com/Tushar49"><img src="https://images.weserv.nl/?url=github.com/Tushar49.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Tushar49" /></a>
<a href="https://github.com/Volko61"><img src="https://images.weserv.nl/?url=github.com/Volko61.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Volko61" /></a>
<a href="https://github.com/mamehi"><img src="https://images.weserv.nl/?url=github.com/mamehi.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@mamehi" /></a>
<a href="https://github.com/chuenchen309"><img src="https://images.weserv.nl/?url=github.com/chuenchen309.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@chuenchen309" /></a>
<a href="https://github.com/ixABK"><img src="https://images.weserv.nl/?url=github.com/ixABK.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@ixABK" /></a>
<a href="https://github.com/zhangsheng377"><img src="https://images.weserv.nl/?url=github.com/zhangsheng377.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@zhangsheng377" /></a>
<a href="https://github.com/bogda23"><img src="https://images.weserv.nl/?url=github.com/bogda23.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@bogda23" /></a>
<a href="https://github.com/clauwebmartins"><img src="https://images.weserv.nl/?url=github.com/clauwebmartins.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@clauwebmartins" /></a>
<a href="https://github.com/iamraydoan"><img src="https://images.weserv.nl/?url=github.com/iamraydoan.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@iamraydoan" /></a>
<a href="https://github.com/OSBLACK"><img src="https://images.weserv.nl/?url=github.com/OSBLACK.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@OSBLACK" /></a>
<a href="https://github.com/xFleepyx"><img src="https://images.weserv.nl/?url=github.com/xFleepyx.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@xFleepyx" /></a>
<a href="https://github.com/aka-khannaji"><img src="https://images.weserv.nl/?url=github.com/aka-khannaji.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@aka-khannaji" /></a>
<a href="https://github.com/Cadenadb"><img src="https://images.weserv.nl/?url=github.com/Cadenadb.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Cadenadb" /></a>
<a href="https://github.com/rahulpandharkar"><img src="https://images.weserv.nl/?url=github.com/rahulpandharkar.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@rahulpandharkar" /></a>
<a href="https://github.com/yalongwastaken"><img src="https://images.weserv.nl/?url=github.com/yalongwastaken.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@yalongwastaken" /></a>
<a href="https://github.com/VictorVow"><img src="https://images.weserv.nl/?url=github.com/VictorVow.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@VictorVow" /></a>
<a href="https://github.com/Muriloapv"><img src="https://images.weserv.nl/?url=github.com/Muriloapv.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Muriloapv" /></a>
<a href="https://github.com/szbsi"><img src="https://images.weserv.nl/?url=github.com/szbsi.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@szbsi" /></a>
<a href="https://github.com/tayyabimam1"><img src="https://images.weserv.nl/?url=github.com/tayyabimam1.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@tayyabimam1" /></a>
<a href="https://github.com/RATHOD077"><img src="https://images.weserv.nl/?url=github.com/RATHOD077.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@RATHOD077" /></a>
<a href="https://github.com/gladorya"><img src="https://images.weserv.nl/?url=github.com/gladorya.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@gladorya" /></a>
<a href="https://github.com/jcole666"><img src="https://images.weserv.nl/?url=github.com/jcole666.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@jcole666" /></a>
<a href="https://github.com/Zcross091"><img src="https://images.weserv.nl/?url=github.com/Zcross091.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Zcross091" /></a>
<a href="https://github.com/Keayoub"><img src="https://images.weserv.nl/?url=github.com/Keayoub.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Keayoub" /></a>
<a href="https://github.com/bishal7448"><img src="https://images.weserv.nl/?url=github.com/bishal7448.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@bishal7448" /></a>
<a href="https://github.com/Goldloli"><img src="https://images.weserv.nl/?url=github.com/Goldloli.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Goldloli" /></a>
<a href="https://github.com/IamPiligrim"><img src="https://images.weserv.nl/?url=github.com/IamPiligrim.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@IamPiligrim" /></a>
<a href="https://github.com/dung997tb"><img src="https://images.weserv.nl/?url=github.com/dung997tb.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@dung997tb" /></a>
<a href="https://github.com/abdallahabdelkeremtmst565-hub"><img src="https://images.weserv.nl/?url=github.com/abdallahabdelkeremtmst565-hub.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@abdallahabdelkeremtmst565-hub" /></a>
<a href="https://github.com/jchodev"><img src="https://images.weserv.nl/?url=github.com/jchodev.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@jchodev" /></a>
<a href="https://github.com/Battlelamb"><img src="https://images.weserv.nl/?url=github.com/Battlelamb.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Battlelamb" /></a>
<a href="https://github.com/nurlanmnn"><img src="https://images.weserv.nl/?url=github.com/nurlanmnn.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@nurlanmnn" /></a>
<a href="https://github.com/yug2814"><img src="https://images.weserv.nl/?url=github.com/yug2814.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@yug2814" /></a>
<a href="https://github.com/tycebot"><img src="https://images.weserv.nl/?url=github.com/tycebot.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@tycebot" /></a>
<a href="https://github.com/imssurya"><img src="https://images.weserv.nl/?url=github.com/imssurya.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@imssurya" /></a>
<a href="https://github.com/TheLearnerAllTime002"><img src="https://images.weserv.nl/?url=github.com/TheLearnerAllTime002.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@TheLearnerAllTime002" /></a>
<a href="https://github.com/kwy404"><img src="https://images.weserv.nl/?url=github.com/kwy404.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@kwy404" /></a>
<a href="https://github.com/mugursan"><img src="https://images.weserv.nl/?url=github.com/mugursan.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@mugursan" /></a>
<a href="https://github.com/HazemKhaled"><img src="https://images.weserv.nl/?url=github.com/HazemKhaled.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@HazemKhaled" /></a>
<a href="https://github.com/lesbekm"><img src="https://images.weserv.nl/?url=github.com/lesbekm.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@lesbekm" /></a>
<a href="https://github.com/JVM87"><img src="https://images.weserv.nl/?url=github.com/JVM87.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@JVM87" /></a>
<a href="https://github.com/myagizmaktav"><img src="https://images.weserv.nl/?url=github.com/myagizmaktav.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@myagizmaktav" /></a>
<a href="https://github.com/mohammedayaan0510"><img src="https://images.weserv.nl/?url=github.com/mohammedayaan0510.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@mohammedayaan0510" /></a>
<a href="https://github.com/knownasnaffy"><img src="https://images.weserv.nl/?url=github.com/knownasnaffy.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@knownasnaffy" /></a>
<a href="https://github.com/kasajian"><img src="https://images.weserv.nl/?url=github.com/kasajian.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@kasajian" /></a>
<a href="https://github.com/NoorAbdullah02"><img src="https://images.weserv.nl/?url=github.com/NoorAbdullah02.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@NoorAbdullah02" /></a>
<a href="https://github.com/eltonaguiar"><img src="https://images.weserv.nl/?url=github.com/eltonaguiar.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@eltonaguiar" /></a>
<a href="https://github.com/casarod5"><img src="https://images.weserv.nl/?url=github.com/casarod5.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@casarod5" /></a>
<a href="https://github.com/alchemist-sourav"><img src="https://images.weserv.nl/?url=github.com/alchemist-sourav.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@alchemist-sourav" /></a>
<a href="https://github.com/morahimian10-hue"><img src="https://images.weserv.nl/?url=github.com/morahimian10-hue.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@morahimian10-hue" /></a>
<a href="https://github.com/mohdaffan01"><img src="https://images.weserv.nl/?url=github.com/mohdaffan01.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@mohdaffan01" /></a>
<a href="https://github.com/tm-droid"><img src="https://images.weserv.nl/?url=github.com/tm-droid.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@tm-droid" /></a>
<a href="https://github.com/zhengqiuyang"><img src="https://images.weserv.nl/?url=github.com/zhengqiuyang.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@zhengqiuyang" /></a>
<a href="https://github.com/Fesshompa"><img src="https://images.weserv.nl/?url=github.com/Fesshompa.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Fesshompa" /></a>
<a href="https://github.com/Musaab1103"><img src="https://images.weserv.nl/?url=github.com/Musaab1103.png&w=40&h=40&fit=cover&mask=circle" width="40" alt="@Musaab1103" /></a>

## Penafian

**Proyek ini untuk eksperimen dan pembelajaran pribadi, bukan produksi.** Free tier ada sehingga pengembang dapat membuat prototipe terhadapnya; mereka bukan substrat inferensi yang stabil dan didukung dan tidak boleh diperlakukan seperti itu. Jika Anda membangun sesuatu yang nyata di atas FreeLLMAPI, ganti ke API berbayar sebelum Anda ship. Hubungan Anda dengan setiap penyedia upstream diatur oleh persyaratan yang Anda terima saat membuat akun — ketentuan tersebut tetap berlaku ketika lalu lintas di-proksi melalui proyek ini, dan Anda bertanggung jawab untuk mematuhi.

Bagaimana setiap provider melihat proxy single-user pribadi — ditinjau satu per satu pada Mei 2026 — ada di [docs/en/architecture/00-high-level-index.md#terms-of-service-review](../en/architecture/00-high-level-index.md#terms-of-service-review).

## Lisensi

[MIT](../../LICENSE)

