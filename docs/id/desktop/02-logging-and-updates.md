[English](../en/desktop/02-logging-and-updates.md) · **Bahasa Indonesia**

# Logging dan pembaruan — desktop

## Mengapa `freeapi.log` ada (#824)

Server tertanam mencetak output operasional ke `console` — termasuk kode reset password sekali pakai yang dicetak oleh `POST /api/auth/forgot-password` dan tidak pernah ditampilkan oleh hal lain. Operator server membacanya dari `docker logs` atau terminal. Aplikasi Electron yang diluncurkan dari Finder/Explorer tidak punya `stdout` terpasang, jadi kode itu tak terbaca dan alur reset tidak bisa pernah selesai. Karena itu `desktop/src/logger.ts` menduplikasi `console` ke `<userData>/logs/freeapi.log` (90aaa5b).

## `logger.ts` — `FileSink` + rotasi

- `LOG_NAME=freeapi.log`, `PREVIOUS_NAME=freeapi.log.1`, `MAX_LOG_BYTES=1 MB` (`desktop/src/logger.ts:18-21`). Dua file, masing-masing 1 MB — riwayat cukup untuk reset atau boot bermasalah, kecil sehingga disk tidak menyadarinya.
- `createFileSink(dir, maxBytes=1M)` — menambahkan ke `freeapi.log`, memutar ke `freeapi.log.1` begitu melewati `maxBytes` (putar *sebelum* penulisan yang akan melewati batas, never on empty file). `fs.writeSync` sinkron sehingga kode yang dicetak sebentar sebelum app keluar sudah ada di disk. Setiap panggilan filesystem dibungkus — logging tidak pernah mematikan app.
- `installFileLogger(dir=logsDir())` — membungkus `console.log/info/warn/error`, menambahkan awalan `ISO timestamp [level]`, meneruskan ke console asli *dan* `sink.write`. Idempoten (flag `installed`). `process.on('exit', () => sink.close())`. Satu-satunya aliran log dasbor di desktop adalah tap ini (#993 koordinasi dengan `server/src/lib/server-logs.ts` — ring memori server + `warn`/`error` yang tersimpan di DB).
- `openLogsFolder()` / `openBackupsFolder()` — `fs.mkdirSync(..., { recursive: true })` lalu `shell.openPath`; buat direktori dulu agar reveal berfungsi bahkan sebelum apa pun ditulis. Tray → “Open Logs Folder” / “Open Backups Folder”.

```ts
// Ordering matters — install before any server console output
import { installFileLogger } from './logger.js';
installFileLogger(); // before createApp / server boot
```

## Penemuan melalui tray

Menu tray mengekspos kedua folder; `openBackupsFolder` menamai ke `<userData>/backups` (tempat `server/src/services/backups.ts` `dataDir()` menulis dump). Panel Backups dasbor menampilkan path relatif terhadap direktori itu.

## Pengiriman pembaruan

### Publish Electron-builder

`desktop/electron-builder.yml` `publish: { provider: github, owner: tashfeenahmed, repo: freellmapi }` — artefak (`dmg`, `nsis`, `zip`, `AppImage`, `deb`, `tar.xz`, `rpm`) diunggah pada `desktop-release.yml` (glob `*.rpm` sejak d8fae97). `latest.yml` / `latest-mac.yml` dihasilkan per kanal.

### Identitas build

`scripts/bundle-server.mjs` `define: { 'process.env.FREELLMAPI_COMMIT_SHA': JSON.stringify(GITHUB_SHA), 'process.env.FREELLMAPI_INSTALL_METHOD': '\"desktop\"' }` — SHA 40-hex dicetak saat build, dipetakan ke `process.env` live di `server-host.ts` sehingga `server/src/routes/update.ts` dapat membandingkan commit yang berjalan dengan `GET /api/update` yang tersedia. `FREEAPI_VERSION` dari `app.getVersion()` (`0.16.62`). Kedua nilai `define` kosong saat `GITHUB_SHA` bukan SHA 40-hex (build lokal).

### Pemeriksa di dalam dasbor

Dialog pembaruan dasbor meminta `GET /api/update/check` (pemeriksa #635/#703) pada instalasi Docker dan sumber. Di aplikasi desktop dialog dipicu oleh updater di dalam aplikasi alih-alih (`desktop/src/updater.ts`, `electron-updater`): cek, unduh, lalu **Restart to update**, dengan backup database sebelum instalasinya. Hanya instalasi NSIS, `.app` mac yang tidak berjalan dari DMG, dan AppImage yang memperbarui di dalam aplikasi (`update-support.ts`). Instalasi Microsoft Store (MSIX) tidak pernah memperbarui diri sendiri: Store mengirim setiap pembaruan, dan dialog serta tray menunjuk ke halaman Store.

### Penandatanganan/notarisasi macOS

Ditandatangani + di-notarize via `electron-builder` (`#373`/`#1035`): rahasia `CSC_*`, `APPLE_ID` di `desktop-release.yml`. Re-stamp DMG setelah penilaian tiket via `scripts/refresh-mac-update-metadata.mjs` (nilai `sha512` pada `latest-mac.yml` harus cocok dengan DMG yang telah dilubrikasi, bukan yang sebelum). Linux `rpm` di samping `deb` sejak `d8fae97`.

### Mengapa build tanpa tanda tangan tidak dapat pembaruan otomatis

`Squirrel.Mac` memverifikasi signature kode sebelum menerapkan pembaruan. `dmg` tanpa tanda tangan (build lokal `npm run dist` tanpa sertifikat) menghasilkan aplikasi valid tetapi tidak ada feed pembaruan valid — auto-updater akan mengunduh `latest-mac.yml` lalu menolak menerapkannya. Unduhan manual diperlukan.

## Terkait

- [Desktop app](01-desktop-app.md) — manifest paket, pipeline build, tata letak runtime.
- [Logs viewer](../logs/01-server-logs-viewer.md) — API polling yang dikonsumsi tap desktop.
- [Observability](../architecture/06-observability.md) — internal penyimpanan server (ring + DB).