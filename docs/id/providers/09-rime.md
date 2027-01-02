[English](../en/providers/09-rime.md) · **Bahasa Indonesia**

# Suara Rime

Tambahkan kunci API Rime dari [app.rime.ai](https://app.rime.ai) di halaman Keys,
atau impor `RIME_API_KEY=...`. Tidak ada ID proyek yang dibutuhkan. Validasi kunci
tetap unknown sampai permintaan nyata berhasil: daftar suara publik tidak dapat
memvalidasi kunci, dan pemeriksaan kesehatan tidak membelanjakan kuota suara Anda.

Rime Free mencakup **$50 penggunaan bersama per bulan**, tanpa kartu. Bukan
$50 per model. Lihat [harga terkini](https://www.rime.ai/pricing).

Model datang melalui katalog bertanda: Premium menerima feed langsung; Gratis
menerapkan setiap baris baru setelah masa umur 30 hari yang sudah ada. Menambah
kunci tidak menyuntikkan model atau melewati aturan itu. Rime tidak dapat dipakai
untuk chat atau embedding.

## Teks ke suara

`POST /v1/audio/speech`: pilih `coda` atau `mistv3`, atau gunakan routing audio
normal. Adapter yang diuji mengembalikan **WAV** (`response_format: "wav"`), pada
24 kHz, dengan maksimal 1.000 karakter per permintaan. Nama suara OpenAI standar
dipetakan ke `celeste` untuk Coda atau `cove` untuk Mist v3. ID suara asli diteruskan
tanpa perubahan; adapter saat ini memilih bahasa Inggris. Format yang tidak didukung
gagal secara eksplisit.

## Transkripsi

`POST /v1/audio/transcriptions`: pilih `rime-stt` (slug katalog kami; API asli
tidak punya pemilih model), `auto`, atau `whisper-1` untuk failover STT normal.
Unggah **WAV PCM 16-bit**, mono atau stereo, 8–48 kHz. Adapter menggeser ke mono
dan meresampling ke mono 16 kHz asli tanpa memerlukan ffmpeg. Unggahan MP3 terkompres,
AAC, WAV float dan PCM mentah ditolak sebelum audio dikirim.

Bahasa: `en` (default) dan `es`. JSON, teks dan JSON verbose menggunakan pemformat
rute yang sudah ada. Rentang waktu subtitel asli, prompt dan temperature tidak nol
tidak didukung. `done` akhir wajib; teks parsial tidak pernah dilaporkan sebagai
transkripsi berhasil. Batas asli adalah audio terdekode 16 MiB dan sesi 120 detik;
adapter ini membatasi sesinya menjadi 115 detik.

Autentikasi hanya mengarah ke host Rime tetap melalui TLS. Proxy HTTP CONNECT
didukung; proxy SOCKS yang dikonfigurasi atau Fetch Relay secara eksplisit ditolak
untuk STT alih-alih diabaikan. TTS menggunakan transport outbound fetch biasa.
Prism realtime speech-to-speech bukan bagian dari adapter ini.