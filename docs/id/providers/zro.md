[English](../en/providers/zro.md) · **Bahasa Indonesia**

# Zro oleh MoonMath.ai

Tambahkan kunci API milik Anda di **Keys → Zro / MoonMath.ai**. Buat di
[Zro API keys](https://zro.moonmath.ai/api-keys). Impor file mengenal
`ZRO_API_KEY` dan `MOONMATH_API_KEY`; tidak perlu ID proyek atau kredensial kedua.

URL base kompatibel OpenAI adalah `https://zro.moonmath.ai/v1`. Chat normal dan
streaming, pemanggilan fungsi/tool, dan output JSON diuji nyata pada
12 November 2026 dengan `deepseek-v4.1-flash`. Akun menampilkan kuota harian Gratis,
tanpa saldo prabayar, dan keempat permintaan uji berhasil.

[Penggunaan Gratis direset harian](https://zro.moonmath.ai/pricing), bukan bulanan.
Kuota token/permintaan gratis secara numerik tidak diungkapkan publikasi; jangan
membuat klaim grant per model dari saldo lintas akun. Model lain dan paket pemakaian
bisa berbayar. Bidang `usage.cost` dapat mewakili pemakaian terukur bernominal bahkan
pada Gratis, jadi itu bukan bukti debit kas atau kredit bulanan terpisah.

Validasi kunci memakai `GET /v1/models` yang terautentikasi (kunci hilang dan tidak
valid mengembalikan 401) dan tidak menghasilkan token. Daftar model tidak diimpor
otomatis. Hanya baris katalog tersedia yang disetujui yang dipublikasikan, dengan
akses Premium langsung dan akses Gratis setelah gate 30 hari yang sudah ada. Tidak
ada model yang disuntikkan oleh migrasi aplikasi.

Adapter menerima alias namespace `zro/` yang terdokumentasi, menolak identitas model
respons yang berbeda atau hilang, dan mempertahankan kesalahan upstream untuk
failover router biasa. Adapter tidak beralih ke model berbayar saat rute gratis gagal.

Rujukan: [dokumentasi API](https://zro.moonmath.ai/docs/api).