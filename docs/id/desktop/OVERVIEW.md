[English](../en/desktop/OVERVIEW.md) · **Bahasa Indonesia**

# Domain Desktop — Ringkasan & Indeks file

## Cakupan

Domain ini mendokumentasikan aplikasi desktop FreeLLMAPI — utilitas menu-bar Electron yang ringan (`desktop/`) yang mengemas seluruh router dan dasbor ke satu proses lokal. Aplikasi ini tidak punya `stdout` terpasang saat diluncurkan dari Finder/Explorer, jadi baris operasional (termasuk kode reset password sekali pakai) akan hilang; ia menetapkan server ke port loopback hasil pemindaian, membuat pengguna mesin tersembunyi (`desktop@localhost`) untuk dasbor, dan mengekspos plumbing tray, popover, dan pembaruan yang tidak ada di alur Docker atau Node biasa.

Sumber otoritatif: [`desktop/package.json`](../../../desktop/package.json) (versi `0.16.62`, `electron@38.8.6`, `better-sqlite3@12.10.0`, skrip), [`desktop/electron-builder.yml`](../../../desktop/electron-builder.yml) (AppId `com.freellmapi.desktop`, penyedia publish `github:tashfeenahmed/freellmapi`, `asar` + `client-dist` extraResources, target penandatanganan per-OS), [`desktop/src/logger.ts`](../../../desktop/src/logger.ts) (tee file di `<userData>/logs/freeapi.log`, rotasi 1 MB, pembungkus sinkron jangan-mematikan), [`desktop/src/server-host.ts`](../../../desktop/src/server-host.ts) (satu-satunya modul yang diizinkan mengimpor `server/src/*`, `startServer`/`ensureSessionToken`/`listenWithScan`, kesetaraan boot dengan `server/src/index.ts` yang di-cross-check oleh `__tests__/server-host-boot.test.ts`), [`desktop/src/main.ts`](../../../desktop/src/main.ts) (kunci instans tunggal, `userData` dibekukan ke `<appData>/FreeLLMAPI`, urutan `installFileLogger`, pemantulan tema/locale, toggle LAN, `FREEAPI_SHOT`), [`desktop/src/config.ts`](../../../desktop/src/config.ts), [`desktop/src/tray.ts`](../../../desktop/src/tray.ts), [`desktop/src/window.ts`](../../../desktop/src/window.ts), [`desktop/src/popover.ts`](../../../desktop/src/popover.ts), [`desktop/scripts/bundle-server.mjs`](../../../desktop/scripts/bundle-server.mjs) (esbuild `define` untuk `FREELLMAPI_COMMIT_SHA` + `FREELLMAPI_INSTALL_METHOD`), dan [`desktop/scripts/refresh-mac-update-metadata.mjs`](../../../desktop/scripts/refresh-mac-update-metadata.mjs) (re-stamp DMG setelah penilaian).

Dari sudut pandang pengguna untuk instalasi — quick start, Docker vs dev lokal vs desktop, lokasi data, dan FAQ — lihat [Install & deploy](../install/01-install.md). Untuk jalur gambar/Compose, lihat [deployment/](../deployment/OVERVIEW.md). Untuk penampil log dasbor yang dikonsumsi embedder desktop, lihat [logs/](../logs/OVERVIEW.md) dan catatan internal di [architecture/06-observability.md](../architecture/06-observability.md).

## Indeks file

| File | Deskripsi |
| --- | --- |
| [01-desktop-app.md](01-desktop-app.md) | Bentuk aplikasi Electron: manifest paket, pipeline build (`bundle:server` → `build:main`/`build:preload` → `stage:client` → `electron-builder`), tata letak runtime (`<userData>/freeapi.db`, `config.json`, `client-dist` di `extraResources`), urutan boot tertanam `server-host` dan penjaga kesetaraannya, penyaaran proses utama (instans tunggal, override `userData`, tema/locale, tray/popover/dasbor, toggle LAN, capture `FREEAPI_SHOT`), chrome jendela, dan target pengemasan/penandatanganan per-OS. |
| [02-logging-and-updates.md](02-logging-and-updates.md) | Logging berkas dan pengiriman pembaruan: mengapa `freeapi.log` ada (#824 kisah reset password), `logger.ts` `FileSink` + rotasi + `installFileLogger`/`openLogsFolder`/`openBackupsFolder`, urutan di bawah tap redaksi (satu-satunya aliran log dasbor di desktop, #993), penemuan melalui tray, dan permukaan pembaruan (`electron-builder` `publish` + `latest.yml`, `FREELLMAPI_COMMIT_SHA` `define` yang dipetakan ke `process.env`, `FREEAPI_VERSION` dari `app.getVersion()`, pemeriksa dalam dasbor #635/#703, penandatanganan/notarisasi macOS #373/#1035, re-stamping DMG setelah penilaian tiket, dan mengapa build tanpa tanda tangan tidak dapat pembaruan otomatis via `Squirrel.Mac`). |
| [CHANGELOG.md](CHANGELOG.md) | Riwayat revisi dokumen untuk domain ini, dipopulasi dari commit yang relevan desktop. |

## Fakta cepat

| Aspek | Nilai |
| --- | --- |
| Package | `freellmapi-desktop` `0.16.62` di [`desktop/package.json`](../../../desktop/package.json) |
| Entry | `build/main.mjs` (`type: module`, Electron `38.8.6`) |
| DB + config | `<userData>/freeapi.db` + `<userData>/config.json` (`~/Library/Application Support/FreeLLMAPI` di macOS, `%APPDATA%/FreeLLMAPI` di Windows) |
| Log file | `<userData>/logs/freeapi.log` (1 MB, dirotasi ke `freeapi.log.1`, tee sinkron — [`desktop/src/logger.ts`](../../../desktop/src/logger.ts)) |
| Backups | `<userData>/backups` (tray → Open Backups Folder; server menulis via `services/backups.ts`) |
| Port default | `31415` di `127.0.0.1`; memindai `+50` saat konflik, disimpan di `config.json`; `lanAccess` → `0.0.0.0` (restart diperlukan) |
| Klien bundle | `Resources/client-dist` (terpaket) atau `client/dist` dari monorepo saat dev (override `FREEAPI_REPO`) |
| Identitas build | `bundle-server.mjs` `define: { 'process.env.FREELLMAPI_COMMIT_SHA', 'process.env.FREELLMAPI_INSTALL_METHOD' }` dicetak dari `GITHUB_SHA` (40-hex), dipetakan ke `process.env` live di `server-host.ts` sehingga `routes/update.ts` dapat resolusi dengan benar |
| Target terpaket | mac `dmg` + `zip` `arm64` dan `x64` (ditandatangani, notarisasi, dilubrikasi), win `nsis` + `zip` `x64` (+ `appx` `.msix` untuk Microsoft Store), linux `AppImage`+`deb`+`tar.xz`+`rpm` `x64` (+ `rpm` sejak #981 `d8fae97`) |

## Terkait

- [Desktop README](../../../desktop/README.md) — prasyarat, `npm run desktop:dist`/`desktop:dev`, catatan rebuild native.
- [Install & deploy](../install/01-install.md) — kolom desktop di samping Docker/dev lokal, tabel lokasi data, uninstall/FAQ.
- [Deployment](../deployment/OVERVIEW.md) — operasi gambar/Compose Docker (bentuk instalasi lain).
- [Logs viewer](../logs/01-server-logs-viewer.md) dan [Observability](../architecture/06-observability.md) — API polling dan internal penyimpanan yang dikonsumsi tap log desktop.
- [Providers](../providers/OVERVIEW.md) — apa yang sebenarnya di-proxy router tertanam setelah berjalan.

## Navigasi

- ← [Root dokumentasi](../README.md)
- ↑ [Indeks dokumentasi](../OVERVIEW.md)