[English](../en/deployment/01-docker.md) · **Bahasa Indonesia**

# Docker

Gambar produksi, quickstart Compose, dan semuanya tentang menjalankan FreeLLMAPI di kontainer: persistensi, port, kesehatan, dan jebakan jaringan.

- [Gambar](#gambar)
- [Quickstart Compose](#quickstart-compose)
- [Port & akses LAN](#port--akses-lan)
- [Volume & persistensi](#volume--persistensi)
- [Healthcheck](#healthcheck)
- [Runtime non-root](#runtime-non-root)
- [Mengapa better-sqlite3 dikompilasi dari sumber](#mengapa-better-sqlite3-dikompilasi-dari-sumber)
- [Masalah: kontainer tidak dapat menjangkau pemasok (#733)](#masalah-kontainer-tidak-dapat-menjangkau-pemasok-733)

## Gambar

FreeLLMAPI menerbitkan gambar produksi tunggal yang berisi server Express dan dasbor React yang sudah dibangun:

```bash
docker pull ghcr.io/tashfeenahmed/freellmapi:latest   # or pin a release, e.g. :v1.2.3
```

Tag yang diterbitkan: `latest` (rilis stabil terbaru; tag pra-rilis seperti `v1.2.3-rc1` tidak memindahkannya), `main` (branch default), `v*.*.*` (tag rilis git), dan `sha-<commit>`. Gambar ini multi-arsitektur (`linux/amd64` + `linux/arm64`, sehingga berjalan di Raspberry Pi).

Bentuk build ([Dockerfile](../../../Dockerfile)):

- Empat tahap pada base `node:24.22.2-alpine3.24` (argumen build `NODE_IMAGE`) (`deps` → `runtime-deps` dan `build` → `runtime`); hanya artefak yang sudah dibangun yang disalin ke tahap runtime.
- Runtime menyetel `NODE_ENV=production`, `PORT=3001`, dan `FREELLMAPI_INSTALL_METHOD=docker`; prosesnya adalah `node server/dist/index.js`.
- Pasangan ARG/ENV `FREELLMAPI_COMMIT_SHA` sengaja diletakkan setelah semua lapisan `COPY`: SHA berubah di setiap commit, dan menempatkannya lebih tinggi akan menginvalidasi cache lapisan untuk seluruh gambar pada setiap build.
- Runtime juga menyalin `desktop/package.json` (manifest 400 byte) agar instalasi kontainer dapat menamai versi rilisnya sendiri (#703).
- `.dockerignore` menjaga rahasia dan status lokal keluar dari build context: `.env`, `.env.*`, `*.db` (+ sidecar `-wal`/`-shm`), `.encryption-key`, dan `server/data` tidak pernah masuk ke gambar.

## Quickstart Compose

Prasyarat: Docker, Docker Compose, OpenSSL. macOS/Linux:

```bash
git clone https://github.com/tashfeenahmed/freellmapi.git
cd freellmapi

# Generate an encryption key for at-rest key storage
ENCRYPTION_KEY="$(openssl rand -hex 32)"
printf "ENCRYPTION_KEY=%s\nPORT=3001\n" "$ENCRYPTION_KEY" > .env

docker compose up -d
```

Varian PowerShell Windows dan bootstrap satu baris curl ada di [docs/en/install/01-install.md#docker-compose](../install/01-install.md#docker-compose). Lalu ikuti log-nya:

```bash
docker compose logs -f freellmapi
```

Selama belum ada akun dasbor, log menunjukkan kode setup sekali pakai pada setiap mulai:

```
  First-run setup code: <10 characters>
```

Dengan file compose default, port hanya dipublikasikan di `127.0.0.1` host, dan compose meneruskan alamat itu sebagai `FREELLMAPI_HOST_BIND`. Browser di host Docker kemudian membuat akun pertama tanpa kode. Anda memerlukan kode ketika port dipublikasikan di `0.0.0.0` atau alamat LAN (`HOST_BIND`), dengan `docker run` biasa, di belakang reverse proxy yang meneruskan alamat klien, atau dengan `docker-compose.yml` lama yang tidak menyetel `FREELLMAPI_HOST_BIND` (perbarui file untuk mendapat perilaku baru). Ubah alamat publikasi hanya melalui `HOST_BIND`: jika Anda mengedit baris `ports:` secara manual, tetapkan juga `FREELLMAPI_HOST_BIND` ke alamat yang sama, atau server akan mengira port ini hanya-lokal. Masukkan kode ke field **Setup code** yang ditampilkan formulir pendaftaran setelah percobaan pertama. Restart membuat kode baru, dan kode berhenti berfungsi saat akun pertama sudah ada. Untuk melewati langkah ini, buat akun dengan entri `admin` [konfigurasi deklaratif](../install/01-install.md#declarative-startup-config); kemudian tidak ada kode yang dibuat.

Buka http://localhost:3001, tambahkan kunci pemasok di halaman **Keys**, dan ambil kunci API terpadu Anda dari header halaman itu — kunci itulah yang dijadikan target SDK OpenAI Anda.

## Port & akses LAN

File compose mempublikasikan `"${HOST_BIND:-127.0.0.1}:${PORT:-3001}:3001"`. Secara default dasbor/API hanya dapat dijangkau dari mesin yang menjalankan Docker; untuk mengajaknya dari perangkat lain (mis. Raspberry Pi di `http://192.168.1.x:3001`):

```bash
HOST_BIND=0.0.0.0 docker compose up -d
```

Lakukan hanya pada jaringan yang dipercaya — proxy ini single-user dan hanya terlindungi oleh kunci API terpadu.

## Volume & persistensi

Data SQLite hidup di volume bernama `freellmapi-data`, terpasang di `/app/server/data`. Pertahankan `.env` `ENCRYPTION_KEY` dan volume yang sama saat memperbarui, karena kunci pemasok terenkripsi di disk. Jika host Anda hanya mempertahankan satu direktif tertentu, arahkan database ke sana dengan `FREEAPI_DB_PATH=/that/path/freellmapi.db`.

Dockerfile sengaja **tidak** mendeklarasikan `VOLUME` untuk `/app/server/data`. Persistensi adalah tugas deployment — file compose memetakan volume bernama ke sana, dan `docker run` biasa memakai `-v`. Mendeklarasikannya di gambar justru akan membuat volume ANONYMOUS di setiap kontainer yang tidak menimpa-nya: runtime PaaS yang membangun dari Dockerfile (Railway, Render, Coolify, Dokploy, CapRover) lalu menolak gambar atau diam-diam memberi setiap deploy ulang volume kosong baru, dan deklarasi itu juga akan menutupi bind mount dibuat di path yang sama.

Lihat [02-updates-and-backup.md](02-updates-and-backup.md) untuk backup volume ini.

## Healthcheck

Baik Dockerfile maupun file compose mendefinisikan probe yang sama: satu-liner Node yang mengambil `http://127.0.0.1:<port>/api/ping` di dalam kontainer, keluar non-nol kecuali respons OK.

| Pengaturan | Nilai |
| --- | --- |
| Interval | 30s |
| Timeout | 5s |
| Periode awal | 15s |
| Retry | 3 |

## Runtime non-root

Gambar dimulai sebagai `root` hanya agar `docker-entrypoint.sh` dapat meng-chown direktori data ke `node` (volume PaaS sering terpasang root-owned). Entrypoint kemudian turun ke pengguna `node` dengan `setpriv` sebelum memulai server, sehingga proses server tidak berjalan sebagai root. Direktori data server `/app/server/data` dibuat dan di-chown ke `node:node` selama build agar pengguna yang berjalan memilikinya; semua artefak yang disalin membawa `--chown=node:node`.

## Mengapa better-sqlite3 dikompilasi dari sumber

`better-sqlite3` adalah modul native. Pada gambar slim tanpa binario prebuilt yang usable — khususnya leg `linux/arm64` di bawah QEMU — node-gyp mengompilasinya dari sumber, yang memerlukan Python dan toolchain C++. Tahap build karena itu menginstal `python3 make g++` via apt, dan gambar runtime menyalin `node_modules` yang sudah dikompilasi alih-alih itu, menjaga gambar yang dikirim bebas dari tooling build. (Toolchain ini ditambahkan oleh #143 setelah build pecah tanpa itu.)

Sebuah kesalahan pengemasan terkait: npm menaruh beberapa paket produksi di bawah workspace alih-alih mengangkatnya (`undici` hidup di `server/node_modules/undici`). Melewati salinan `server/node_modules` menghasilkan gambar di mana dispatcher proxy HTTP(S) gagal dimuat dan setiap permintaan diam-diam pergi langsung (#550, diperbaiki di c6589ff).

## Masalah: kontainer tidak dapat menjangkau pemasok (#733)

Pemasok tidak terjangkau dari kontainer, tapi tidak dari host? Kontainer punya stack jaringan sendiri, jadi dua hal yang bekerja di mesin Anda tidak terbawa:

- **Proxy di `127.0.0.1` bukan mesin Anda.** Di dalam kontainer, loopback adalah kontainer itu sendiri. Jika Anda menjangkau pemasok lewat klien proxy di host (Clash, v2rayN, sing-box, proxy korporat), arahkan FreeLLMAPI ke host: `PROXY_URL=socks5h://host.docker.internal:7890`. `docker-compose.yml` terpaket memetakan `host.docker.internal` ke gateway host via `extra_hosts`, sehingga ini berjalan pada Docker Linux biasa maupun Docker Desktop. Proxy juga harus menerima koneksi dari luar loopback (di Clash, `allow-lan: true`). Rincian lebih lanjut di [03-outbound-proxies.md](../env/03-outbound-proxies.md#docker-127001-is-the-container).
- **Host hanya IPv6 butuh IPv6 diaktifkan di Docker.** Jaringan bridge default hanya IPv4, sehingga pada host tanpa rute IPv4 kontainer tidak bisa menjangkau apa pun, termasuk DNS. Aktifkan di `/etc/docker/daemon.json` dengan `"ipv6": true`, `"ip6tables": true` dan rentang `"fixed-cidr-v6"`, lalu restart Docker.

Untuk melihat kasus mana yang Anda alami, tanyakan langsung ke kontainer:

```bash
docker compose exec freellmapi node -e "fetch('https://generativelanguage.googleapis.com/').then(r=>console.log('ok',r.status)).catch(e=>console.log('fail',e.cause?.code||e.message))"
```