[English](../en/desktop/01-desktop-app.md) · **Bahasa Indonesia**

# Aplikasi desktop

## Manifest paket

`desktop/package.json` `freellmapi-desktop@0.16.62` — Electron `38.8.6`, `better-sqlite3@12.10.0`, `electron-builder@25.1.8`, `esbuild@0.24.0`. Entry `build/main.mjs` (`type: module`). AppId `com.freellmapi.desktop`, publish `github:tashfeenahmed/freellmapi` (`desktop/electron-builder.yml`). `asar` + `client-dist` di `extraResources`; target penandatanganan per-OS (mac `dmg`+`zip` `arm64`+`x64` ditandatangani/notarisasi/dilubrikasi via `refresh-mac-update-metadata.mjs`, win `nsis`+`zip` `x64` (plus `appx` `.msix` untuk Microsoft Store, hanya dibangun oleh `dist:store`), linux `AppImage`+`deb`+`tar.xz`+`rpm` `x64` sejak #981 `d8fae97`).

## Pipeline build

```
bundle:server → build:main / build:preload → stage:client → electron-builder
```

- `scripts/bundle-server.mjs` esbuild `define: { 'process.env.FREELLMAPI_COMMIT_SHA', 'process.env.FREELLMAPI_INSTALL_METHOD' }` dari `GITHUB_SHA` (40-hex); dipetakan ke `process.env` live di `server-host.ts` sehingga `routes/update.ts` dapat resolusi.
- `scripts/bundle-main.mjs` mengbundel `src/main.ts` ke `build/main.mjs` (`platform: node`, `format: esm`, eksternal `electron`, `electron-updater`, `./server.mjs`); `build:preload` mengbundel `preload.ts`/`preload-popover.ts` ke `build/*.cjs`.
- `scripts/stage-client.mjs` menyalin `client/dist` → `desktop/client-dist`, yang `extraResources` kirimkan sebagai `Resources/client-dist` di aplikasi terpaket. Jalankan dev (`npm run dev`) melayani `client/dist` langsung dari repo; `FREEAPI_REPO` menimpa path repo.

## Tata letak runtime

| Jalan | Catatan |
| --- | --- |
| `<userData>/freeapi.db` | Database SQLite (`freeapi.db` + WAL/`-shm`), skema sama dengan Docker/Node |
| `<userData>/config.json` | Port (`31415` default), `lanAccess`, tema/locale |
| `<userData>/logs/freeapi.log` | 1 MB + rotasi `freeapi.log.1` (`desktop/src/logger.ts`) |
| `<userData>/backups` | Dump server (`services/backups.ts` `dataDir()`) |
| `Resources/client-dist` | Klien terpaket; dev: `client/dist` via `FREEAPI_REPO` |

`~/Library/Application Support/FreeLLMAPI` (macOS), `%APPDATA%/FreeLLMAPI` (Windows), `~/.config/FreeLLMAPI` (Linux).

## Server-host tertanam

`desktop/src/server-host.ts` adalah modul **satu-satunya** yang diizinkan mengimpor `server/src/*` (komentar header-nya). Ia mengbundel server via `bundle-server.mjs` dan mengekspor singleton DB (`getDb`, `getUnifiedApiKey`) untuk menghindari salinan kedua di bundle utama.

Urutan boot mencerminkan `server/src/index.ts` langkah demi langkah (`#949`); `__tests__/server-host-boot.test.ts` mencocokkan daftar tersebut sehingga langkah baru yang ditambahkan ke `index.ts` gagal tes desktop alih-alih diam-diam tidak pernah berjalan (bagaimana `startBackupScheduler` terlewat):

`installLogRedaction` → `installProcessSafetyNet` → `initDb` → `cleanupExpiredCooldowns` → `restoreProxySettings` → `trustSystemCertificates` → `loadCacheFromDb` → `createApp` → `listenWithScan` (port `31415`, mencoba 50 port dari sana bila konflik; `main.ts` menyimpan port ke `config.json`) → `startHealthChecker` → `startCatalogSync` → `startCooldownProbe` → `startModelProbe` → `startBackupScheduler` → `startCustomModelSync` → `startBuiltinModelDiscovery` → `startRetentionSweep` → `startWakeDetect` (yang memanggil `flushProxyCache`/`checkAllKeys` saat wake). `main.ts` memanggil `ensureSessionToken` terpisah.

Sengaja TIDAK dicerminkan: `restoreDbBackupIfNeeded`/`startDbBackupPump` (`FREEAPI_DB_BACKUP_*` hanya env, app terpaket tidak mewarisi env shell).

`listenWithScan` mengikat `127.0.0.1` secara default; `lanAccess` → `0.0.0.0` (restart diperlukan).

## Penyaaran proses utama (`desktop/src/main.ts`)

- Kunci instans tunggal (`app.requestSingleInstanceLock`); peluncuran kedua fokus ke jendela yang ada.
- `userData` dibekukan ke `<appData>/FreeLLMAPI` (`app.setPath`); `FREEAPI_REPO` hanya menimpa root repo untuk path klien dev.
- Urutan `installFileLogger` — harus dijalankan sebelum setiap `console.log` yang akan dipancarkan server.
- Pemantulan tema/locale dari sistem.
- Mode capture `FREEAPI_SHOT` untuk tangkapan layar.

## Tray / popover / jendela

- `desktop/src/tray.ts` — ikon menu-bar; item menu `Running on <addr>`, `Open Dashboard`, `Show Compact Panel` (Windows dan Linux), `Allow LAN access (0.0.0.0)`, `Show in Dock`, `Open Logs Folder` / `Open Backups Folder` (`logger.ts:openLogsFolder`/`openBackupsFolder` via `shell.openPath`), `Check for Updates…` (atau `Restart to Update (v<version>)`), `Quit FreeLLMAPI`. Klik kiri membuka popover (dasbor di Windows).
- `desktop/src/popover.ts` — jendela popover untuk akses cepat.
- `desktop/src/window.ts` — chrome BrowserWindow utama.

## Terkait

- [Logging and updates](02-logging-and-updates.md) — rotasi `freeapi.log`, pengiriman pembaruan, penandatanganan.
- [Install & deploy](../install/01-install.md) — desktop vs Docker vs dev lokal.
- [Logs viewer](../logs/01-server-logs-viewer.md) — API polling yang dikonsumsi tap log desktop.