[English](../en/providers/04-recurring-credit-gateways.md) · **Bahasa Indonesia**

# ElectronHub dan Experiential Labs

Kedua penyedia memakai Chat Completions terautentikasi bearer pada URL base `/v1`
masing-masing. Ketersediaan model dikelola di katalog Oracle bertanda, bukan
disuntikkan di migrasi aplikasi. Kebijakan katalog Premium-sekarang / Gratis-setelah-30-hari
yang sudah ada tidak berubah.

| ID penyedia | URL base | Endpoint validasi kunci | Pendanaan paket Gratis |
| --- | --- | --- | --- |
| `electronhub` | `https://api.electronhub.ai/v1` | `GET /v1/user/me` | Kredit mingguan bersama $0,25, bukan bulanan; hanya rute berbasis kredit non-premium |
| `experiential` | `https://api.experientiallabs.ai/v1` | `GET /v1/models` | 500 kredit bulanan bersama terbitkan pada $0,01 per unit ($5); konfirmasi kelayakan/saldo akun di dasbor penyedia |

Diperiksa 2026-09-06: 23 ID model ElectronHub dan 25 ID model Experiential
mengembalikan teks valid. API akun ElectronHub menampilkan langganan Free dan
pengeluaran dari kredit mingguan tanpa saldo kredit yang dibeli. Autentikasi dan
inferensi Experiential berjalan, tetapi saldo akun hanya tersedia sesi web; inferensi
yang berhasil saja tidak membuktikan apakah akun memakai kredit bulanan, sambutan,
atau kredit yang dibeli. Kedua penyedia tidak tak terbatas dan tidak memberikan
kredit per model.

Daftar model ElectronHub bersifat publik, sehingga validasi memakai endpoint akun
terautentikasinya. Subclass kompatibilitas khususnya menolak bannar proxy-error yang
teramati di dalam respons HTTP-200, termasuk potongan SSE terpisah. Tujuh kandidat
ElectronHub lain yang diuji dikeluarkan dari penambahan katalog.

Subclass kompatibilitas Experiential menghilangkan pengaturan suhu tetap dan top-p
yang tidak didukung di rute Claude tertentu yang menolaknya. Ini terdeteksi oleh uji
adapter langsung dengan setelan sampling dasbor normal, bukan sekadar permintaan API
langsung minimal. Model lain mempertahankan setelan yang didukungnya.

Impor kunci menerima `ELECTRONHUB_API_KEY`, `ELECTRON_HUB_API_KEY`,
`EXPERIENTIAL_API_KEY`, `EXPERIENTIALLABS_API_KEY`,
`EXPERIENTIAL_LABS_API_KEY`, dan `EXPLABS_API_KEY`.

Adapter tidak mengubah setelan penagihan penyedia apa pun. Adapter mengamati pool
kuota bersama dan header respons penyedia; adapter tidak menciptakan kuota kredit atau
token per model. Tetapkan kontrol pengeluaran bersama penyedia sebelum mengaktifkan
top-up berbayar atau routing kunci penyedia milik Anda sendiri.

Sumber: [kredit ElectronHub](https://docs.electronhub.ai/billing/credits),
[akses model](https://docs.electronhub.ai/billing/model-access),
[API akun](https://docs.electronhub.ai/api-reference/usage),
[harga Experiential](https://www.experientiallabs.ai/pricing),
[penagihan](https://platform.experientiallabs.ai/docs/billing),
[referensi API](https://platform.experientiallabs.ai/docs/reference).

## Inferbase dan SimpleLLM

Ditambahkan 9 Oktober 2026. Adapter ini juga menerima baris model hanya melalui
katalog bertanda; menambah kunci tidak mendeteksi atau menyuntikkan daftar berbayar
yang lebih luas.

| Penyedia | Basis API | Validasi kunci baca-saja | Kuota Gratis bersama |
| --- | --- | --- | --- |
| `inferbase` | `https://api.inferbase.ai/v1` | `GET https://api.inferbase.ai/api/v1/inference/credits` | 5.000 permintaan/bulan, juga dibatasi 100 permintaan terkelola dan $0,50 pemakaian model/hari; tanpa kartu |
| `simplellm` | `https://api.simplellm.eu/v1` | `GET /v1/rate-limit` | Permintaan dan token per jam/hari model Gratis, dilaporkan API akun; bukan klaim dolar bulanan |

Impor `INFERBASE_API_KEY` atau `SIMPLELLM_API_KEY`, atau pilih penyedia
bersangkannya di halaman Keys. Saldo terbela yang dibeli nol tetap valid. Kegagalan
autentikasi dibedakan dari kegagalan kuota/server sementara. Identitas model yang
persis diperiksa; dua alias Gratis uji SimpleLLM mungkin melaporkan nama asli yang
known. Kedua adapter tidak mengaktifkan penagihan, membeli kredit, atau otomatis
beralih ke model berbayar. Kontrol pengeluaran di sisi penyedia tetap berlaku.

Inferensi terkelola Gratis Inferbase mengizinkan 8.192 token input dan 1.024 token
keluaran. Adapter menjaga plafon keluaran upstream itu; adapter tidak menetapkan
kuota permintaan FreeLLMAPI baru. SimpleLLM menormalkan string stop skalar menjadi array.

Embedding ElectronHub memakai `/v1/embeddings` dengan pengodean float dan berbagi
dompet mingguan yang sama dengan chat. ID model, dimensi, nilai vektor terhingga
dan indeks batch diperiksa sebelum vektor diterima. Tidak ada baris model embedding
yang disematkan dalam migrasi.

Sumber: [harga Inferbase](https://inferbase.ai/pricing),
[API SimpleLLM](https://simplellm.eu/docs/),
[limit SimpleLLM](https://simplellm.eu/docs/reference/getRateLimit.html),
[embedding ElectronHub](https://docs.electronhub.ai/api-reference/embeddings).