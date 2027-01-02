[English](../en/providers/02-quotas-and-cooldowns.md) · **Bahasa Indonesia**

# Kuota, cooldowns, dan kesehatan kunci

Paket gratis gagal dalam cara tertentu dan terukur: batas permintaan per menit dan
per hari, anggaran token, batas konkurensi, dan kehabisan kuota total. Gateway
memodelkan semuanya supaya router berhenti membelanjakan upaya fallback pada kunci
yang sudah diketahui habis. Mekanismenya ada di
[`server/src/services/ratelimit.ts`](../../../server/src/services/ratelimit.ts),
[`server/src/services/provider-quota.ts`](../../../server/src/services/provider-quota.ts),
[`server/src/services/cooldown-probe.ts`](../../../server/src/services/cooldown-probe.ts),
[`server/src/services/health.ts`](../../../server/src/services/health.ts), dan parser
back-off bersama di [`server/src/providers/base.ts`](../../../server/src/providers/base.ts).

## Jendela batas rate (RPM/RPD)

Setiap baris model katalog membawa kolom `rpm_limit` / `rpd_limit`. Sebelum
mendistribusikan sebuah upaya, router memeriksa jendela bergeser ber kunci
`platform:modelId:keyId:rpm` (menit) atau `...:rpd` (hari). Jendela hari adalah 24
jam bergeser, kecuali Google, yang jendela harian berreset tengah malam waktu
Pacific:

- Sebuah permintaan hanya diterima bila `recorded + in-flight < limit` — menghitung
  sewa in-flight (di bawah) menutup persaingan saat N permintaan konkuren semuanya
  membaca penghitung yang sama sebagai belum terpakai.
- Jendela ada di memori dan tersimpan; bila DB tidak tersedia, router kembali
  menjumlahkan kunci jendela di memori.

## Anggaran token (TPM/TPD)

`tpm_limit` / `tpd_limit` bekerja sama dengan token yang diestimasi: sebuah permintaan
menghitung terhadap jendela token per menit/hari hanya bila `used + in-flight tokens
+ estimate` masih di bawah batas. Karena beberapa penyedia menampilkan RPD generus
padahal TPM sangat kecil (kode menyebut groq `gpt-oss-120b`: rpd 1000 padahal tpm
8000), pemeriksaan token harian juga memasang cap turunan agar ledakan besar satu
tidak bisa menghabiskan anggaran hari dalam hitungan detik.

## Pool lintas platform

Jendela per model tidak melihat plafon tingkat akun: OpenRouter mengukur rute `:free`
sebagai satu pool, Google mengukur per proyek, NVIDIA NIM mengukur pool kredit
(~40 permintaan/menit untuk semua model terlepas dari baris per model). Model `:free`
UnoRouter berbagi cap lintas akun per menit (ledakan permintaan paralel memicu 429
pada setiap model `:free` selama beberapa menit). Paket Gratis xKiro menegakkan anggaran
5M token/hari lintas akun untuk semua model Gratis (keluarga Mistral, MiniMax,
DeepSeek). `inferPoolForPlatform` memetakan platform ke pool bersama
(`openrouter::free`, `google::project`, `groq::account`, `nvidia::credit-pool`,
`unorouter::free`, `xkiro::free`, ...) dan setiap pool mendapat gate agregat sendiri,
sehingga fan-out `(models × rpd)` tidak lagi menghasilkan 429 mendadak.

## Sewa konkurensi

- **Sewa (lease)** membuat permintaan in-flight terlihat: setiap upaya didistribusikan
  memperoleh sewa lalu melepasnya setelah upaya selesai (pelepasan idempoten; sewa
  yang bocor dipangkas berdasarkan umur). Tanpa sewa, penghitung hanya ditulis
  *setelah* pemanggilan penyedia yang di-tunggu, sehingga aliran paralel akan menembus
  batas dan mengumpulkan 429 nyata.
- **Batas konkurensi opsional**: disetel di dasbor (Models, More options), untuk
  setiap kunci atau untuk satu penyedia; nilai tersimpan unggul atas variabel lingkungan
  di bawah. Bila kunci sudah di batas, kunci atau model Gratis lain menjawab. Jika
  tidak ada yang Gratis, permintaan menunggu sampai 30 detik untuk slot gagal daripada
  error. Mengapa off secara default: sebagian besar paket Gratis mengukur permintaan
  per menit, bukan paralelisme, sehingga membatasi secara default akan menyerialkan
  penyedia tanpa manfaat. `MAX_CONCURRENT_REQUESTS_PER_KEY_<PLATFORM>` (per platform)
  atau `MAX_CONCURRENT_REQUESTS_PER_KEY` (cadangan) mengaktifkan cap per kunci yang
  diperiksa terhadap jumlah sewa live. Justru tidak ada tabel per-platform bawaan:
  penyedia yang berperilaku begitu tidak didokumentasikan cukup rinci untuk
  menyatakan angka.

## Cooldowns

429 memblokir pasangan model+kunci itu selama periode:

| Mekanisme | Durasi | Catatan |
| --- | --- | --- |
| Cooldown sementara | 90s | 429 dari jendela per menit; pulih dalam ~satu jendela. |
| Tangga eskalasi | 2m → 10m → 1j → 1 hari | Jejak dihitung atas jendela 24 jam bergeser; kuota harian yang benar-benar habis mengisolasi kunci sampai selesai hari itu alih-alih melintasi cooldown pendek. Permintaan berhasil menghapus penghitung jebakan. |
| Plafon batas tak diketahui | dibatasi 10m | Bila kehabisan diabaikan (ditebak) bukan diukur, penyandian dibatasi karena putusannya tebakan. |
| Pembayaran diperlukan (402) | 1 hari | Di luar kredit. |
| Model dilarang (gate tier 403) | 1 hari | Kunci valid, model dibatasi ke tier lebih tinggi. |
| Kuota harian habis (error eksplisit) | sampai tengah malam UTC berikutnya | Retry-After penyedia menang. Google menunggu sampai tengah malam waktu Pacific. |
| Error endpoint lokal | 5s | Tidak pernah masuk tangga. |
| Gagal autentikasi (401) | dibekalkan sampai siklus kesehatan berikutnya | ~5 menit. |

**Plafon operator (#952).** Endpoint relay sering mengembalikan "busy" atau "saldo
kekurangan" untuk alasan transien, dan beberapa di antaranya per kunci dapat menurunkan
seluruh pool ke penyandian sehari-hari. Halaman Fallback → opsi routing → *Cooldown
otomatis terpanjang* (`routing_cooldown_ceiling_ms`, `PUT /api/fallback/routing
{"cooldownCeilingMs"}`) membatasi tangga eskalasi pada 10 menit, 1 jam, atau 6 jam.
Ini membatasi cooldown rate-limit saja: waktu ulang yang dinyatakan penyedia
(Retry-After, reset kuota harian) tidak pernah dipendekkan, dan penyandian 402/403
(kurang kredit, model tidak di tier kunci) selalu sehari (#2400). **Clear all** pada
panel *Router pressure* (`DELETE /api/fallback/penalty-inspector`) menghapus sekaligus
setiap cooldown, penalti skor, penghitung tangga, dan rangkaian kegagalan lintas
kunci; reset per kunci (`DELETE /api/keys/:id/cooldowns`) tetap untuk kasus bedah.

### Asal-usul dan pemulihan awal berbasis probe

Cooldowns mencatat mengapa ada (`heuristic`, `authoritative`, `credit`, `tier`,
`checkin`; `checkin` adalah cek situs harian APINex). Hanya penyandian `heuristic`
yang tebakan dan sering melewati masa gangguan; fakta yang dinyatakan penyedia
(expirsi Retry-After eksplisit, reset kuota harian) dan penyandian kredit/tier tidak
pernah di-probe karena probe validasi kunci yang lahir tidak membuktikan apa pun
soal mereka.

Pekerjaan cooldown-probe memindai setiap 60s dan memvalidasi ulang kunci yang masak
probe untuk menghapus cooldown heuristik lebih awal:

- masak hanya setelah separuh penyandian lewat, dan hanya bila tersisa >60s
  (mem-validasi penyandian yang hampir habis membuang satu pemanggilan validate);
- probe gagal tidak memperpanjang penyandian — ia menjadwalkan probe berikutnya lebih
  jauh (penggandangan 2m, dibatasi 15m);
- probe bebas efek samping bagi pencatatan kesehatan, tersusun setelah restart, dan
  dianggarkan per pass (`COOLDOWN_PROBE_MAX_PER_PASS`, default 3);
  `COOLDOWN_PROBE_DISABLED=1` mematikan pekerjaannya;
- unit probe adalah KUNCI, bukan model: satu hasil `validateKey` bukti untuk setiap
  cooldown heuristik yang dipegang kunci itu.

## Back-off dari header dan badan error (#798)

Sebelum #798, penyedia yang menyatakan tepat kapan harus kembali mendapat tangga
heuristik yang sama seperti penyedia yang tidak menyatakan apa pun, karena badan error
dipelat menjadi string pesan sebelum mencapai router. Sekarang setiap adapter membangun
error lewat `providerHttpError`, yang menangkap:

1. **Header `Retry-After`** — delta-detik atau tanggal HTTP, diparse sekali (parser
   bersama di `providers/base.ts`) dan tetap kanal menang ketika dua sumber ada.
2. **Penundaan yang dinyatakan di dalam badan error**:
   - bidang terstruktur: Gemini menjawab 429 dengan `error.details[]` yang membawa
     `google.rpc.RetryInfo` yang `retryDelay`-nya membaca `"17s"`; badan dijalankan
     dengan kedalaman dibatasi (maks kedalaman 6) mencari bentuk
     `retryDelay` / `retry_after` / `retryAfterSeconds`, lebih awet lintas penyedia
     daripada jalur eksak;
   - prosa: frasa berjangkar seperti "try again in 30 seconds" atau "retry after
     2m" — berjangkar agar angka yang tak berhubungan di pesan error tak pernah
     disalahartikan sebagai back-off.
3. Semua penundaan yang diparse dibatasi 24 jam agar petunjuk yang rusak/jahat tidak
   bisa menjebak kunci selamanya.

Hanya angka yang disimpan — bukan badan — jadi tidak ada yang tambah masuk log atau
jejak upaya. Uji: [`server/src/__tests__/providers/stated-retry.test.ts`](../../../server/src/__tests__/providers/stated-retry.test.ts).

## Pemeriksaan kuota yang dilaporkan penyedia (#1403)

Header dan badan error hanya menampilkan kuota ketika permintaan kebetulan membawanya.
Penyedia dengan **endpoint info kunci** (GET `/api/v1/key` OpenRouter mengembalikan
saldo kredit `limit` / `limit_remaining` kunci; GET `/v1/user/info` SiliconFlow
mengembalikan `totalBalance`/`balance` akun dalam CNY sebagai string angka) dapat
ditanya langsung, dan sekarang diadakan: `BaseProvider.fetchQuota()` adalah probe opsional
yang mencatat apa yang dilaporkan penyedia sendiri sebagai observasi
`source: 'quota_api'` (kepercayaan 1.0). Pass kesehatan menempelkan probe hanya pada
putusan **sehat**, paling sekali per 15 menit per kunci (`QUOTA_POLL_INTERVAL_MS`),
fire-and-forget dan diam bila gagal: probe kuota yang error atau time-out tidak
menyatakan apa pun tentang kunci dan tidak pernah mengubah putusan kesehatan. Penyedia
mendaftarkan endpointnya sebagai spesifikasi `quotaProbe` (URL + bidang JSON yang
membawa limit/remaining); spesifikasi boleh menghilangkan `limitFields` bila penyedia
hanya melaporkan saldo. Penyedia tanpa spesifikasi tidak menanggung jaringan apa pun.
Inilah yang mengisi saldo langsung di dasbor untuk pool yang tidak mengirim header
rate-limit tingkat token, mengganti tebakan label teks `parseBudget` atas teks katalog.

## Pemeriksaan kesehatan tidak boleh membelanjakan kuota meteran (#882)

Kesehatan menjalankan pass terjadwal setiap 5 menit (±20% jitter, kunci yang divalidasi
lebih baru dari 3,5 menit dilewati, konkurensi default 8, jarak ≥1 detik antara probe
penyedia yang sama). Ritme itu wajar untuk endpoint validasi Gratis tetapi beracun
di mana validasi sendiri membelanjakan kuota. `HEALTH_CHECK_INTERVAL_MS` (milidetik,
minimum 60000, dibaca saat startup) mengubahnya untuk seluruh instalasi (#1593):

- ModelScope memvalidasi kunci dengan pembuatan chat 1 token berbayar
  (`GET /v1/models` tidak menegakkan autentikasi), membelanjakan kuota magic-grain —
  pada ritme default kira-kira 288 probe berbayar/kunci/hari. Perbaikan (#882): validasi
  berhasil di-cache per kunci untuk `MODELSCOPE_VALIDATE_CACHE_MS` (default 24j).
- `/v1/models` publik Pollinations menjawab 200 bahkan untuk kunci dicabut, sehingga
  validasi menargetkan `/account/key` terautentikasi; AI Horde menganggap endpoint
  yang terjangkau sehat alih-alih membelanjakan slot antrean.
- Gambar AI Horde memakai kunci Horde yang dikonfigurasi bila ada, atau antrean
  anonimnya. Bila Anda meminta `AIO Pixel Art` berdasarkan nama, beri hingga 20 menit
  untuk pekerja sukarela. Routing gambar otomatis mempertahankan timeout dua menit dan
  mencoba penyedia lain yang memenuhi syarat; memutus koneksi membatalkan pekerjaan
  Horde yang tertunda.
- SerpSearch, Exa dan Parallel berkunci tanpa endpoint akun, sehingga pemeriksaan
  kuncinya adalah pencarian tanpa kueri. SerpSearch mencabut akun Gratis pengguna
  atas pencarian kosong itu yang datang setiap 5 menit (#1599). Penyedia seperti itu
  menetapkan `supportsKeyPolling = false`: pass terjadwal memvalidasi kunci sekali
  (saat belum pernah diperiksa), menanyakan lagi kunci yang terparkir di `error` paling
  jam sekali, dan cooldown probe melewatinya. "Check now" / "Check all" manual tetap
  memvalidasi.

Aturan untuk kontributor: **jika `validateKey` membelanjakan kuota meteran, ia perlu
cache atau jalur probe gratis** — lihat [03-adding-a-new-provider.md](03-adding-a-new-provider.md).