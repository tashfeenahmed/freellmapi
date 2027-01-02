[English](../en/logs/01-server-logs-viewer.md) · **Bahasa Indonesia**

# Penampil Log Server

Dasbor menyertakan penampil **Server Logs** live (dapat diakses dari menu navigasi Analytics) yang menampilkan baris diagnostik yang sama yang dicetak server ke stdout — keputusan routing, pemeriksaan kesehatan pemasok, cooldowns kunci, kehabisan kuota, gerbang fidelitas kompresi, dan setiap peristiwa level `warn`/`error` — tanpa memerlukan SSH atau akses log kontainer.

> **Internal implementasi:** path ingest, metadata `providerLog` terstruktur, preload boot, skema `server_logs` / `requests` / `request_attempts`, dan logger berkas desktop (`freeapi.log`) dibahas di [Observability deep-dive](../architecture/06-observability.md). Panduan ini mencakup dasbor yang dilihat operator, API polling, dan implementasi klien.

---

## Penyimpanan dua lapis

Penyimpan log menggunakan **satu ruang id di dua lapis**:

| Lapis | Kapasitas | Level | Persistensi | Tujuan |
| --- | --- | --- | --- | --- |
| **Ring buffer** | 1.000 entri (terbaru) | `trace`, `debug`, `info`, `warn`, `error` | Hanya di memori | Tail live untuk dasbor polling; bertahan saat filter berubah, bukan saat restart. |
| Tabel **`server_logs`** | Dapat dikonfigurasi (`SERVER_LOGS_MAX_ROWS`, default 50.000) | Hanya `warn`, `error` | SQLite (bertahan restart) | Riwayat tahan untuk peringatan/error yang paling penting. |

- **Id diberikan penyimpan**, bukan SQLite. Penghitung disemulai dari `MAX(id)` saat inisialisasi sehingga id terus naik antar-restart. Tab dasbor yang memegang kursor `sinceId` tidak pernah melihatnya bergerak ke belakang.
- Saat startup penyimpan **memuat ulang sampai 200 baris tersimpan terbaru** (terbaru dulu) ke ring agar dasbor menampilkan peringatan yang mendahului restart, bukan panel kosong.
- Penangkapan terjadi **di dalam wrapper redaksi** (`lib/log-redaction.ts`). Ada tepat satu patch console di proses; ia redact lebih dulu, lalu penyimpan hanya pernah melihat bentuk hasil redaksi. Rahasia tidak pernah masuk ke ring atau database.
- Baris yang cocok dengan `GET|HEAD /api/(logs|ping)` difilter saat ingest untuk mencegah buffer yang memakan diri sendiri (endpoint polling sebaliknya akan menjadi yang paling berisik di log).

---

## Kontrak API

Semua endpoint dipasang di bawah `/api/logs` di belakang gerbang sesi dasbor
(kunci `/v1` terpadu membuka permintaan inferensi, **tidak pernah** yang ini — baris
ini menyebut pemasok, model, id kunci, dan alasan kegagalan).

### `GET /api/logs` — endpoint polling

Paginasi berbasis kursor yang dibangun untuk dasbor yang mempoll setiap beberapa detik.

| Parameter kueri | Tipe | Deskripsi |
| --- | --- | --- |
| `sinceId` | `integer` (opsional) | Kembalikan entri **lebih baru** dari id ini. Lewati untuk entri `limit` terbaru (default 200). Kursor yang dikembalikan sebagai `nextId` adalah id tertinggi penyimpan, bukan id tertinggi yang dikembalikan — jadi poll yang kecocokannya semuanya difilter tetap maju kursor alih-alih memindai ulang ekor yang sama tanpa henti. |
| `levels` | `csv` (opsional) | Filter level dipisah koma: `trace,debug,info,warn,error`. Level tak dikenal menghasilkan `400`. |
| `q` | `string` (opsional) | Pencarian teks yang tidak peka huruf besar/kecil di `message`, `provider`, `source`, `event`. |
| `provider` | `string` (opsional) | Filter nama pemasok yang persis (mis. `openai`, `anthropic`). |
| `event` | `string` (opsional) | Filter nama peristiwa terstruktur yang persis (mis. `key_invalid`, `key_budget_threshold`). Dapat dikombinasikan dengan `provider`. |
| `limit` | `integer` (opsional) | Dibatasi ke `[1, 500]`, default `200`. |

**Respons:**

```json
{
  "entries": [
    {
      "id": 12345,
      "ts": "2026-08-23T14:32:11.123Z",
      "level": "warn",
      "source": "CooldownProbe",
      "provider": "openai",
      "model": "gpt-4o",
      "event": "cooldown_triggered",
      "requestId": "req_abc123",
      "message": "[CooldownProbe] openai:gpt-4o key #3 entered 45s cooldown (rate limit)"
    }
  ],
  "nextId": 12345,
  "counts": { "debug": 12, "info": 145, "warn": 8, "error": 2 }
}
```

- `trace` digabung ke `debug` pada jumlah (dasbor menampilkan empat badge).
- Array `entries` adalah **terlama → terbaru** dalam halaman yang dikembalikan.
- Penelepon yang sudah menyusul (`sinceId >= lastId`) mendapat `entries: []` dengan biaya satu perbandingan integer.

### `POST /api/logs/clear` — bersihkan kedua lapis

Mengosongkan ring buffer **dan** memotong tabel `server_logs`. Penghitung id **tidak** direset — tab dasbor yang memegang kursor akan sebaliknya diberikan id yang sudah dilihatnya.

```json
{ "ok": true }
```

---

## Variabel lingkungan

| Variabel | Default | Deskripsi |
| --- | --- | --- |
| `SERVER_LOGS_RETENTION_DAYS` | `7` | Baris yang lebih tua dari banyak hari ini dihapus pada pass prune berikutnya. `0` menonaktifkan batas usia. |
| `SERVER_LOGS_MAX_ROWS` | `50000` | Batas baris pada tabel `server_logs`. Saat terlampaui, baris tertua dihapus pada pass prune berikutnya, bukan saat insert. `0` menonaktifkan batas. |

Pass prune (`pruneServerLogs` di `server/src/services/request-retention.ts`) dijalankan setelah permintaan ditulis ke analitik permintaan (`server/src/lib/request-log.ts`) dan juga pada timer 5 menit (`startRetentionSweep`), paling banyak sekali setiap 60 detik. Server yang tidak menerima permintaan tetap memangkas `server_logs`. Sebagai penjaga terhadap badai log, maksimal 50 baris warn/error per detik ditulis ke tabel. Kedua nilai dibaca dari lingkungan pada setiap pass prune; perubahan di `.env` berlaku setelah restart.

---

## Integrasi redaksi

Penyimpanan adalah **tap di dalam `lib/log-redaction.ts`**, bukan wrapper console kedua. Alurnya:

1. Kode aplikasi memanggil `console.log` / `providerLog()` / dll.
2. Wrapper redaksi menangkap, menyapu rahasia (kunci API, token Bearer, token URL, dll.), dan mengirimkan baris bersih ke stdout **asli**.
3. Wrapper **lalu** memanggil `recordConsoleLine()` / penyimpan menerima teks yang sudah diredaksi.
4. `providerLog()` (dipakai untuk peristiwa operasional terstruktur) men-redaksi pesannya sendiri sebelum merekam, lalu mencerminkan ke console yang dibungkus — idempoten di bawah pass kedua.

Hasil: **rahasia tidak pernah masuk ring buffer atau database**, dan operator melihat baris yang sama persis di dasbor seperti yang akan mereka lihat di terminal.

---

## Catatan implementasi klien (`client/src/pages/LogsPage.tsx`)

- **Interval polling:** 3 detik (`LOG_POLL_MS`), ditangguhkan saat tab di-background (`refetchIntervalInBackground: false`).
- **Perubahan filter** (checkbox level, dropdown pemasok, kotak pencarian) mereset stream: buffer dibersihkan, kursor di-null, kunci kueri baru → halaman 200 terbaru yang segar.
- **Debounce pencarian:** 300 ms (`SEARCH_DEBOUNCE_MS`).
- **Ikut ekor tampilan:** Tampilan otomatis menggulir hanya saat pengguna berada di dasar (dalam 40 px). Gulir ke atas melepaskan; pil "Jump to latest" muncul saat baris baru datang sementara terlepas.
- **Buffer entri:** Dibatasi 2.000 entri (`LOG_BUFFER_LIMIT`) di state komponen; yang tertua dihapus saat halaman baru datang.
- **Baris yang bisa diperluas:** Pesan panjang (> 400 karakter, `LOG_MESSAGE_CLAMP`) dibatasi dengan toggle "Show more/less".
- **Badge level:** Berwarna menurut keparitas (error=red, warn=amber, info=blue, debug=muted) dengan jumlah live dari payload `counts`.
- **Dropdown pemasok:** Diisi secara dinamis dari field `provider` entri yang terlihat di stream saat ini.
- **Dropdown peristiwa:** Keterangan akumulasi-seperti-stream yang sama seperti dropdown pemasok, dibangun dari field `event` — jalur cepat ke peristiwa operasional terstruktur (ambang ambang kuota, pembatalan kunci, pemulihan cooldown) tanpa mengetik string persis ke teks bebas.
- **Tombol clear:** Tindakan yang dikonfirmasi memanggil `POST /api/logs/clear`, lalu menginvalidasi cache kueri dan mereset state lokal.

---

## Navigasi

Halaman Logs ditautkan dari menu navigasi **Analytics** (`analyticsItems` di `client/src/App.tsx`). Ia berdampingan dengan grafik analitik sebagai pendamping diagnostik: grafik menampilkan *apa* yang terjadi (volume permintaan, latensi, error); log menunjukkan *mengapa*.