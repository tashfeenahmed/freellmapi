[English](../en/providers/09-groq-speech.md) · **Bahasa Indonesia**

# Suara Groq Orpheus

Gunakan kunci API Groq yang sudah ada di halaman Keys. Katalog bertanda menyediakan
`canopylabs/orpheus-v1-english` dan `canopylabs/orpheus-arabic-saudi` sebagai model
audio, bukan model chat. Tidak ada benih bawaan atau penemuan yang dipicu kunci yang
melewati aturan katalog yang sudah ada (Premium sekarang / Gratis setelah 30 hari).

Panggil `POST /v1/audio/speech` dengan salah satu model atau melalui routing audio
normal. Adapter mengembalikan byte PCM16 WAV yang telah divalidasi
(`response_format: "wav"`). Groq saat ini menerima maksimal 200 karakter per permintaan.
Format lain ditolak secara eksplisit alih-alih mengembalikan file yang salah label.

Ketika `voice` tidak disertakan, atau nama suara OpenAI standar seperti `alloy`
dipakai, adapter memilih `troy` untuk bahasa Inggris dan `fahad` untuk Arab Saudi.
Suara asli didukung untuk model yang bersangkutan; lihat
[daftar suara Groq terkini](https://console.groq.com/docs/text-to-speech/orpheus).

Kuota gratis Groq yang dapat diperbarui bersifat bersama, ditentukan penyedia, dan
harian — bukan klaim kredit bulanan per model. Administrator organisasi Anda harus
mempertimbangkan syarat setiap model di konsol Groq lebih dahulu. Respons yang
meminta syarat tetap dianggap kesalahan upstream; adapter ini tidak pernah
menerima syarat atas nama Anda. Kegagalan HTTP mempertahankan status dan backoff
Retry-After-nya, dan respons sukses yang tidak valid akan beralih melalui router
media yang sudah ada.

Lihat [dokumentasi suara Groq](https://console.groq.com/docs/text-to-speech) dan
[limit rate paket gratis](https://console.groq.com/docs/rate-limits).