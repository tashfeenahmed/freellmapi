[English](../en/providers/freetts.md) · **Bahasa Indonesia**

# FreeTTS: teks-ke-suara lokal pribadi

Tambahkan kunci Anda sendiri dari [FreeTTS API Keys](https://freetts.org/dashboard?section=api-keys) di halaman Keys, atau impor `FREETTS_API_KEY` dari berkas lingkungan lokal. Kunci tetap di database terenkripsi lokal Anda. Tidak ada kredensial FreeTTS bersama atau yang dihosting yang disertakan dengan FreeLLMAPI.

Katalog bertanda menyampaikan satu entri audio, `neural-tts`; ini ID mesin logis FreeLLMAPI, bukan pemilih model asli FreeTTS. FreeTTS memilih suara neural melalui parameter `voice`. Suara individual bukan model katalog terpisah. Aturan katalog Premium-sekarang/Gratis-setelah-30-hari yang sudah ada tidak berubah; mengimpor kunci tidak pernah menyuntikkan entri lebih awal.

Panggil endpoint lokal `/v1/audio/speech` dengan `model: "neural-tts"`, `input` teks biasa, `response_format: "mp3"`, dan suara asli opsional seperti `en-US-JennyNeural` atau `en-GB-SoniaNeural`. Default, serta nama suara OpenAI generik seperti `alloy`, memilih Jenny. Adapter hanya meminta MP3, mempertahankan watermark FreeTTS yang diucapkan, dan menolak penggantian atau audio yang tidak valid. Batas permintaan penyedia yang konservatif saat ini adalah 1.000 karakter; angka yang lebih tinggi di dokumen yang saling bertentangan tidak dipahami diam-diam.

FreeTTS mengiklankan karakter gratis bulanan yang dapat diperbarui tanpa kartu. Kedua respons pembuatan terautentikasi pada 11 November 2026 melaporkan batas akun 15.000 karakter; FAQ API juga menyebut 5.000/bulan, jadi periksa akun Anda sendiri dan anggap keduanya bukan kuota terpisah. Semua suara dan penggunaan web/API berbagi kuota itu. Menambah kunci ekstra atau memilih suara lain tidak mengalikan kuota.

**Gratis bersifat pribadi/non-komersial dan berwatermark.** Gunakan kunci Anda sendiri untuk beban lokal yang diizinkan. Operasi lokal bukan penghapusan ketentuan penyedia: jangan mendistribusikan ulang/meproksi akun ini kepada pengguna yang tidak berkaitan, menghapus watermark, atau menyajikannya sebagai TTS komersial tanpa batas. Tinjau [harga](https://freetts.org/pricing), [dokumentasi API](https://freetts.org/developers), dan [ketentuan](https://freetts.org/terms).

Tidak ada pemeriksaan kunci terautentikasi non-pembuatan yang terdokumentasi. Kunci baru tetap unknown sampai permintaan suara pertamanya berhasil; daftar suara publik bukan bukti bahwa kunci bekerja. Adapter membuat berkas lewat API TTS asli dan menuruntuknya hanya dari jalur unduh HTTPS tetap FreeTTS. Adapter tidak pernah mengikuti URL atau redirect yang disediakan respons dengan kredensial Anda. Dukungan chat, transkripsi, gambar atau video tidak dijanjikan.