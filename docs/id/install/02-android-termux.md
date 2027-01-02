[English](../en/install/02-android-termux.md) · **Bahasa Indonesia**

# Instalasi Android (Termux)

> Eksperimental dan didukung komunitas. FreeLLMAPI berjalan secara lokal di perangkat Android.

FreeLLMAPI dapat dijalankan di [Termux](https://termux.dev/) tanpa toolchain Android NDK. Di Android, server menggunakan driver SQLite bawaan Node alih-alih paket asli `better-sqlite3`.

## Persyaratan

- Android 7 atau yang lebih baru
- Sekitar 1 GB ruang penyimpanan bebas
- [Termux dari F-Droid](https://f-droid.org/packages/com.termux/) (versi Play Store sudah usang)
- Node.js 22.13 atau yang lebih baru; Node 24 LTS direkomendasikan

Jangan mencampur paket Termux atau add-on dari toko yang berbeda.

## Instalasi

Perbarui Termux dan paket yang dibutuhkan:

```bash
pkg update
pkg upgrade -y
pkg install -y nodejs-lts git
```

Konfirmasi bahwa Node cukup baru untuk `node:sqlite`:

```bash
node --version
```

Lalu kloning dan jalankan FreeLLMAPI:

```bash
git clone https://github.com/tashfeenahmed/freellmapi.git
cd freellmapi
npm install --no-audit --no-fund
npm run dev
```

Peringatan instalasi untuk paket opsional `better-sqlite3` tidak berbahaya di Android. Jika npm meminta Anda menyetujui skrip instalasi dependensi, setujui skrip `esbuild` dan jalankan `npm install` lagi.

Buka `http://localhost:5173` di browser ponsel. API tersedia di `http://localhost:3001/v1`.

## Akses dari perangkat lain

Dashboard berisi kunci API dan kontrol administratif. Jangan hanya mengeksposnya di jaringan yang dipercaya.

```bash
HOST=0.0.0.0 npm run dev:lan
```

Cari alamat lokal ponsel dengan pengaturan Wi-Fi Android atau:

```bash
ip addr show wlan0
```

Buka `http://PHONE_IP:5173` dari perangkat lain di jaringan yang sama. Jangan melakukan port-forward langsung untuk server pengembangan ini ke internet; gunakan VPN pribadi seperti Tailscale jika akses remote diperlukan.

## Menjaga proses tetap aktif

Android mungkin menghentikan Termux saat layar dimatikan. Instal add-on Termux:API dari toko yang sama dengan Termux, lalu jalankan:

```bash
pkg install -y termux-api
termux-wake-lock
```

Rilis kunci saat server dihentikan:

```bash
termux-wake-unlock
```

## Masalah

### `node:sqlite` tidak tersedia

Perbarui paket Termux dan verifikasi bahwa `node --version` melaporkan 22.13 atau lebih baru:

```bash
pkg update
pkg upgrade -y
pkg install -y nodejs-lts
```

### `concurrently: not found`

Instalasi dependensi tidak selesai. Jalankan lagi `npm install --no-audit --no-fund` dan tangani error non-opsional pertama yang dilaporkan.

### Port sudah dalam penggunaan

Hentikan proses yang menggunakan port 3001 atau 5173, atau konfigurasi `PORT` lain di file `.env` repositori.

### Proses berhenti saat layar dimatikan

Gunakan `termux-wake-lock` dan nonaktifkan optimasi baterai untuk Termux di pengaturan Android.

## Pembaruan

Hentikan server pengembangan yang berjalan, lalu jalankan:

```bash
git pull --ff-only
npm install --no-audit --no-fund
npm run dev
```

Saat melaporkan masalah Android, sertakan versi Android, sumber dan versi Termux, arsitektur perangkat, `node --version`, dan keluaran error lengkap.