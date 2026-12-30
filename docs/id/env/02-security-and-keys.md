[English](../en/env/02-security-and-keys.md) · **Bahasa Indonesia**

# Keamanan dan penanganan key

Bagaimana FreeLLMAPI melindungi kunci API provider yang Anda simpan di dalamnya, dan bagaimana `ENCRYPTION_KEY` yang membuat perlindungan itu nyata diproduksi, disimpan, dan dimigrasi.

Sumber: [`.env.example`](../../../.env.example) (komentar siklus hidup key), [`server/src/lib/crypto.ts`](../../../server/src/lib/crypto.ts), dan [`server/src/db/index.ts`](../../../server/src/db/index.ts).

- [Kunci enkripsi secara sekilas](#kunci-enkripsi-secara-sekilas)
- [Keputusan prioritas resolusi key](#keputusan-prioritas-resolusi-key)
- [File key otomatis dev](#file-key-otomatis-dev)
- [Mengapa file key tidak ada di database](#mengapa-file-key-tidak-ada-di-database)
- [Enkripsi saat disimpan untuk key provider](#enkripsi-saat-disimpan-untuk-key-provider)
- [Pengetatan direktori data (sidecar WAL)](#pengetatan-direktori-data-sidecar-wal)
- [Kode setup pertama kali](#kode-setup-pertama-kali)

## Kunci enkripsi secara sekilas

`ENCRYPTION_KEY` adalah key sisi server untuk penyimpanan key API. Harus berisi 64 karakter hex — key AES-256-GCM 32 byte. Hasilkan salah satu dengan:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

(atau `openssl rand -hex 32`, seperti yang dipakai quickstart Compose). Nilai placeholder dari `.env.example` (`your-64-char-hex-key-here`) tidak akan pernah diterima sebagai key sungguhan.

Key yang salah ketik atau terlalu pendek gagal cepat dengan error yang dapat ditindaklanjuti, alih-alih terpotong secara senyap dan hanya muncul sebagai kegagalan `node:crypto` yang mumifik pada pemanggilan encrypt pertama.

## Keputusan prioritas resolusi key

Pada boot, setelah database diinisialisasi, key dipilih dengan urutan ini:

1. **Variabel env `ENCRYPTION_KEY`** — selalu menang bila disetel ke nilai non-placeholder.
2. **File key** — file `.encryption-key` di sebelah database SQLite.
3. **Baris settings legasi** — instalasi lama menyimpan key di baris tabel `settings`; key itu dimigrasi ke file pada boot pertama, lalu dihapus dari tabel.
4. **Key yang baru dihasilkan** — ditulis ke file key (di luar produksi saja; lihat di bawah).

Langkah 2–4 hanya berlaku di luar produksi. Dengan `NODE_ENV=production` dan tanpa `ENCRYPTION_KEY` valid, server berhenti pada boot dan tidak membaca file key.

## File key otomatis dev

Di luar produksi, `ENCRYPTION_KEY` opsional: bila tidak disetel, key dihasilkan otomatis dan ditulis ke file bernama `.encryption-key` di sebelah database SQLite — bukan di dalamnya — dengan izin `0600`. Ini ada agar kloning baru bisa boot di bawah `npm run dev` tanpa setup manual; kalau tidak, placeholder di `.env.example` akan memecahkan server saat boot, yang tampil di klien sebagai "Can't reach the server".

Produksi tetap mensyaratkan key env eksplisit: key hasil generate hanya hidup di disk lokal, dan kehilangannya secara senyap akan membuat setiap key API tersimpan tidak dapat didekripsi.

Dua detail keamanan penulisan:

- File key ditulis secara atomik lewat temp-file-and-rename, sehingga crash tidak pernah menyisakan key yang separuh ditulis.
- File sementara dibatasi ke izin milik saja SEBELUM rename, sehingga key tidak pernah singkat bisa dibaca semua orang atas nama finalnya; rename membawa DACL-nya bersama, dan pasca-batasan kedua di path final adalah jaring pengaman idempoten. Bila pembatasan final tidak dapat diterapkan, peringatan dicatat.

Jangan bergantung pada fallback ini dengan key provider sungguhan: setel `ENCRYPTION_KEY`.

## Mengapa file key tidak ada di database

Menyimpan key di samping sifatnya yang dilindungi (baris `settings` lama) berarti enkripsi saat disimpan melindungi tidak ada untuk instalasi default: siapa pun yang menyalin DB ikut menyalin key-nya. File key berada di direktori yang sama tetapi artefaknya terpisah, chmod `0600`, sehingga menyalin saja database tidak lagi menghasilkan ciphertext yang bisa dipakai. Instalasi legasi dimigrasi ke skema ini otomatis pada boot pertama.

## Enkripsi saat disimpan untuk key provider

Key provider yang tersimpan dienkripsi dengan AES-256-GCM memakai key yang terpilih. Konsekuensi yang perlu diketahui:

- **Pertahankan `ENCRYPTION_KEY` yang sama lintasan restart dan upgrade.** Kehilangannya membuat setiap key provider tersimpan tidak dapat didekripsi; tidak ada jalur pemulihan.
- Ekspor key di dasbor ada untuk keperluan backup; batas rate-nya sengaja jauh lebih ketat daripada pengaman banjir `/api` umum (lihat [01-variables.md](01-variables.md#batas-rate)).
- Backup DB terenkripsi opsional ([02-updates-and-backup.md](../deployment/02-updates-and-backup.md)) menetapkan key sampulnya ke `ENCRYPTION_KEY`; `FREEAPI_DB_BACKUP_KEY` dapat mengatasinya dengan key hex 64 karakter terpisah.

## Pengetatan direktori data (sidecar WAL)

SQLite membuat file sampingan `-wal` dan `-shm` pada penulisan pertama dan menghapusnya pada penutupan bersih terakhir — jadi saat startup mungkin tidak ada yang bisa di-chmod, dan perlindungan file itu harus berasal dari direktori tempat ia tinggal. FreeLLMAPI karena itu membatasi direktori yang memegang database ke akun pemiliknya sebelum membuka koneksi (di Windows ACL diwarisi, jadi pengetatan lebih dulu berarti file database lahir terlindungi alih-alih menghabiskan momen pertamanya dengan ACL apa pun yang turunan dari induknya).

Karena mengkunci direktori yang bukan milik kita akan lebih buruk sebagai gangguan daripada kebocoran yang dicegah (menunjuk DB ke `/tmp/freeapi.db` tidak boleh membuat `/tmp` menjadi `0700`), pengetatan berlaku berdasarkan kepemilikan-bangunan:

1. Direktori itu baru saja dibuat oleh proses ini, atau
2. Itu direktori data default bawaan (`server/data`), yang dikirim sebagai milik kita.

Operator yang menunjuk `FREEAPI_DB_PATH` ke direktori khusus yang sudah ada dapat memilih ikut dengan `FREEAPI_DB_DIR_HARDENING=1`, dan memilih keluar sepenuhnya dengan `=0`. Bawaannya adalah default-on-di-mana-aman, bukan flag yang wajib, karena pengetatan yang hanya berjalan saat seseorang menginginkan untuk meminta adalah kelas kegagalan yang sama dengan pengetatan yang berhenti tanpa pernah disadari siapa pun.

## Kode setup pertama kali

Akun dasbor pertama dibuat melalui UI. Permintaan yang koneksinya berasal dari alamat loopback (`127.0.0.0/8` atau `::1`) dapat melakukan ini tanpa langkah tambahan. Setiap permintaan lain juga memerlukan kode setup sekali pakai, dicatat di log server saat startup selama belum ada akun. Ini mencegah orang asing mengklaim instalasi yang baru dipublikasikan. Ada satu pengecualian Docker. `docker-compose.yml` default membuka port hanya di `127.0.0.1` host dan meneruskannya sebagai `FREELLMAPI_HOST_BIND`. Lalu browser di host, yang mencapai container melalui gateway jaringan Docker, tidak memerlukan kode. Container lain di jaringan compose masih membutuhkannya. Dengan `HOST_BIND=0.0.0.0` atau alamat LAN, `docker run` biasa, atau file compose lama tanpa `FREELLMAPI_HOST_BIND`, setiap browser membutuhkan kode. Di belakang reverse proxy, alamat klien yang di-forward menentukan: di luar Docker alamat `X-Forwarded-For` terkanan, dan untuk pengecualian Docker nilai `X-Forwarded-For`, `Forwarded`, atau `X-Real-IP` apa pun. Bila bukan loopback, kode diperlukan. Reverse proxy di mesin yang sama yang tidak mengirim salah satu header ini diperlakukan sebagai lokal. Tidak ada setelan untuk mematikannya. Entri `admin` di konfigurasi startup (`FREEAPI_CONFIG_PATH`) membuat akun pertama sebelum server mulai, sehingga kode tidak dicetak (lihat [Install](../install/01-install.md)).
