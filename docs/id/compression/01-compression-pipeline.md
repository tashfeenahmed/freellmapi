[English](../../en/compression/01-compression-pipeline.md) · **Bahasa Indonesia**

# Kompresi prompt

[← Back to README](../README.md) · [Documentation index](../README.md) · [API reference](../api/01-rest-api.md)

Sesi agen koding yang panjang mengirim ulang prompt sistem, bacaan file, output perintah, dan definisi tool secara berulang. FreeLLMAPI dapat mengecilkan konteks permintaan itu sebelum pencarian cache, penganggaran token, dan penjadwalan, sehingga router melihat estimasi yang sudah lebih kecil dan lebih banyak model konteks kecil tetap layak dipilih. Respons provider tidak pernah ditulis ulang.

Pipeline yang sama berjalan di Chat Completions, Responses, Messages Anthropic, dan penghitungan token Anthropic. Kompresi **nonaktif secara default**.

## Aktifkan

Pilih mode di dashboard **Settings → Prompt compression**, atau bootstrap mode dengan:

```env
FREELLMAPI_COMPRESSION=lossless
```

Setelah pengaturan disimpan di dashboard, nilai tersimpan mengalahkan nilai lingkungan.

| Mode | Apa yang berjalan |
| --- | --- |
| `off` | Tidak ada penulisan ulang permintaan. Ini sakelar induk; header permintaan tidak bisa mengaktifkannya. |
| `lossless` | Deduplikasi blok berulang, higiene spasi, dan encoding tabel JSON homogen yang bisa dibalik. |
| `standard` | Engine lossless plus filter output tool yang sadar perintah dan penggantian bacaan file yang sudah kedaluwarsa. |
| `aggressive` | Engine standard plus kondensasi turn lama, filtering relevansi leksikal, dan target token hard opsional. |

Dashboard juga mengontrol setiap engine secara independen, pemicu otomatis berbasis token perkiraan, ukuran target, pembekuan prefix stabil, dan apakah filter di dalam repository dipercayai.

## Kontrol per permintaan

Kirim salah satu nilai ini dengan `X-FreeLLM-Compress`:

```text
off | on | lossless | standard | aggressive
```

Header dapat mematikan kompresi atau menurunkan mode yang dikonfigurasi operator, tetapi tidak dapat menaikkannya. `on` menggunakan mode yang dikonfigurasi. Respons melaporkan mode efektif dan penghematan perkiraan:

```text
X-FreeLLM-Compress: standard; saved~=1840
```

Penghematan memakai akuntansi perkiraan `chars / 4` yang sama seperti routing, karena itu header sengaja memakai `~=`.

## Kompresi adaptif

Bila `autoTriggerEstTokens` dikonfigurasi dan permintaan tanpa kompresi melewati estimasi itu, pipeline dapat memakai engine aggressive meski mode konfigurasi normal lebih rendah. Pipeline berhenti begitu `targetTokens` tercapai. Header permintaan yang eksplisit tetap menang bila ia menurunkan mode yang diizinkan.

## Fidelitas dan keamanan cache

Pipeline bersifat fail-open. Setiap engine dijalankan secara independen, dan keluarganya dibuang bila membesarkan permintaan, melempar pengecualian, atau gagal gate fidelitas. Gate mensyaratkan:

> **Catatan performa (cf0c216):** Pemeriksaan span yang dilindungi sekarang keluar lebih awal bila span
> sudah diketahui dipertahankan, menghindari kerja berulang di jalur hot path per baris.

- semua literal numerik dan hunk diff yang berbeda harus bertahan;
- setiap kendali eksplisit, instruksi keamanan, dan baris error harus bertahan;
- minimal 90% kunci JSON harus bertahan;
- minimal 95% span terlindungi lainnya harus bertahan;
- envelope tool-call dan tool-result harus tetap valid.

Span terlindungi mencakup fence kode, URL, jalur file, stack trace, kendali eksplisit, baris error, pasangan kunci/nilai, dan metadata tool terstruktur.

Prefix sistem stabil yang berulang dibekukan setelah muncul ketiga kalinya. Prefix `cache_control` Anthropic dibatasi pada penulisan ulang lossless. Konfigurasi kompresi termasuk dalam fingerprint cache respons, sehingga permintaan yang dikompresi berbeda tidak bisa berbagi entri cache basi.

## Filter output tool

Filter bawaan memahami output umum dari Git, manajer paket, runner tes, build, Docker, alat pencarian, JSON, dan stack trace. Filter dapat menghapus urutan escape ANSI, mengecilkan bagian berulang, mempertahankan baris yang cocok, dan menyimpan konteks head/tail yang berguna di bawah batas karakter dan baris. Output error diperlakukan secara konservatif.

Definisi filter JSON tambahan dapat dimuat dari:

- `~/.freellmapi/filters/*.json` untuk filter milik pengguna;
- `.freellmapi/filters.json` di proyek, hanya bila **Trust project filter files** sudah diaktifkan.

Filter proyek nonaktif secara default karena repository bisa tidak dipercaya.

## Batas desain

Jalur bawaan bersifat deterministik, sinkron, minim dependensi, dan netral terhadap provider. Jalur ini tidak memanggil model lain, tidak memakai model pemangkas token yang dipelajari, tidak menulis ulang gambar, dan tidak mengeluarkan blok kompresi opak yang khas provider. Pendekatan tersebut bisa berguna bila provider upstream yang kompatibel atau runtime agen memiliki state konteks, tetapi menerjemahkannya diam-diam antar-provider akan melemahkan jaminan fail-open dan fidelitas router ini.

## API setting, preview, dan statistik

Klien admin terautentikasi dapat memakai:

- `GET /api/settings/compression` — membaca konfigurasi efektif.
- `PUT /api/settings/compression` — mengubah mode, engine, batas, dan kendali kepercayaan.
- `POST /api/compression/preview` — memeriksa output terkompresi dan hasil per engine tanpa mengubah statistik live.
- `GET /api/compression/stats` — membaca agregat berkala dan penghematan per engine serta pembuangan yang gagal gate fidelitas.

Klien MCP dapat membaca agregat live yang sama dengan tool `compression_stats`. Statistik hanya berisi hitungan, waktu, dan penghematan perkiraan; tubuh permintaan tidak pernah disimpan.
