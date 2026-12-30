[English](../en/providers/freemodel.md) · **Bahasa Indonesia**

# FreeModel

FreeModel adalah penyedia chat pribadi berbasis kunci milik Anda. Tambahkan kunci
Anda sendiri di **Keys → FreeModel**, atau impor `FREEMODEL_API_KEY` dari berkas
lingkungan. Selesaikan verifikasi Telegram penyedia sebelum membuat permintaan.

Penyedia mengiklankan **1 juta token input/keluaran bersama per bulan**, tanpa
kartu. Ini satu kuota akun untuk semua model, bukan kuota terpisah per model. FreeModel
dapat menggunakan dompet yang difinansikan setelah kuota gratis habis.
**Jaga dompet penyedia tidak difinansikan untuk penggunaan gratis saja.** Aplikasi
tidak menambahkan dana, mengupgrade rencana, atau memverifikasi sisa saldo bulanan.
Header limit rate yang dilaporkan tidak diwakili sebagai saldo bulanan.

Chat teks dan streaming diuji nyata untuk rute katalog pada 5 November 2026. Adapter
mengirim mode streaming eksplisit, menolak identitas model yang hilang/diganti dan
hasil kosong, serta mempertahankan sinyal HTTP/backoff untuk failover normal.
Identitas model yang dikembalikan adalah pernyataan penyedia, bukan verifikasi
mandiri atas bobot model. FreeModel dapat menaikkan permintaan token keluaran di
bawah 2.048 menjadi 2.048; nilai permintaan yang lebih kecil bukan batas keras
yang dienforce penyedia. Tool dan vision belum diiklankan sampai diuji terpisah.

Daftar model bersifat publik, sehingga tidak dapat memvalidasi kredensial. Kunci
diuji oleh permintaan pengguna nyata, bukan probe inferensi otomatis. Model katalog
tidak disuntikkan di aplikasi: Premium menerima pembaruan langsung bertanda dan
Gratis menerimanya melalui gate katalog 30 hari yang tidak berubah. Memerlukan aplikasi v0.16.20 atau yang lebih baru.

## Ketentuan penyedia

FreeModel mendokumentasikan klien OpenAI-compatible kustom dan alur self-hosted.
Ketentuannya juga membangun kembali/redistribusi dan gateway yang bersaing langsung.
Integrasi ini memakai kunci masing-masing pengguna dan tidak menyertakan kredensial
bersama; integrasi ini tidak membuktikan izin untuk mengoperasikan gateway publik
atau yang didistribusikan ulang. Lingkup frasa gateway bersaing masih belum tuntas.
Tinjau ketentuan dan minta persetujuan penyedia bila diperlukan sebelum penggunaan
bersama atau komersial.

- [Kuota gratis](https://freemodel.in/free-ai-api)
- [Klien kustom](https://freemodel.in/docs/coding-agents)
- [Ketentuan](https://freemodel.in/terms)