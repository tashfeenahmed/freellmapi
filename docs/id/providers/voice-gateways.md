[English](../en/providers/voice-gateways.md) · **Bahasa Indonesia**

# Typecast, Cartesia dan SilvR AI

Penyedia ini memakai kredensial Anda sendiri, tersimpan lokal seperti kunci API lain.
Entri model yang diuji datang dari katalog tersedia bertanda, bukan benih bawaan
atau penemuan daftar model. Kebijakan katalog Premium-sekarang / Gratis-setelah-30-hari
yang sudah ada tidak berubah.

| Penyedia | Kuota Gratis bersama yang dapat diperbarui | Adapter |
| --- | --- | --- |
| Typecast | 15.000 kredit/bulan; keluaran non-komersial, atribusi wajib | Suara asli SSFM 3.1/3.0/2.1 |
| Cartesia | 20.000 kredit/bulan lintas TTS/STT; lisensi penggunaan komersial memerlukan rencana berbayar | Suara asli Sonic 3.6/3.5/3 dan transkripsi batch Ink Whisper |
| SilvR AI | $3,50/hari lintas akun, tanpa kartu | Chat kompatibel OpenAI dengan pengecekan identitas respons |

Kuota ini per akun, bukan per model atau kunci API. Menambah banyak suara tidak
membuat klaim tambahan. Ketentuan penyedia tetap berlaku untuk penggunaan lokal.

Untuk suara, gunakan `POST /v1/audio/speech` dengan `response_format: "wav"`.
Nama suara OpenAI standar dipetakan ke suara asli yang diuji; ID suara asli Typecast
atau UUID suara Cartesia juga dapat disertakan. Audio WAV dikembalikan sebagai WAV,
tidak pernah diberi label ulang sebagai MP3. Suara Cartesia default ke bahasa Inggris.

Ink Whisper memakai `POST /v1/audio/transcriptions` dengan berkas dan model
`ink-whisper`. JSON, teks dan JSON verbose didukung; format subtitel asli, prompt,
temperature tidak nol dan Ink-2 realtime-only tidak diimplementasikan.

Tidak ada inferensi yang dijalankan untuk memvalidasi kunci baru yang ditambahkan.
Permintaan nyata pertama menetapkan kesehatan kunci. Permintaan asli memakai endpoint
HTTPS tetap, menolak redirect, membatasi respons, dan mempertahankan kesalahan kuota/
autentikasi untuk router yang sudah ada. Penyedia suara tidak dapat masuk ke pool
routing chat.

Diperiksa pada 14 November 2026:

- [Harga API Typecast](https://typecast.ai/pricing/api/)
- [API native Typecast](https://typecast.ai/docs/api-reference/text-to-speech/text-to-speech)
- [Harga Cartesia](https://www.cartesia.ai/pricing)
- [TTS Cartesia](https://docs.cartesia.ai/api-reference/tts/bytes)
- [STT batch Cartesia](https://docs.cartesia.ai/api-reference/stt/transcribe)
- [Paket gratis SilvR](https://silvrai.net/free)