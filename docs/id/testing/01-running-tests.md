[English](../en/testing/01-running-tests.md) · **Bahasa Indonesia**

# Menjalankan uji

## Rantai root

`npm test` di root repo menjalankan, berurutan ([package.json](../../../package.json)):

| Langkah | Perintah | Cakupan |
| --- | --- | --- |
| `test:bootstrap` | `node --test scripts/dev-bootstrap.test.mjs` | Skrip bootstrap pengembangan. |
| `test:hooks` | `node --test .claude/hooks/contributing-check.test.mjs` | Logika hook kontribusi. |
| server | `npm run test -w server` | Suite Vitest (lihat [02-server-suite.md](02-server-suite.md)). |
| cli | `npm run test -w cli` | Uji Setup-CLI (tools, penggabungan file konfigurasi, index). |
| client | `npm run test -w client --if-present` | Suite Vitest client plus cek parity i18n. |

Aplikasi desktop punya suite Vitest sendiri di bawah `desktop/src/__tests__/` tetapi bukan bagian dari rantai root; jalankannya dengan `npm --prefix desktop test`.

## Perintah per-workspace

### Server (`server/package.json`)

```
npm run test -w server            # vitest run --pool=forks --fileParallelism=false
npm run test:watch -w server      # watch mode
npm run test:migrations -w server # migration roundtrip only
```

`test:migrations` menargetkan tepat satu file — [`src/__tests__/db/migrate/roundtrip.test.ts`](../../../server/src/__tests__/db/migrate/roundtrip.test.ts) — dan memutar ulang setiap migrasi yang direkam naik lalu turun untuk membuktikan roundtrip. Jalankan setelah menyentuh apa pun di bawah `src/db/migrate/`.

File uji baru yang ditambahkan pada batch Agustus 2026 dan memperluas cakupan:
- `src/__tests__/routes/logs.test.ts` — persistensi dan API viewer log server
- `src/__tests__/routes/custom-transcription.test.ts` — registrasi model STT kustom dan pemakaian transkripsi
- `src/__tests__/lib/provider-identity.test.ts` — klasifikasi identitas endpoint kustom (#889)

### Client (`client/package.json`)

```
npm run test -w client            # vitest run && npm run check:i18n
npm run check:i18n -w client      # scripts/check-i18n.mjs
```

`check:i18n` memverifikasi setiap file locale untuk parity key/placeholder; terjemahan yang hilang atau rusak placeholder gagal suite, bukan sekadar build.

### Lainnya

`npm run build` juga harus lolos — CI membangun semua workspace setelah tes, sehingga error tipe muncul di sana bahkan ketika unit tes tetap hijau.

## Ringkasan CI

[`.github/workflows/ci.yml`](../../../.github/workflows/ci.yml) berjalan di `ubuntu-24.04`, pada push dan PR yang menargetkan `main`, sebagai satu job `test` di atas matriks Node **20, 22, 24, dan 26**, dalam rentang engine yang didukung (`>=20.18`). Node 20 adalah baseline yang secara historis menangkap crash yang disembunyikan Node lokal yang lebih baru; 22 adalah LTS yang paling banyak dijalankan kontributor; 24 adalah apa yang dikirimkan gambar Docker; 26 adalah garis LTS aktif. Langkahnya, berurutan:

1. checkout + setup-node (dengan cache npm)
2. `npm ci`
3. **Cek roundtrip migrasi**: `npm run test:migrations` (sebelum suite utama, sehingga drift skema gagal cepat)
4. `npm test` (rantai root di atas)
5. `npm run lint` (server dan cli)
6. `npm run build`

`fail-fast: false` mencegah kegagalan satu versi Node menyembunyikan hasil versi lainnya.
