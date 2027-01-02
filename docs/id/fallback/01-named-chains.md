[English](../../en/fallback/01-named-chains.md) · **Bahasa Indonesia**

# Rantai Fallback Bernama

> **Sumber:** `server/src/services/router.ts` (`activeChainOrThrow`, `resolveRoutingChain`), `server/src/services/profile-models.ts` (`getActiveProfileId`, `ensureModelInProfiles`, `ensureAllModelsInProfiles`), `server/src/routes/fallback.ts`, `server/src/routes/profiles.ts`

Rantai *fallback* adalah himpunan model berurutan yang bisa dicoba router untuk sebuah permintaan. Hanya satu rantai yang **aktif** pada satu waktu; `plain auto` selalu mengikuti rantai aktif. Rantai disimpan di dua tempat, tergantung apakah instalasi memakai profil bernama:

- **Tanpa profil (instalasi lama):** tabel `fallback_config` global.
- **Profil bernama:** tabel `profiles` ditambah satu baris `profile_models` per model dalam rantai, dengan `priority` dan `enabled` per baris.

Buat, ganti nama, hapus, dan pindahkan rantai aktif di halaman **Models → Chat models** dashboard. Nama profil memakai huruf Latin, digit, tanda hubung, dan garis bawah (maks 20 karakter) dan tidak boleh bertabrakan dengan kata rute yang direservasi (`auto`, `smart`, `fast`, `cheap`, `budget`, `intelligence`, `speed`, `active`, `default`).

## Siklus hidup: penolakan rantai kosong

Bila profil bernama adalah rantai aktif, `auto` **bukan** pass gratis ke seluruh katalog. Router menyelesaikan rantai aktif dan, bila tidak ada model yang diaktifkan, **melempar `400` untuk klien** alih-alih diam-diam jatuh ke tabel global:

```
The active fallback chain '<name>' has no enabled models.
Enable models for it on the Models page, switch the active chain,
or name another one with "auto:<chain>".
```

Penolakan ini hanya terpicu bila profil aktif. Instalasi lama tanpa profil mempertahankan jalur biasa "semua model habis" — router menjalankan rantai global (mungkin kosong) dan mengembalikan error kehabisan biasa. Intinya: rantai kosong harus *berarti* "tidak ada yang diizinkan", bukan "semua diizinkan". Lihat [Commits](#commits) untuk historinya.

`activeChainOrThrow` (`router.ts`) adalah chokepoint tunggal: `auto`, sufiks `auto:` kosong, dan string model kosong semuanya melewatinya. `GET /api/fallback` dan `/token-usage` (`server/src/routes/fallback.ts`) memakai aturan yang sama: begitu profil aktif, keduanya membaca baris `profile_models`-nya, meskipun tidak ada.

## `auto:<name>` di `GET /v1/models`

Setiap profil rute kustom diiklankan ke klien sebagai id model yang dapat ditemukan, `auto:<name>` (`cc1e985`). `GET /v1/models` mendaftar setiap rantai bernama beserta konteks maksimum dan ketersediaannya, di samping katalog biasa berbentuk OpenAI dan id penemuan keluarga Claude. Klien dapat mengganti rantai per permintaan dengan mengirim `model="auto:coding"` — tanpa perubahan dashboard dan tanpa rotasi kunci. Nama rantai yang tidak dikenal mengembalikan `400` yang jelas alih-alih diam-diam memakai rantai aktif.

Karena baris rantai bernama berasal dari `profile_models` (bukan `fallback_config` global), dua instalasi bisa menjalankan himpunan model yang sama sekali berbeda melalui kunci seragam yang sama — rantai dipilih oleh field `model` permintaan, bukan oleh akun.

## Sinkronisasi katalog dan rantai kurasi

Profil yang dibuat di dashboard secara default memulai dengan **"Start empty"** — himpunan `profile_models`-nya kosong sejak awal, dan profil itu menolak pengisian ulang dari sinkronisasi katalog. Profil yang dibuat tanpa `empty: true` (default `POST /api/profiles`) menyalin rantai default (atau `sourceProfileId`) dan mendapat `auto_include_new_models = 1`. Ini inti sepenuhnya dari rantai bernama: operator memilih tangan, "tiga model ini, dalam urutan ini", dan gateway berhenti menebak.

Flag `profiles.auto_include_new_models` (`b3bf20f`) mengatur pengecualian itu:

- **`auto_include_new_models = 0` (diset "Start empty"):** sinkronisasi katalog tidak pernah mengisi ulang rantai. Rantai tetap persis seperti apa yang disimpan operator. Matikan ini pada rantai kurasi coding/vision agar model yang baru ditemukan tidak muncul diam-diam di dalamnya.
- **`auto_include_new_models = 1`:** setiap model yang baru tersinkron ditambahkan ke rantai (prioritas berikutnya, mewarisi state `enabled` global model). Gunakan ini untuk profil "catch-all" yang seharusnya ikut tumbuh bersama katalog.

Sinkronisasi menjalankan `ensureModelInProfiles` / `ensureAllModelsInProfiles` (`server/src/services/profile-models.ts`), yang hanya menyentuh profil yang flag-nya aktif — rantai kurasi tidak pernah disentuh.

## Aturan kata kunci

Rantai kustom bisa diisi sendiri berdasarkan nama model (#1868). Aturan ini diset di dashboard (tombol filter pada baris rantai), atau dengan `PUT /api/profiles/:id`:

```json
{ "include_keywords": "coder, devstral", "exclude_keywords": "mini" }
```

- Kata dipisahkan koma, substring case-insensitive dari id model. Tanpa regex. Maksimal 20 kata, masing-masing maksimal 40 karakter. `null` atau `""` menghapus aturan.
- **Saat menyimpan**, setiap model katalog yang cocok dinyalakan di rantai: baris yang hilang ditambahkan, baris yang mati dinyalakan. Model yang dimatikan oleh peretasan tetap mati. Dashboard menampilkan pratinjau model-model ini sebelum Anda menyimpan.
- **Pada sinkronisasi katalog**, model baru yang cocok bergabung ke rantai (`ensureAllModelsInProfiles` / `ensureModelInProfiles`). Model yang sudah ada di rantai mempertahankan barisnya, sehingga model yang Anda matikan manual tetap mati.
- Aturan mempersempit `auto_include_new_models`: rantai yang punya aturan hanya mendapat model yang cocok, meskipun mengikuti katalog. Rantai tanpa aturan berperilaku seperti sebelumnya.
- Rantai bawaan tidak boleh punya aturan (`403`).

## Aktifkan / nonaktifkan per baris

`PUT /api/fallback` meng-upsert baris yang dikirimkannya ke rantai aktif (baris yang tidak disebutkan dibiarkan apa adanya), dan aksi **Enable all / Disable all** (`b3bf20f`) membalik semua baris sekaligus. Router melewati baris yang dinonaktifkan saat memeringkat rantai (`router.ts` menyaring berdasarkan `enabled`). Di `GET /api/fallback`, model katalog yang tidak disebutkan rantai dicantumkan sebagai mati dan diperingkat setelah semua baris yang disebut rantai. Inilah yang membuat rantai yang dibangun tangan ("start empty") bisa dipakai sama sekali: halaman menampilkan seluruh katalog, hanya baris yang Anda tambahkan yang menyala.

## Catatan, bukan tabel global

`fallback_config` kini **hanya** rantai untuk instalasi tanpa profil. Begitu ada profil, `profile_models`-nya berwenang dan tabel global dilewati. Menganggap tabel global sebagai cadangan untuk himpunan `profile_models` kosong justru bug yang diperbaiki `e852ff1` — sebelum itu, profil "Start empty" yang baru dibuat menampilkan seluruh katalog sebagai aktif, karena setiap konsumen membaca nol baris sebagai "rantai belum dikonfigurasi" dan diam-diam jatuh ke `fallback_config`.

## Commit

| Commit | Perubahan |
|--------|----------|
| `e852ff1` | **Rantai fallback berarti dirinya sendiri, kosong atau tidak.** `activeChainOrThrow` mengembalikan rantai profil aktif meski tidak ada baris aktif, alih-alih jatuh ke `fallback_config` global. Rantai kurasi kosong kini menolak dengan `400` alih-alih diam-diam mengalirkan ke seluruh katalog. |
| `b3bf20f` | **Izinkan rantai yang dibangun tangan tetap seperti itu.** Rantai bisa dimulai kosong; flag `auto_include_new_models` baru mencegah sinkronisasi katalog mengisi ulang rantai kurasi; tabel rute mendapat Enable all / Disable all. Menutup #895. |
| `8bb2004` | **Manajer rantai bernama di halaman Fallback.** Accordion yang mengecil untuk membuat, mengganti nama, dan menghapus rantai bernama, menampilkan id `auto:<name>` yang dikirim klien. Merujuk #895 #960. |
| `cc1e985` | **Daftar rantai bernama sebagai model `auto:<name>`.** Setiap profil rute kustom muncul di `GET /v1/models` sebagai `auto:<name>` beserta konteks maksimum dan ketersediaannya. Merujuk #895 #880 #960. |
