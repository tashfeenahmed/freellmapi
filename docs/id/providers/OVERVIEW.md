[English](../en/providers/OVERVIEW.md) · **Bahasa Indonesia**

# Gambaran umum integrasi penyedia

## Cakupan

Domain ini mendokumentasikan lapisan penyedia FreeLLMAPI: platform yang dikumpulkan
gateway, cara setiap platform diautentikasi dan diadaptasi, serta cara akuntansi
kuota per kunci, cooldowns, dan pemeriksaan kesehatan membuat paket gratis tetap
dapat dipakai di balik satu API OpenAI-compatible.

Sumber otoritatif adalah [`shared/types.ts`](../../../shared/types.ts) (gabungan
`Platform`), [`server/src/providers/index.ts`](../../../server/src/providers/index.ts)
(registry runtime), dan [`server/src/providers/base.ts`](../../../server/src/providers/base.ts)
(kontrak adapter). Judul katalog publik — 87 penyedia gratis, 736 keluarga model,
1.313 endpoint gratis (±10,1 miliar token/bulan kapasitas terdaftar) — berasal dari
[tabel penyedia di README](../../../README.md); katalog itu sendiri melacak lebih
sedikit platform daripada yang dideklarasikan gabungan tipe karena ada anggota
gabungan yang sudah dipensiun atau didefinisikan pengguna, bukan dikelola katalog.

## Indeks berkas

| Berkas | Deskripsi |
| --- | --- |
| [01-supported-platforms.md](01-supported-platforms.md) | Satu baris untuk bagian platform yang dideklarasikan di `shared/types.ts`: model autentikasi (keyed/keyless), kelas adapter (native/OpenAI-compatible), dan catatan integrasi. Jumlah eksplisit untuk setiap pengelompokan. |
| [02-quotas-and-cooldowns.md](02-quotas-and-cooldowns.md) | Akuntansi jendela RPM/RPD dan TPM/TPD, sewa konkurensi dan batas opsional, tangga cooldown serta kelas asalnya, pemulihan awal berbasis probe, backoff yang diparse dari header `Retry-After` dan badan error (#798), dan alasan pemeriksaan kesehatan tidak boleh membelanjakan kuota meteran (#882). |
| [03-adding-a-new-provider.md](03-adding-a-new-provider.md) | Panduan kontributor: memperluas gabungan `Platform`, memilih adapter, opsi registrasi (timeout, keyless, header tambahan), semantik validasi kunci, kebijakan penyuntikan katalog, dan uji yang diharapkan dikirim penyedia baru. |
| [04-recurring-credit-gateways.md](04-recurring-credit-gateways.md) | ElectronHub dan Experiential Labs: kredit bersama, validasi kunci, perilaku adapter, dan batas penagihan. |

## Konvensi

- Adapter hidup di [`server/src/providers/`](../../../server/src/providers/); setiap platform yang terdaftar di sana langsung muncul di routing `/v1` — tanpa langkah aktifkan terpisah.
- Baris model disuntikkan dua cara: migrasi versi untuk daftar roster saat peluncuran, dan katalog tersedia bertanda (`services/catalog-sync.ts`, dikondisikan pada `hasProvider`) untuk semuanya yang dikelola katalog setelahnya.
- Batas kuota adalah data, bukan kode: kolom `rpm_limit` / `rpd_limit` / `tpm_limit` / `tpd_limit` pada setiap baris model katalog mengendalikan penundaan awal; lihat [02-quotas-and-cooldowns.md](02-quotas-and-cooldowns.md).