[English](../en/providers/03-adding-a-new-provider.md) · **Bahasa Indonesia**

# Menambahkan penyedia baru

Panduan kontributor yang meniru cara 105 platform bawaan yang ada terhubung. Baca
[`server/src/providers/index.ts`](../../../server/src/providers/index.ts) bersama
panduan ini — ia adalah registry sekaligus dokumentasi terbaik untuk pertimbangan
per platform.

## 1. Deklarasikan platformnya

Tambahkan id ke gabungan `Platform` di [`shared/types.ts`](../../../shared/types.ts)
(dengan komentar yang menyebut fakta paket gratis yang bisa Anda pertanggungjawabkan: apa yang gratis, berkala atau promo, butuh kartu atau tidak, dan penghalang pendaftaran apa pun). Gabungan itu harus sinkos dengan daftar izinnya `PLATFORMS` di
[`server/src/routes/keys.ts`](../../../server/src/routes/keys.ts) — enum zod tersebut
mengunci platform mana yang boleh pengguna mendaftarkan kuncinya.

## 2. Pilih adapter

- **Endpoint kompatibel OpenAI** → tanpa kelas baru. Daftarkan `OpenAICompatProvider`
  dengan base URL platform, seperti yang dilakukan groq, cerebras, openrouter, dan
  ~32 platform lain.
- **Perbedaan format kabel** → subclass `BaseProvider` di berkas tersendiri dan daftarkan
  itu. Praktik yang sudah ada:
  - `GoogleProvider` — format kabel Gemini asli;
  - `CohereProvider` / `CloudflareProvider` / `ZhipuProvider` — routing chat kompatibel
    ditambah perilaku bentuk kunci atau deteksi konsol;
  - `PollinationsProvider` / `ModelScopeProvider` — diperlukan karena endpoint daftar
    model publik mereka menjawab 200 bahkan untuk kunci salah, sehingga validasi butuh
    probe berbeda;
  - `AIHordeProvider` — proxy berbasis antrean yang menyimpang dari kontrak OpenAI
    (`max_tokens >= 16`, `stop` hanya array, pemakaian kudos, tanpa tool).

Setiap adapter gratis mendapat: pengaturan timeout/stall (`fetchWithTimeout`, anggaran
byte pertama #584), pembacaan SSE dengan deteksi potongan, ekstraksi `<think>`, dan
pembuatan error lewat `providerHttpError`.

## 3. Daftarkan dengan opsi yang tepat

Di `index.ts`:

```ts
register(new OpenAICompatProvider({
  platform: 'yourplatform',
  name: 'Your Platform',
  baseUrl: 'https://api.example.com/v1',
}));
```

Opsi yang perlu dipertimbangkan, masing-masing dipakai di registrasi nyata:

| Opsi | Kapan | Contoh |
| --- | --- | --- |
| `timeoutMs` | Startup dingin atau reasoning tersembunyi melebihi default (60s untuk `OpenAICompatProvider`, 15s untuk fetch `BaseProvider`); override per pemanggilan tetap lebih unggul. | google 60s, nvidia 180s, ollama/custom 120s |
| `keyless: true` | Paket gratis berjalan anonim. Penyedia menghilangkan Authorization; halaman Keys menyimpan baris penanda sehingga routing memperlakukan platform sebagai terkonfigurasi. | kilo, ovh |
| `extraHeaders` | Penyedia memerlukan header spesifik. | referer/title openrouter; User-Agent bergaya browser untuk routeway/navy di balik Cloudflare |
| `forceSingleToolCall` | Upstream menolak tool paralel. | nvidia (#255) |
| `validateUrl` | Validasi kunci perlu memindai URL berbeda dari `/v1/models`. | kilo memindai `/api/gateway/models` |

Timeout yang dapat diatur lewat env datang otomatis via `PROVIDER_TIMEOUT_<PLATFORM>` (#547).

## 4. Lakukan validasi kunci dengan benar

`validateKey` mengembalikan boolean atau `{ valid: false, error }`. Gunakan helper
turunan `validationResult(res)` untuk mengubah 401/403 menjadi kegagalan diagnostik
yang membawa alasan upstream. Tiga aturan keras yang dipelajari di produksi:

1. **Jangan percaya endpoint model publik sebagai bukti kunci valid**
   (pollinations #608, modelscope): jika `GET /v1/models` menjawab 200 tanpa
   autentikasi, indikasikan sesuatu yang terautentikasi sebagai gantinya.
2. **Jika validasi membelanjakan kuota meteran, simpan cache atau cari probe gratis**
   — lihat [#882](02-quotas-and-cooldowns.md#pemeriksaan-kesehatan-tidak-boleh-membelanjakan-kuota-meteran-882).
   Pemeriksaan kesehatan berjalan setiap ±5 menit terhadap setiap kunci tersimpan
   (`HEALTH_CHECK_INTERVAL_MS` mengubahnya untuk seluruh instalasi).
3. **Jika satu-satunya pemeriksaan adalah permintaan malformasi ke endpoint berbayar**
   (pencarian kosong, tubuh yang ditolak API), timpa `supportsKeyPolling` untuk
   mengembalikan `false` sehingga pass kesehatan mengirimkannya sekali per kunci
   alih-alih setiap pass. Penyedia membaca permintaan malformasi berulang sebagai
   penyalahgunaan: SerpSearch mencabut akun karena itu
   ([#1599](02-quotas-and-cooldowns.md#pemeriksaan-kesehatan-tidak-boleh-membelanjakan-kuota-meteran-882)).

## 5. Suntikkan katalog secara sengaja

Baris model datang dari dua tempat, dan memilih salah satu yang salah akan bocor
model berbayar ke pengguna gratis:

- **Migrasi versi** (`migrateModelsV<N>`) untuk daftar gratis yang dikonfirmasi
  dokumen dan didistribusikan ke setiap biner (opencode V18, ovh V26).
- **Katalog tersedia** lewat `services/catalog-sync.ts` (dikondisikan pada
  `hasProvider`) bila ketersediaan sebaiknya dikelola di tengah — biasanya premium
  sekarang, gratis setelah gate umur 30 hari. Baris tidak pernah disuntikkan dari
  daftar pihak ketiga tanpa verifikasi langsung: id model yang salah ditangkap
  pemeriksaan kesehatan, bukan dikirim sebagai default.

Jika platform tidak mengumumkan batas, set `null` daripada menebak; jalur cooldown
untuk batas tak diketahui membatasi penyandian pada 10 menit justru karena tebakan
bukan pengukuran.

## 6. Uji

Kirim uji di bawah [`server/src/__tests__/providers/`](../../../server/src/__tests__/providers/)
mengikuti pola yang ada (lihat `cn-providers.test.ts` untuk sekelompok registrasi
OpenAI-compat): klaim bentuk permintaan keluar (URL, lokasi header autentikasi, header),
normalisasi respons, dan anomali yang Anda perkenalkan. Jalankan rantai penuh dengan
`npm test` dari akar repositori — lihat [docs/testing](../testing/OVERVIEW.md).

## Daftar periksa

- [ ] Gabungan `Platform` + daftar izinn `routes/keys.ts` `PLATFORMS` diperbarui bersama
- [ ] Registrasi di `providers/index.ts` dengan pilihan timeout/header/keyless yang bisa dipertanggungjawabkan
- [ ] `validateKey` terbukti terhadap badan 401/403 nyata dan jebakan endpoint publik
- [ ] Klaim paket gratis diverifikasi langsung (tanggal dan pengamatan dalam komentar, seperti sisa `index.ts`)
- [ ] Keputusan penyuntikan katalog diambil eksplisit (migrasi vs katalog tersedia vs tidak ada)
- [ ] Uji penyedia ditambahkan; `npm test` akar hijau