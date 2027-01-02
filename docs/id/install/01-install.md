[English](../en/install/01-install.md) · **Bahasa Indonesia**

# Instal & deploy

[← Kembali ke README](../README.md) · [Indeks dokumentasi](../README.md)

Semua tentang menjalankan FreeLLMAPI: satu baris, Docker Compose, pengembangan lokal, konfigurasi deklaratif, build produksi, aplikasi desktop, tempat data Anda hidup, dan cara mereset kata sandi, membaca log, atau meng-uninstall.

## Memulai cepat (satu baris)

Docker diperlukan — menyiapkan `~/freellmapi`, menghasilkan kunci enkripsi, menarik gambar, dan memulai kontainer:

```bash
curl -fsSL https://freellmapi.co/install.sh | bash
```

Lebih suka membaca sebelum mencantumkan ke bash? [Skripnya di sini](https://freellmapi.co/install.sh). Menjalankannya lagi aman: `.env` Anda (dan kunci enkripsi) dipertahankan dan kontainer diperbarui ke `:latest`. Timpa default dengan variabel env `FREELLMAPI_DIR`, `PORT`, atau `HOST_BIND`.

Di Windows, jalur termudah adalah aplikasi desktop dari **[Microsoft Store](https://apps.microsoft.com/detail/9PBN6G8K2B7F)** (ditandatangani, sehingga Smart App Control mengizinkannya, dan diperbarui oleh Store), atau installer **`.exe` yang belum ditandatangani** [dari Releases](https://github.com/tashfeenahmed/freellmapi/releases/latest) ([di bawah](#aplikasi-desktop)); langkah Docker bekerja di WSL atau shell bash apa pun.

Di Android, lihat panduan instalasi [Termux](02-android-termux.md) eksperimental. Ini menggunakan driver SQLite bawaan Node dan tidak memerlukan Android NDK.

Buka http://localhost:3001, tambahkan kunci pemasok Anda di halaman **Keys**, susun ulang **Fallback Chain** sesuai keinginan, dan ambil kunci API terpadu Anda dari header halaman **Keys**. Kunci terpadu inilah yang Anda arahkan ke SDK OpenAI Anda.

Instalasi Anda memperbarui diri sendiri dari feed katalog yang ditandatangani. Katalog lengkap saat ini dicantumkan di [freellmapi.co/models](https://freellmapi.co/models.html).

## Docker Compose

Menjalankan API dan dasbor bersama di port 3001 dan menyimpan SQLite di volume bernama.

**Prasyarat:** Docker, Docker Compose, OpenSSL.

*Komputer macOS / Linux (Bash):*
```bash
git clone https://github.com/tashfeenahmed/freellmapi.git
cd freellmapi

# Generate an encryption key for at-rest key storage
ENCRYPTION_KEY="$(openssl rand -hex 32)"
printf "ENCRYPTION_KEY=%s\nPORT=3001\n" "$ENCRYPTION_KEY" > .env

docker compose up -d
```

*Windows (PowerShell):*
```powershell
git clone https://github.com/tashfeenahmed/freellmapi.git
cd freellmapi

$Bytes = New-Object Byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($Bytes)
$ENCRYPTION_KEY = -join ($Bytes | ForEach-Object { "{0:x2}" -f $_ })
"ENCRYPTION_KEY=$ENCRYPTION_KEY`nPORT=3001" | Out-File -Encoding utf8 .env
docker compose up -d
```

> **Membuat akun pertama di bawah Docker.** Dengan file compose ini port hanya dipublikasikan di `127.0.0.1`, sehingga browser di mesin ini membuat akun pertama tanpa kode. Dengan `HOST_BIND=0.0.0.0`, `docker run` biasa, atau reverse proxy di depan, Anda memerlukan kode setup: selama belum ada akun dashboard, server mencetak kode sekali pakai di log-nya setiap mulai (`docker compose logs freellmapi`): `First-run setup code: <code>`. Masukkan ke dalam field **Setup code** yang ditampilkan formulir pendaftaran setelah percobaan pertama. `docker-compose.yml` dari instalasi sebelumnya meminta kode sampai Anda memperbaruinya. Entri `admin` di [konfigurasi startup deklaratif](#konfigurasi-startup-deklaratif) membuat akun itu, dan kemudian tidak ada kode yang dibuat.

> **Mengarahkan ke mesin lain?** Secara default kontainer hanya dipublikasikan di `127.0.0.1`, sehingga `http://<server-ip>:3001` tidak akan dimuat dari perangkat lain (halaman hanya menggantung). Untuk mengeksposnya di LAN Anda — misalnya Raspberry Pi di `http://192.168.1.x:3001` — jalankan dengan `HOST_BIND=0.0.0.0`:
>
> ```bash
> HOST_BIND=0.0.0.0 docker compose up -d
> ```
>
> Lakukan hanya pada jaringan yang dipercaya: proxy ini single-user dan hanya terlindungi oleh kunci API terpadu.

> **Pemasok tidak terjangkau dari kontainer, tapi tidak dari host?** Kontainer punya stack jaringan sendiri, jadi dua hal yang bekerja di mesin Anda tidak terbawa:
>
> - **Proxy di `127.0.0.1` bukan mesin Anda.** Di dalam kontainer, loopback adalah kontainer itu sendiri. Jika Anda menjangkau pemasok lewat klien proxy di host (Clash, v2rayN, sing-box, proxy korporat), arahkan FreeLLMAPI ke host: `PROXY_URL=socks5h://host.docker.internal:7890`. `docker-compose.yml` terpaket memetakan `host.docker.internal` ke gateway host, sehingga ini berjalan pada Docker Linux biasa maupun Docker Desktop. Proxy juga harus menerima koneksi dari luar loopback (di Clash, `allow-lan: true`).
> - **Host hanya IPv6 butuh IPv6 diaktifkan di Docker.** Jaringan bridge default hanya IPv4, sehingga pada host tanpa rute IPv4 kontainer tidak bisa menjangkau apa pun, termasuk DNS. Aktifkan di `/etc/docker/daemon.json` dengan `"ipv6": true`, `"ip6tables": true` dan rentang `"fixed-cidr-v6"`, lalu restart Docker.
>
> Untuk melihat kasus mana yang Anda alami, tanyakan langsung ke kontainer:
>
> ```bash
> docker compose exec freellmapi node -e "fetch('https://generativelanguage.googleapis.com/').then(r=>console.log('ok',r.status)).catch(e=>console.log('fail',e.cause?.code||e.message))"
> ```

## Pengembangan lokal

**Prasyarat:** Node.js 20.18 atau lebih baru (`>=20.18.0` di `package.json` `engines`), npm 10+. Jika `better-sqlite3` tidak bisa diinstal atau dimuat (misalnya pada rilis Node.js tanpa binario prebuilt dan tanpa toolchain C++), server mencetak alasannya dan menggunakan driver `node:sqlite` bawaan pada Node.js 22.13 atau lebih baru.

*Komputer macOS / Linux (Bash):*
```bash
git clone https://github.com/tashfeenahmed/freellmapi.git
cd freellmapi
npm install
ENCRYPTION_KEY="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
printf "ENCRYPTION_KEY=%s\nPORT=3001\n" "$ENCRYPTION_KEY" > .env
npm run dev
```

*Windows (PowerShell):*
```powershell
git clone https://github.com/tashfeenahmed/freellmapi.git
cd freellmapi
npm install
$ENCRYPTION_KEY = node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
"ENCRYPTION_KEY=$ENCRYPTION_KEY`nPORT=3001" | Out-File -Encoding utf8 .env
npm run dev
```

`ENCRYPTION_KEY` diperlukan saat startup. Ketika `NODE_ENV` bukan `production` dan tidak diatur, server menghasilkan kunci pengembangan secara otomatis dan menyimpannya di file `.encryption-key` (0600) di samping database SQLite, bukan di dalamnya. Instalasi lama yang menyimpan kunci di database dipindah ke file ini pada boot pertama. Jangan bergantung pada fallback ini dengan kunci pemasok nyata; atur `ENCRYPTION_KEY`.

### Memutar kunci enkripsi

Rahasia tersimpan adalah AES-256-GCM, sehingga mengubah `ENCRYPTION_KEY` saja tidak melakukan re-encryption apa pun — membuat setiap kunci pemasok, override proxy per-kunci, kredensial profil klien, dan token Fetch Relay tersimpan gagal didekripsikan sekaligus. Re-enkripsi dulu, dengan server berhenti:

```bash
# 1. Generate the new key
NEW_KEY="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"

# 2. Preview (reads only, writes nothing)
cd server
ENCRYPTION_KEY=<old key> npm run rotate-encryption-key -- \
  --new-key "$NEW_KEY" --dry-run

# 3. Rotate for real
ENCRYPTION_KEY=<old key> npm run rotate-encryption-key -- --new-key "$NEW_KEY"
```

`--old-key <hex>` mengatasi kunci yang dibaca dari `ENCRYPTION_KEY`, dan `--db <path>` menunjuk ke database di luar `server/data`. Tidak ada yang ditulis kecuali semua nilai bisa didekripsikan, sehingga kunci lama yang salah membatalkan dengan exit non-nol dan database yang tidak tersentuh.

Lalu letakkan kunci baru di `.env` (`ENCRYPTION_KEY=$NEW_KEY`) dan restart. Gambar Docker tidak memiliki `tsx` dan tidak ada sumber TypeScript, sehingga `npm run rotate-encryption-key` tidak berfungsi di sana. Hentikan kontainer (`docker compose stop freellmapi`) dan jalankan skrip yang dikompilasi dalam kontainer sekali pakai, yang membaca kunci lama dari `.env` dan menggunakan database yang di-mount: `docker compose run --rm freellmapi node server/dist/scripts/rotate-encryption-key.js --new-key \"$NEW_KEY\"`. Lalu restart kontainer dengan `.env` yang telah diperbarui. Salin file database sebelum memutar.

Analitik permintaan disimpan selama 90 hari atau 100.000 baris permintaan secara default, mana yang memangkas lebih dulu. Set `REQUEST_ANALYTICS_RETENTION_DAYS=0` atau `REQUEST_ANALYTICS_MAX_ROWS=0` di `.env` untuk menonaktifkan salah satu batas retensi. Riwayat kuota pemasok (`provider_quota_observations`) disimpan selama 7 hari atau 50.000 baris secara default; sesuaikan dengan `QUOTA_OBSERVATIONS_RETENTION_DAYS` dan `QUOTA_OBSERVATIONS_MAX_ROWS`. Pemangkasan membebaskan halaman di dalam file database tetapi tidak mengecilkannya; jalankan `VACUUM` saat app berhenti untuk mengembalikan ruang disk.

Buka http://localhost:5173 (UI dev Vite), tambahkan kunci pemasok di halaman **Keys**, susun ulang **Fallback Chain** sesuai keinginan, dan ambil kunci API terpadu Anda dari header halaman **Keys**. Kunci terpadu inilah yang Anda arahkan ke SDK OpenAI Anda.

> **Mengakses UI dev dari perangkat lain di LAN Anda?** Gunakan `npm run dev:lan` — itu meneruskan `--host` ke Vite, yang kemudian mencetak URL `Network: http://<your-ip>:5173` yang bisa dibuka dari ponsel atau mesin lain. (`npm run dev -- --host` biasa *tidak* berfungsi di sini: skrip `dev` root adalah pembungkus `concurrently`, sehingga flag tidak pernah sampai ke Vite.) Permintaan API melalui proxy dev Vite, sehingga tidak perlu konfigurasi server tambahan.

Untuk build produksi tanpa Docker:

```bash
npm run build
node server/dist/index.js     # server + dashboard both served on :3001
```

## Konfigurasi startup deklaratif

Untuk instalasi Docker/server yang dapat diulang, FreeLLMAPI dapat menerapkan konfigurasi JSON di setiap boot. Set `FREEAPI_CONFIG_PATH=/path/to/freellmapi.config.json` atau letakkan JSON yang sama di `FREEAPI_CONFIG_JSON`. Konfigurasinya idempotent: kunci yang ada, pemasok kustom, edit model, baris fallback, dan pengaturan routing diperbarui alih-alih diduplikasi.

```json
{
  "admin": { "email": "ops@example.com", "password": "change-me-min-8-chars" },
  "license": "premium license key from freellmapi.co",
  "keys": [
    { "platform": "groq", "key": "gsk_...", "label": "main" },
    { "platform": "google", "key": "AIza...", "enabled": true }
  ],
  "customProviders": [
    {
      "baseUrl": "http://host.docker.internal:11434/v1",
      "label": "Ollama",
      "models": [
        { "model": "llama3.1:8b", "displayName": "Local Llama", "supportsTools": true }
      ]
    }
  ],
  "models": [
    {
      "platform": "groq",
      "modelId": "llama-3.3-70b-versatile",
      "displayName": "Llama 3.3 70B",
      "supportsTools": true,
      "fallbackEnabled": true
    }
  ],
  "routing": { "strategy": "balanced" }
}
```

Pemasok kustom tanpa `apiKey`, seperti entri Ollama di atas, disimpan sebagai endpoint tanpa kunci, sama seperti meninggalkan kunci kosong di halaman **Keys**. Konfigurasi berikutnya yang menambahkan `apiKey` menggantikan placeholder itu di tempatnya. Jika endpoint sudah punya kunci, misalnya yang ditambahkan di dasbor, entri konfigurasi tanpa `apiKey` mempertahankannya.

Dua kolom top-level opsional mencakup penyediaan boot pertama:

- **`admin`** membuat akun dasbor pertama, hanya selama belum ada akun — instalasi yang sudah diklaim mengabaikan entri ini dengan peringatan, sehingga konfigurasi tidak pernah bisa mengusiknya. Karena konfigurasi diterapkan sebelum listener HTTP mulai, entri `admin` juga menutup jendela setup boot pertama tanpa autentikasi sepenuhnya: tidak ada kode setup yang dibuat dan `POST /api/auth/setup` menjawab 409 sejak permintaan pertama.
- **`license`** adalah kunci Premium dari freellmapi.co. Kunci ini divalidasi terhadap layanan lisensi sebelum disimpan — kontrak yang sama seperti halaman Premium dasbor — lalu sinkronisasi katalog tier live dimulai segera. Aktivasi berjalan di latar sehingga layanan lisensi yang tidak terjangkau tidak menunda boot; kunci tersimpan yang identik dengan yang dikonfigurasi mengabaikan pemanggilan jaringan apa pun, dan kunci yang berubah mengaktifkan kembali (rotasi).

Konfigurasi membawa rahasia plain teks (kunci pemasok, kata sandi admin, kunci lisensi), sehingga lindungi file atau nilai env persis seperti `ENCRYPTION_KEY`.

Jika dua endpoint kustom melayani id model yang sama, tambahkan `"endpoint"` ke entri `models` atau `fallback` untuk menyatakan yang Anda maksud — URL endpoint, atau handle singkat yang ditampilkan dasbor di sampingnya. Tanpa itu, entri yang cocok dengan lebih dari satu endpoint dilewati alih-alih diterapkan pada endpoint acak:

```json
{
  "models": [
    { "platform": "custom", "modelId": "deepseek-v3.1", "endpoint": "https://relay-b.example.com/v1", "enabled": false }
  ]
}
```

File konfigurasi yang tidak valid JSON, atau yang tidak cocok dengan format (field tak dikenal, tipe salah, kunci `custom` tanpa `baseUrl`), menghentikan server saat startup dengan alasannya, dan tidak ada apa pun darinya yang diterapkan. Entri yang valid tetapi tidak dapat diterapkan pada kondisi server saat ini dilewati, dan sisanya tetap berlaku: pemasok yang versi ini tidak kenal, entri `models` atau `fallback` yang sekarang cocok dengan lebih dari satu endpoint atau tanpa endpoint, atau entri kunci untuk pemasok yang butuh kunci tapi tidak ada. Setiap entri yang dilewati menulis peringatan `[config]` ke log server, sehingga periksa log setelah mengubah konfigurasi.

## Gambar Docker & operasi

FreeLLMAPI menerbitkan gambar produksi tunggal yang berisi server Express dan dasbor React yang sudah dibangun:

```bash
docker pull ghcr.io/tashfeenahmed/freellmapi:latest   # or pin a release, e.g. :v1.2.3
```

Gambar ini multi-arsitektur (`linux/amd64` + `linux/arm64`, sehingga berjalan di Raspberry Pi). Tag yang diterbitkan: `latest` (rilis terbaru), `main` (branch default), `v*.*.*` (tag rilis git), dan `sha-<commit>`.

`docker-compose.yml` yang disertakan adalah jalur instalasi yang direkomendasikan:

```bash
docker compose up -d
docker compose logs -f freellmapi
```

**Pembaruan:** `docker compose pull && docker compose up -d` (volume dan `.env` Anda terbawa). Untuk memperbarui dari dasbor, set `WATCHTOWER_TOKEN` di `.env` (mis. `openssl rand -hex 32`) dan mulai dengan profil opsional:

```bash
docker compose --profile autoupdate up -d
```

**⋯ → Periksa pembaruan** lalu menampilkan **Perbarui sekarang** ketika rilis baru ada: sidecar [Watchtower](https://github.com/nicholas-fedor/watchtower) menarik gambar dan membuat ulang kontainer `freellmapi`, dan dasbor memuat ulang saat kembali. Watchtower berjalan hanya dengan endpoint pembaruan yang terlindungi token, tidak pernah memperbarui terjadwal, memublikasikan tidak ada port, dan hanya menyentuh kontainer `freellmapi` — tetapi itu memasang socket Docker, yang setara root di host, sehingga profil tetap mati kecuali Anda memulai.

Secara default port kontainer terikat ke `127.0.0.1` (hanya localhost). Untuk menjangkau dasbor/API dari mesin lain di jaringan Anda, publikasikan di semua antarmuka dengan `HOST_BIND=0.0.0.0 docker compose up -d` — hanya di LAN yang dipercaya, karena proxy single-user.

HTTP biasa atas alamat LAN berjalan seperti biasa: header keamanan yang hanya berlaku untuk HTTPS (`upgrade-insecure-requests`, `Cross-Origin-Opener-Policy`, `Origin-Agent-Cluster`) hanya dikeluarkan ketika permintaan benar-benar datang lewat TLS — atau lewat loopback, yang browser sudah perlakukan sebagai konteks aman. Di belakang reverse proxy HTTPS, mereka otomatis kembali muncul, selama proxy meneruskan `X-Forwarded-Proto`. `CSP_UPGRADE_INSECURE_REQUESTS=true|false` menimpa direktif upgrade bila setup Anda membutuhkannya.

Data SQLite disimpan di volume `freellmapi-data` pada `/app/server/data`. Pertahankan `.env` `ENCRYPTION_KEY` dan volume yang sama saat memperbarui, karena kunci pemasok terenkripsi di disk. Jika host Anda hanya mempertahankan satu direktif tertentu, set `FREEAPI_DB_PATH=/that/path/freellmapi.db`.

Pada host dengan disk sementara, konfigurasikan target backup terenkripsi:

```env
FREEAPI_DB_BACKUP_PATH=/app/server/data/freellmapi.db.backup
# or:
FREEAPI_DB_BACKUP_URL=https://example.com/freellmapi.db.backup
FREEAPI_DB_BACKUP_TOKEN=optional-bearer-token
FREEAPI_DB_BACKUP_KEY=64-char-hex-backup-key
FREEAPI_DB_BACKUP_INTERVAL_MS=300000
```

Saat file database hilang saat startup, FreeLLMAPI memulihkan backup sebelum migrasi dijalankan. Saat server berjalan, itu mengunggah backup terenkripsi baru secara berkala. Jika `FREEAPI_DB_BACKUP_KEY` dihilangkan, app juga memakai `ENCRYPTION_KEY` untuk envelope backup.

Operasi dan contoh Docker lainnya ada di [docker/README.md](../../../docker/README.md).

## Aplikasi desktop

Aplikasi menu-bar native ada di [`desktop/`](../../../desktop): seluruh router + dasbor berjalan lokal dari tray Anda, dengan popover kaca yang menampilkan statistik permintaan live.

![FreeLLMAPI desktop app](../../../repo-assets/desktop.png)

**[Dapatkan dari Microsoft Store](https://apps.microsoft.com/detail/9PBN6G8K2B7F)** di Windows, atau **[unduh dari Releases](https://github.com/tashfeenahmed/freellmapi/releases/latest)** — `.dmg` macOS, installer Windows `FreeLLMAPI-Setup-<version>.exe`, dan portable `FreeLLMAPI-<version>-win.zip` dibangun dan dilampirkan pada setiap rilis oleh workflow [`desktop-release`](../../../.github/workflows/desktop-release.yml). Jika Store tidak menginstalnya, gunakan `.exe` atau `.zip` (unzip dan jalankan `FreeLLMAPI.exe`); keduanya belum ditandatangani, sehingga SmartScreen atau Defender Windows mungkin memberi peringatan. Lihat [Peringatan keamanan Windows dan verifikasi unduhan](04-windows-warnings.md) untuk memverifikasi hash SHA-256 sebelum menjalankan atau memulihkan unduhan. Atau build dari repositori ini dalam beberapa menit:

**Unduhan Mac:** pilih `arm64` untuk Apple Silicon atau `x64` untuk Intel. Keduanya memerlukan macOS 12 Monterey atau lebih baru dan menyertakan unduhan DMG dan ZIP.

**Pembaruan:** aplikasi yang terpasang memperbarui diri sendiri di macOS, di Windows (instalator `Setup`) dan dari Linux AppImage. **⋯ → Periksa pembaruan** (atau **Periksa pembaruan…** di tray) mengunduh rilis baru menawarkan **Restart untuk memperbarui**; backup database penuh, tercantum sebagai *Pre-update* di halaman Backups, ditulis sebelum menginstal. Dengan **Periksa pembaruan otomatis** aktif, rilis baru diunduh di latar dan diinstal pada restart atau quit berikutnya; app tidak pernah restart sendiri. `.deb`/`.rpm`/`.tar.xz` Linux dan `.zip` Windows portable memperbarui dengan mengunduh rilis baru. Build Microsoft Store tidak pernah memperbarui diri sendiri: Store menginstal setiap pembaruan, dan dialog pembaruan menunjuk ke Store.

> **Catatan untuk pengguna Windows yang membangun dari sumber:** Membangun aplikasi desktop membutuhkan kompilasi modul SQLite native untuk Electron. Anda harus memiliki [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) terinstal (khususnya beban kerja "Desktop development with C++") dan Python terpasang sebelum menjalankan `npm install`.

```bash
npm install
npm install --prefix desktop  # install desktop dependencies
npm run desktop:dist          # macOS  → desktop/dist-electron/FreeLLMAPI-…-macos-arm64.dmg
npm run desktop:dist:mac:x64  # Intel Mac → desktop/dist-electron/FreeLLMAPI-…-macos-x64.dmg
npm run desktop:dist:win      # Windows → "desktop/dist-electron/FreeLLMAPI-Setup-….exe"
```

> Aplikasi yang dibangun lokal tidak ditandatangani, sehingga SmartScreen Windows mungkin memberi peringatan pada run pertama ("More info" → "Run anyway"); build macOS diluncurkan tanpa prompt Gatekeeper. Instruksi lengkap di [desktop/README.md](../../../desktop/README.md).

## Kredensial dan tempat data Anda hidup

Aplikasi desktop **tidak memiliki username atau password yang perlu disiapkan**. Berbeda dengan server (yang membatasi dasbor di balik akun email + password), build desktop masuk ke dasbor otomatis dengan akun lokal tersembunyi, jadi Anda tidak pernah diminta kredensial dan tidak pernah membutuhkannya.

Kredensial saja yang Anda butuhkan adalah **kunci API terpadu** — token `freellmapi-…` yang diarahkan ke klien OpenAI/Anthropic Anda. Dapatkan dari:

- popover tray — klik ikon tray, lalu **Copy Key**, atau
- header halaman **Keys** dasbor (tray → **Open Dashboard**).

Anda tidak perlu membuka atau mengedit `freeapi.db` secara manual.

Setelan dan data Anda hidup di satu folder per OS (salin untuk migrasi ke mesin lain atau ke kontainer):

| OS | Lokasi |
| --- | --- |
| Windows | `%APPDATA%\FreeLLMAPI\` (mis. `C:\Users\<you>\AppData\Roaming\FreeLLMAPI\`) |
| macOS | `~/Library/Application Support/FreeLLMAPI/` |
| Linux | `~/.config/FreeLLMAPI/` |

Folder ini berisi `freeapi.db` (semua kunci, model, setelan, terenkripsi di disk), `config.json` (preferensi window/tema/port/LAN) dan `logs/freeapi.log` (apa yang akan dicetak app ke terminal jika punya). Salin dua pertama untuk memindahkan instalasi. Untuk deployment server (non-desktop), keadaan setara adalah file `.env` dan SQLite DB di `server/data/freeapi.db` (atau di mana `FREEAPI_DB_PATH` menunjuk).

## FAQ: kata sandi, log, penghapusan

### Lupa kata sandi dasbor saya

**Aplikasi desktop — tidak ada kata sandi.** Dasbor masuk sendiri dengan akun lokal tersembunyi, jadi tidak ada yang perlu diingat dan tidak ada yang perlu direset. Jika Anda tidak melihat dasbor, buka dari ikon tray → **Open Dashboard**. Tab browser di komputer yang sama (mis. http://127.0.0.1:31415) masuk dengan cara yang sama. Hanya perangkat lain yang menjangkau app melalui akses LAN yang diminta masuk.

**Instalasi server** (Docker, satu baris, `npm run dev`) memang punya akun email + password, dan tidak ada pengiriman email untuk mengirim link reset. Alurnya adalah kode sekali pakai yang dicetak ke log server:

1. Di halaman login, klik **Lupa kata sandi?**, lalu **Kirim kode reset**.
2. Baca kode dari log server (lihat di bawah). Kodenya seperti ini:

   ```
     Password-reset code: HWNHPU5QGZ
     Enter this code on the reset form to set a new password.
   ```

3. Ketikkan ke formulir reset bersama kata sandi baru Anda.

Kode valid selama **15 menit**, dan meminta kode baru menginvalidkan kode sebelumnya. Permintaan dibatasi laju, jadi minta satu kode dan tunggu alih-alih mengklik berulang.

### Di mana log-nya?

| Cara instal | Tempat log pergi |
| --- | --- |
| Docker Compose | `docker compose logs -f freellmapi` |
| Docker biasa | `docker logs -f <container>` (`docker ps` menyebutkan nama) |
| Instalasi satu baris | `cd ~/freellmapi && docker compose logs -f freellmapi` |
| `npm run dev` / `node server/dist/index.js` | terminal tempat server berjalan |
| Aplikasi desktop | `<data dir>/logs/freeapi.log` — ikon tray → klik kanan → **Open Logs Folder** |

Aplikasi desktop tidak punya terminal terpasang, jadi ia juga menduplikasi semua outputnya ke file: `freeapi.log` di folder `logs` di dalam direktori data yang disebutkan [di atas](#kredensial-dan-tempat-data-anda-hidup) — misalnya `~/Library/Application Support/FreeLLMAPI/logs/freeapi.log` di macOS. Ia menyimpan file terkini plus satu `freeapi.log.1` yang dirotasi, masing-masing 1 MB. Buka di editor teks apa pun; kode reset di atas juga muncul di sana.

### Cara meng-uninstall?

Meng-remove aplikasi tidak pernah menghapus direktori data Anda — menghapusnya itu langkah terpisah dan disengaja, yang juga membuatnya aman untuk menginstal ulang di atasnya.

**Aplikasi desktop**

1. Keluar dari menu tray (**Quit FreeLLMAPI**). Jika Anda mengaktifkan *Start at login* di popover, matikan dulu agar tidak ada item login basi tersisa.
2. Hapus aplikasi:
   - **macOS** — tarik `FreeLLMAPI.app` dari `/Applications` ke Trash.
   - **Windows** — *Settings → Apps → Installed apps → FreeLLMAPI → Uninstall*.
   - **Linux** — hapus AppImage, `sudo apt remove freellmapi` untuk `.deb`, atau `sudo dnf remove freellmapi` untuk `.rpm`.
3. Hapus direktori data untuk menghapus kunci, setelan, dan log Anda permanen:
   - **Windows** — `%APPDATA%\FreeLLMAPI\`
   - **macOS** — `~/Library/Application Support/FreeLLMAPI/`
   - **Linux** — `~/.config/FreeLLMAPI/`

**Docker**

```bash
docker compose down -v            # -v also drops the freellmapi-data volume
docker image rm ghcr.io/tashfeenahmed/freellmapi:latest
rm -rf ~/freellmapi               # the one-liner's directory: .env + compose file
```

Hilangkan `-v` jika Anda ingin mempertahankan database untuk instalasi ulang nanti.

**Dari sumber** — hapus checkout. Keadaan yang penting adalah `.env` dan `server/data/freeapi.db` (atau di mana `FREEAPI_DB_PATH` menunjuk), jadi cadangkan dulu jika Anda berencana kembali.