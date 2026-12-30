[English](../en/troubleshooting/01-common-issues.md) · **Bahasa Indonesia**

# Masalah umum

## Kontainer Docker tidak dapat menjangkau penyedia

**Gejala:** `ECONNREFUSED` atau waktu tunda ke `127.0.0.1:11434` (Ollama) atau `localhost`
dari dalam kontainer, tetapi host bisa menjangkau mereka.

**Penyebab:** `127.0.0.1` di dalam kontainer adalah kontainer itu sendiri, bukan host.
Lihat jebakan container-cannot-reach-providers di `deployment/01-docker.md`.

**Perbaikan:** gunakan `host.docker.internal` (Docker Desktop) atau `172.17.0.1` /
IP LAN host (Linux), dan pastikan proxy (Clash/v2rayN/sing-box) mendengarkan di
`0.0.0.0` bukan `127.0.0.1`. Pemetaan `host-gateway` Compose:
`extra_hosts: ["host.docker.internal:host-gateway"]`.

**Diagnosis:** gambar tidak punya `curl`, jadi pakai Node:
`docker compose exec freellmapi node -e "fetch('http://host.docker.internal:11434/api/tags').then(r=>console.log('ok',r.status)).catch(e=>console.log('fail',e.cause?.code||e.message))"`.

## Rantai kosong `400`

**Gejala:** `POST /v1/chat/completions` mengembalikan `400` "The active fallback chain
'<name>' has no enabled models." (atau `Profile '<name>' has no enabled models.` untuk
`auto:<name>`).

**Penyebab:** rantai fallback aktif ada tetapi tidak ada model yang diaktifkan sejak
`e852ff1`/`b3bf20f` — rantai kosong sekarang otoritatif, bukan diam-diam jatuh kembali
ke katalog.

**Perbaikan:** buka halaman `Fallback` → aktifkan model di rantai aktif, atau set
`profiles.auto_include_new_models=1`, atau pindah profil aktif. Lihat `fallback/01-named-chains.md`.

## Guard loopback fetch-relay

**Gejala:** Menyimpan URL Fetch Relay di dasbor mengembalikan `400` "Fetch Relay URL must
use https, or http only for a loopback relay."; dengan `PROXY_MODE=fetch-relay` dari
lingkungan, server mencatat teks yang sama saat boot.

**Penyebab:** `fetchRelayUrlError` menerima URL `https://`, dan `http://` hanya untuk
host loopback (`localhost`, `127.x.x.x`, `::1`; `isLoopbackRelayHostname`), karena
kunci penyedia dan token relay bertolak di dalam permintaan yang di-relay. Saat boot,
`enforceRelayUrlPolicy` hanya memperingatkan tentang relay remote ber-http polos, dan
URL non-http(s) seperti `socks5://` jatuh ke proxy maju dengan peringatan.

**Perbaikan:** gunakan URL publik `https://relay.example.workers.dev`, atau
`http://127.0.0.1:<port>` untuk relay lokal. Lihat `server/src/lib/proxy.ts`
(`fetchRelayUrlError`, `enforceRelayUrlPolicy`) dan `proxy/01-fetch-relay.md`.

## Konflik idempotency `409`

**Gejala:** `409` dengan pesan error `idempotency_key_conflict` saat mencoba lagi.

**Penyebab:** `Idempotency-Key` yang sama dikirim dengan fingerprint berbeda
(`model`/`messages`/`temperature`/`top_p`/`max_tokens`/`tools`/`tool_choice` atau opsi
generasi lain seperti `stop` berbeda). Lihat `api/02-idempotency.md`.

**Perbaikan:** gunakan UUID baru untuk setiap permintaan yang berbeda, atau ulangi tubuh
yang identik. Jendela in-flight TIDAK dide-duapkan (`95bc46f`) — penulisan ulang
konkuren dengan kunci yang sama masih bisa bersaing.

## Panel kuota tampak usang atau tertunda peringkat

**Gejala:** Panel kuota lambat diperbarui atau menampilkan banyak baris.

**Perbaikan:** `QUOTA_OBSERVATIONS_RETENTION_DAYS=30` /
`QUOTA_OBSERVATIONS_MAX_ROWS=200000` memangkas harian dalam potongan `5k`/`250ms`
(`4a8f095`); pastikan DB ada di volume cepat. Periksa `server/src/services/request-retention.ts:68-137`
dan `provider-quota.ts:532-586` pengambilan `LIMIT 1` yang berkorelasi.

## Kode reset password tidak terlihat (desktop)

**Gejala:** `POST /api/auth/forgot-password` mencetak kode sekali pakai tetapi aplikasi
desktop tidak menampilkannya.

**Penyebab:** Electron yang diluncurkan dari Finder/Explorer tidak punya `stdout` yang
terhubung.

**Perbaikan:** Buka tray → `Open Logs Folder` → `freeapi.log`
(`tee` `desktop/src/logger.ts`, `installFileLogger` sebelum boot server). Atau gunakan
`docker logs`.

## Windows: koneksi localhost macet dengan BBR / BBR2

**Gejala:** FreeLLMAPI berjalan, tetapi alat coding dan klien lain di komputer yang sama
macet atau timeout pada `127.0.0.1` / `localhost`. Jawaban berhenti setelah kata pertama.
Pada versi desktop sebelum 0.16.90 jendela dasbor juga bisa tetap hitam.

**Penyebab:** Windows 11 (build 26100 dan serupa) kehilangan pesan di dalam komputer
dua pengaturan bertemu: penyedia kepadatan BBR2, yang dipicu oleh banyak alat dan
panduan "network optimiser", dan MTU loopback besar, yang aktif secara default.
Pesan kecil pertama pada satu koneksi tiba dan yang berikutnya tidak. Semua program
yang memakai localhost terpengaruh, bukan hanya FreeLLMAPI.

**Pemeriksaan:** Buka menu tray, lalu `Open Logs Folder`, dan cari `[loopback]` di
`freeapi.log`. Aplikasi desktop menguji ini di setiap saat start. Atau lihat setelan di
PowerShell:

```powershell
Get-NetTCPSetting | Format-Table SettingName, CongestionProvider -AutoSize
netsh int ipv4 show global
netsh int ipv6 show global
```

`BBR2` di daftar pertama bersama `Loopback Large Mtu : enabled` adalah kombinasi
yang salah.

**Perbaikan:** Buka PowerShell sebagai administrator dan matikan MTU loopback besar.
Ini bekerja seketika, tanpa restart, dan Anda dapat mempertahankan BBR2:

```powershell
netsh int ipv4 set global loopbacklargemtu=disabled
netsh int ipv6 set global loopbacklargemtu=disabled
```

Untuk kembali, gunakan `enabled` pada dua perintah yang sama. Setelan ini untuk
seluruh komputer dan hanya memengaruhi lalu lintas di dalamnya. FreeLLMAPI tidak
mengubahnya untuk Anda.

Anda juga bisa mematikan BBR2. Ubah semua templat yang menampilkannya, karena templat
`Internet` saja tidak cukup:

```powershell
foreach ($t in 'Internet','InternetCustom','Datacenter','DatacenterCustom','Compat') { netsh int tcp set supplemental template=$t congestionprovider=cubic }
```

**Referensi:** [Microsoft Q&A: Fix BBR2 bugs on Windows 11](https://learn.microsoft.com/en-us/answers/questions/3879946/fix-bbr2-bugs-on-windows-11), [Windows BBR2 loopback reproduction](https://github.com/sentinelb51/win-bbr).

## Windows: "Smart App Control blocked an app that may be unsafe"

**Gejala:** Pada Windows 11 dengan Smart App Control aktif, installer
`FreeLLMAPI-Setup-*.exe` (atau aplikasi yang dipasangnya) diblokir dengan "could not
verify the publisher" dan tidak ada tombol "Run anyway" (#1933).

**Penyebab:** `.exe` GitHub tidak bertanda kode. Smart App Control hanya menjalankan
berkas yang sudah dipercaya awan Microsoft atau yang memuat tanda tangan dari otoritas
sertifikasi tepercaya, dan tidak ada pengecualian per aplikasi.

**Perbaikan:** Pasang FreeLLMAPI dari **[Microsoft Store](https://apps.microsoft.com/detail/9PBN6G8K2B7F)**:
Store menandai paketnya, jadi berjalan dengan Smart App Control aktif, dan Store
memperbaruinya. Docker Desktop juga berfungsi (lihat `install/01-install.md`). Mematikan
Smart App Control juga berfungsi, tetapi pada beberapa build Windows tidak bisa diaktifkan
kembali tanpa memasang ulang Windows.

Bila Store sendiri gagal mengunduh atau memasang aplikasi (misalnya "Something went
wrong" setelah mereset cache Store), pasang langsung dari [rilis terbaru](https://github.com/tashfeenahmed/freellmapi/releases/latest)
alih-alih: `FreeLLMAPI-Setup-<version>.exe` (instalator) atau `FreeLLMAPI-<version>-win.zip`
(portabel; buka zip dan jalankan `FreeLLMAPI.exe`). Dengan Smart App Control mati,
tautan SmartScreen "Windows protected your PC" bisa dilewati dengan **More info →
Run anyway** (#2141).

Paket Store dibangun oleh `npm --prefix desktop run dist:store` di Windows dan oleh langkah
"Package Microsoft Store MSIX" pada workflow rilis; pekerjaan `store` menyiapkannya
saat variabel repositori `MSSTORE_SUBMIT` adalah `draft` atau `auto`. Microsoft
mengesahkan setiap versi Store, yang memakan satu hingga tiga hari, sehingga salinan
Store bisa tertinggal satu atau dua rilis dari GitHub. Pekerjaan `store` tidak
menggantikan penyerahan yang masih dalam pengesahan, dan workflow "Microsoft Store
catch-up" mengirim rilis terbaru begitu Store bersih (#2103).

## Windows: Microsoft Defender melaporkan `Trojan:Win32/Wacatac.B!ml`

**Gejala:** Setelah Anda memasang atau membuka FreeLLMAPI di Windows, Microsoft Defender
menampilkan `Trojan:Win32/Wacatac.B!ml` dan mengkuaranten `FreeLLMAPI.exe`, pintu
mulai dan pintasan desktop, serta proses FreeLLMAPI yang berjalan. Deteksi yang sama
bisa muncul untuk salinan Microsoft Store, karena paket Store memuat `FreeLLMAPI.exe`
yang sama (#2179).

**Penyebab:** Akhiran `!ml` berarti deteksi berasal dari model pembelajaran mesin
Defender, bukan tanda tangan ancaman yang diketahui. Model-model ini sering menandai
aplikasi Electron baru yang tidak bertanda. `FreeLLMAPI.exe` adalah `electron.exe`
Electron standar dengan ikon dan teks versi kami ditambahkan. `.exe` GitHub tidak
bertanda kode, dan setiap rilis punya hash berkas baru, sehingga setiap rilis mulai
tanpa reputasi.

Untuk v0.16.55 kami membandingkan berkas rilis dengan sumbernya:

- Instalator dan zip di halaman rilis adalah berkas yang persis sama dengan yang dibangun
  [jalankan GitHub Actions](https://github.com/tashfeenahmed/freellmapi/actions/runs/46302833938)
  publik dari tag `v0.16.55`.
- `FreeLLMAPI.exe` memiliki kode yang sama dengan `electron.exe` Electron 38.8.6 dari
  rilis Electron itu sendiri. Hanya bagian sumber daya (ikon, teks versi, checksum asar)
  yang berbeda. JavaScript yang dibundel cocok dengan build sumber bertanda, dan modul
  asli yang dimuat aplikasi cocok dengan rilis upstream mereka.
- `FreeLLMAPI.exe` di paket Store adalah berkas yang sama dengan di zip GitHub
  (SHA-256 `1cc2975f47ae8fd6086bd3ad46e75c67f0a4d4f70a860d8eea37de4a9fa85536` untuk
  v0.16.55).

Kami melaporkan deteksi ini kepada Microsoft sebagai false positive. Sampai Microsoft
memperbarui definisinya, deteksi itu bisa muncul lagi.

**Periksa unduhan Anda:** ambil SHA-256 berkas yang Anda unduh dan bandingkan dengan
bagian **SHA-256 checksums** di halaman rilis, `SHA256SUMS.txt`, atau nilai yang
dicatat GitHub untuk rilis itu (lihat juga panduan singkat
[Windows security warnings and download verification](../install/04-windows-warnings.md)):

```powershell
Get-FileHash .\FreeLLMAPI-Setup-0.16.55.exe -Algorithm SHA256
```

Bidang `digest` setiap berkas di
`https://api.github.com/repos/tashfeenahmed/freellmapi/releases/tags/v0.16.55` harus
menampilkan nilai yang sama (misalnya `sha256:5ac27d3f98c87aa1fbe4a2b87e52ac9e189664ea9b5d0894c4bbd95618f98867`
untuk `FreeLLMAPI-Setup-0.16.55.exe`). Ubah versi di perintah dan URL untuk rilis lain.
Bila nilai berbeda, jangan jalankan berkasnya. Unduh lagi hanya dari
[halaman rilis](https://github.com/tashfeenahmed/freellmapi/releases).

**Pulihkan aplikasi (hanya setelah pemeriksaan di atas):** Anda butuh hak admin di PC.

1. Buka **Windows Security** → **Virus & threat protection** → **Protection history**.
2. Pilih item `FreeLLMAPI.exe` yang dikarantina, lalu **Actions** → **Restore**.
3. Defender kemudian menampilkan item baru **Threat found - action needed** untuk berkas
   yang sama. Pilihnya dan pilih **Allow on device**.

Pulihkan setiap item yang dikarantina (aplikasi dan pintasannya). Bila Defender menghapus
berkasnya alih-alih mengkuaranten, pasang aplikasi lagi lalu izinkannya. Lihat halaman
[Protection history](https://support.microsoft.com/windows/protection-history-f1e5fd95-09b4-46d1-b8c7-1059a1e09708)
Microsoft untuk detail. Riwayat perlindungan menyimpan kejadian hanya dua minggu.

**Bantu kami:** bila Anda melihat deteksi ini, tambahkan nama deteksi Defender, versi
definisi Defender, dan versi FreeLLMAPI ke masalah itu. Ini membantu laporan ke Microsoft.

## Pemeriksaan pembaruan tidak menampilkan pembaruan / build tanpa tanda tidak otomatis diperbarui

**Gejala:** Pemeriksa dasbor menampilkan `latest > running` tetapi `Squirrel.Mac`
menolak, atau auto-update DMG gagal.

**Penyebab:** `Squirrel.Mac` memverifikasi tanda tangan kode. `npm run dist` lokal
tanpa sertifikat yang tidak bertanda menghasilkan aplikasi tetapi tidak ada feed
pembaruan valid (`desktop/02-logging-and-updates.md`). DMG perlu re-stamp lewat
`refresh-mac-update-metadata.mjs` setelah `Apple stapler`.

**Perbaikan:** Unduh rilis bertanda dari GitHub Releases, atau tanda dengan `CSC_*` /
`APPLE_ID`.

## Reverse proxy `TRUST_PROXY` tidak melihat IP klien asli

**Gejala:** Analitik / pembatasan rate menampilkan `127.0.0.1` bukan klien asli.

**Penyebab:** `TRUST_PROXY` default `false` (tanpa peretasan).

**Perbaikan:** `TRUST_PROXY=1` untuk satu reverse proxy (Caddy/nginx/Traefik di host
yang sama), atau daftar CIDR (`TRUST_PROXY=100.64.0.0/10,192.168.1.10`). Lihat
`env/01-variables.md` `TRUST_PROXY` + `server/src/lib/config.ts:117-135` `parseTrustProxy()`.

## Claude Code menyusun ulang dekat 105k token

**Gejala:** Claude Code melalui FreeLLMAPI menampilkan konteks sekitar 105k
(`/context` menampilkan `… / 104.9k`). Pada proyek besar ia menyusun ulang pada
prompt pertama atau kedua. (#2122, #2087)

**Penyebab:** Connect dan `setup-claude` mengatur `CLAUDE_CODE_AUTO_COMPACT_WINDOW` ke
`context_window` dari `auto`. Nilai itu adalah jendela yang dipegang sebagian besar model Anda
(median atas, #1717), dibagi margin keamanan router 1,25. Banyak model Gratis punya
131.072 token, jadi nilainya 131.072 / 1,25 = 104.857. Claude Code lalu menyisakan
sekitar 33k bebas untuk jawabannya dan buffer, sehingga menyusun ulang pada sekitar 72k.
Beberapa model 1M di pool tidak mengubah median.

**Mengapa tidak selalu jendela terbesar:** Di atas median, hanya model jendela besar
Anda yang bisa melayani permintaan. Bila mereka batas rate (misalnya paket Gratis
Gemini dengan 20 permintaan sehari), permintaan gagal, dan penyusunan ulang percakapan
yang panjang juga gagal. Penyusunan ulang di median membuat sesi tetap di model yang
Anda miliki banyak.

**Perbaikan:** Bila model jendela besar Anda punya kuota cukup, atur ukuran Claude Code
menurut mereka:

```bash
npx freellmapi setup-claude --url http://localhost:3001 --context-window max
# or for one session:
npx freellmapi launch --context-window max
```

`max` memakai `max_context_window` pada entri `auto` dari `GET /v1/models`: jendela
terbesar di antara model aktif rantai yang diaktifkan, mendukung tool, dan punya kunci,
setelah margin 1,25 dan batas token per menit model. Nilainya bisa lebih rendah dari
default bila model besar tidak mendukung tool atau batas token per menitnya kecil.
`setup-claude` mencetak jendela yang ia tulis, dan yang lebih besar bila ada. Anda
juga dapat memberi angka (`--context-window 400k`). Claude Code tidak menerima nilai
di bawah 100k. Prompt di atas jendela median kemudian hanya pergi ke model yang bisa
menyimpannya. Jalankan perintah lagi bila Anda menambah atau menghapus kunci untuk
model jendela besar.

## Claude: "Zip file contains path with invalid characters"

**Gejala:** Claude (claude.ai atau Claude Desktop) menampilkan pesan ini setelah Anda
mengunggah zip dan mencoba memasangnya. (#2178, #2176)

**Penyebab:** Pesan itu berasal dari layar unggah skill/plugin Claude, bukan dari
FreeLLMAPI. FreeLLMAPI bukan skill, plugin atau ekstensi, jadi tidak ada berkasnya
yang dimaksudkan diunggah ke Claude.

**Perbaikan:** Jangan unggah FreeLLMAPI ke Claude. Hubungkan Claude Desktop ke keduanya
dengan URL dan kunci, seperti pada
[Claude Desktop (third-party gateway)](../clients/01-agent-clients.md#claude-desktop-third-party-gateway).
Bagian itu juga memberi tips untuk zip skill milik Anda sendiri.

## Permintaan streaming menunggu waktu habis tanpa header (502 setelah ~15s)

**Gejala:** Permintaan ke model reasoning lambat gagal dengan 502 atau timeout setelah
10 hingga 15 detik, dan log server menampilkan `client disconnected` dengan `ttfb: null`.
(#2217)

**Penyebab:** Beberapa klien dan proxy HTTP lokal menerapkan timeout pendek menunggu
header respons HTTP pertama. Model reasoning bisa berpikir lebih dari 15 detik sebelum
menghasilkan token tampil pertama.

**Perbaikan:** Keep-alive streaming mati secara default (`0`). Setel
`STREAM_KEEPALIVE_MS=10000` (10 detik, direkomendasikan) agar FreeLLMAPI mengirim header
streaming HTTP 200 sebelum timeout klien 15 detik terpicu (plus frame `: keepalive` atau
`ping` di jalur SSE; jalur non-SSE Ollama dan Gemini JSON-array hanya memflus header).
Keep-alive berhenti pada konten nyata pertama, dan failover penyedia sebelum konten
tetap berfungsi.

- Bila klien atau proxy Anda memakai timeout header respons lebih pendek dari 10 detik,
  setel `STREAM_KEEPALIVE_MS` di bawahnya (minimum `1000`, misalnya
  `STREAM_KEEPALIVE_MS=5000`).
- Sumber kerugian bila diaktifkan untuk permintaan tanpa konten sebelum tick pertama:
  bila semua penyedia gagal setelah header HTTP 200 awal ter-flush, error sampai sebagai
  HTTP 200 dengan error di dalam aliran, sehingga klien kehilangan kode status HTTP non-200
  dan header `Retry-After` (auto-retry SDK pada 429/5xx tidak terpicu, meskipun `retryAtMs`
  tetap di badan error bila didukung). Pertahankan `STREAM_KEEPALIVE_MS=0` bila Anda menjalankan
  router di depan FreeLLMAPI yang bergantung pada kode status HTTP (seperti LiteLLM).

## Terkait

- [Desktop](../desktop/OVERVIEW.md) — rotasi `freeapi.log`.
- [Transport proxy](../proxy/OVERVIEW.md) — protokol fetch-relay.
- [Variabel lingkungan](../env/01-variables.md) — semua tombol.