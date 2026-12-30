[English](../en/env/03-outbound-proxies.md) · **Bahasa Indonesia**

# Proxy keluar

Cara FreeLLMAPI mengalirkan trafik yang terikat provider lewat proxy, variabel mana yang menang bila beberapa disetel, dan jebakan jaringan Docker yang menyertai hal itu.

Sumber: [`.env.example`](../../../.env.example) (blok proxy), [`docker-compose.yml`](../../../docker-compose.yml), catatan jaringan container di [docs/en/install/01-install.md](../install/01-install.md), dan transporter proxy di [`../proxy/01-fetch-relay.md`](../proxy/01-fetch-relay.md) / [`../proxy/OVERVIEW.md`](../proxy/OVERVIEW.md) (`server/src/lib/proxy.ts`, `server/src/lib/config.ts:117-135` untuk `TRUST_PROXY`).

- [Keputusan urutan rantai proxy](#keputusan-urutan-rantai-proxy)
- [Transport Fetch Relay (ringkasan)](#transport-fetch-relay-ringkasan)
- [Rute jaringan per model](#rute-jaringan-per-model)
- [Dukungan skema](#dukungan-skema)
- [Pengecualian NO_PROXY](#pengecualian-no_proxy)
- [Docker: 127.0.0.1 adalah container](#docker-127001-adalah-container)
- [Konfigurasi batas rate masuk terkait](#konfigurasi-batas-rate-masuk-terkait)

## Keputusan urutan rantai proxy

Proxy keluar untuk permintaan provider biasanya disetel di dasbor (Keys → Outbound proxy); variabel env ada untuk instalasi tanpa kepala. Resolusi terpusat di `resolveProxySource()` (`server/src/lib/proxy.ts:144-180`) — bila beberapa sumber ada, ini yang menang:

```
PROXY_URL → dashboard setting (proxy_url) → ALL_PROXY → HTTPS_PROXY → HTTP_PROXY → detectSystemProxy() → direct
```

`PROXY_MODE` (`server/src/lib/proxy.ts:72` `PROXY_MODES = ['forward','fetch-relay']`, `.env.example:96-101`) memilih *bagaimana* URL yang menang dipakai, bukan posisinya di rantai: `forward` (default) adalah proxy forward biasa (HTTP/SOCKS lewat undici `ProxyAgent` / `SocksProxyAgent`); `fetch-relay` (opsional) menafsirkan URL yang sama sebagai endpoint relay lapisan aplikasi yang meneruskan dengan header `Fetch-Relay-Target` / `Fetch-Relay-Authorization` (`server/src/lib/proxy.ts:73-74,1068-1092`). `PROXY_URL` legasi atau variabel standar lingkungan tanpa `PROXY_MODE=fetch-relay` eksplisit selalu tetap `forward` apa pun mode dasbor yang tersimpan (`server/src/lib/proxy.ts:361,423-430`). Lihat [`../proxy/01-fetch-relay.md`](../proxy/01-fetch-relay.md) untuk kontrak relay (dimiliki penulis lain; tautan mengasumsikan itu ada).

`PROXY_URL` tetap tertinggi; dasbor mengalahkan variabel lingkungan umum; jatuh ke akhir deteksi sistem otomatis (commit `86368ac`, menutup #353/#1069) — membaca proxy lintas OS sehingga aplikasi berjalan tanpa menduplikasi konfigurasi OS. Jadi per permintaan; dievaluasi sekali pada boot dan pada `PUT /api/settings/proxy`, dan lagi melalui `restoreProxySettings()`. Best-effort dan tidak pernah melempar — kegagalan jatuh ke direct.

Perubahan dasbor yang mengarahkan key provider ke tempat baru (URL proxy baru atau mode proxy baru di `PUT /api/settings/proxy`, atau `proxyUrl` per-key baru di `PATCH /api/keys/:id`) butuh ulang password dasbor di header `x-reauth-password`, seperti ekspor dan tampilkan key (`server/src/lib/reauth.ts`). Menyimpan nilai yang sama lagi, mengosongkan URL, saklar on/off, dan daftar pengecualian tidak butuh apa pun. URL proxy, relay, dan probe dasbor juga mengikuti aturan alamat `FREEAPI_BLOCK_PRIVATE_PROVIDER_URLS` (`assessProxyUrl` di `server/src/lib/url-guard.ts`); proxy dari env tidak diperiksa.

Variabel standar juga dibaca dengan ejaan huruf kecilnya (`all_proxy`, `https_proxy`, `http_proxy`) melalui `readEnv()` (`server/src/lib/proxy.ts:130-132`).

| Variabel | Peran di rantai |
| --- | --- |
| `PROXY_URL` | Pengaturan proxy FreeLLMAPI eksplisit; presedensi tertinggi. Diperiksa via `readEnv('PROXY_URL')` (huruf besar/kecil). |
| Pengaturan dasbor | Keys → Outbound proxy (`getSetting('proxy_url')`); mengalahkan variabel lingkungan umum — proxy yang sengaja diketik ke UI tidak boleh diabaikan oleh `ALL_PROXY` mesin-wide yang diekspor untuk curl/git. |
| `ALL_PROXY` | Variabel proxy penampung standar. |
| `HTTPS_PROXY` / `HTTP_PROXY` | Variabel per-skema konvensional, terendah di antara variabel env eksplisit. |
| fallback sistem `detectSystemProxy()` | Terakhir saja (`server/src/lib/proxy.ts`, `detectSystemProxy` / `parseScutilProxy` / `parseRegProxy` / `parseGsettingsProxy`): `scutil --proxy` macOS (`HTTPEnable`/`HTTPProxy`/`HTTPPort` atau `SOCKSEnable`/`SOCKSProxy`/`SOCKSPort`), registry Windows `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings` (`ProxyEnable` + `ProxyServer`, entitas `http=` lebih disukai), GNOME Linux `gsettings` (`org.gnome.system.proxy` `mode == 'manual'` ditambah host/port `org.gnome.system.proxy.http`). Timeout `execFileSync` 2 detik, tidak pernah melempar, kegagalan → direct. Label sumber `system(macOS)` / `system(Windows)` / `system(GNOME)`. |

## Transport Fetch Relay (ringkasan)

Untuk transport Fetch Relay lapisan aplikasi lengkap (`PROXY_MODE=fetch-relay`, `PROXY_URL` sebagai URL relay, bearer `FETCH_RELAY_TOKEN`), lihat [`../proxy/01-fetch-relay.md`](../proxy/01-fetch-relay.md). Proxy forward (`PROXY_MODE=forward`, default) adalah jalur CONNECT/SOCKS `http`/`https`/`socks` tradisional yang didokumentasikan di bawah; relay adalah opsional dan memakai header hop `Fetch-Relay-Target`/`Fetch-Relay-Authorization`, penanganan token terenkripsi saat disimpan (`encodeFetchRelayToken` → bungkus JSON `encrypt()`, presedensi env `FETCH_RELAY_TOKEN` di atas DB (`readEnv('FETCH_RELAY_TOKEN') || dbValue`), guard loopback `isLoopbackRelayHostname`, dan Worker referensi Cloudflare di `examples/fetch-relay-worker/`. `PROXY_MODE` dan `FETCH_RELAY_TOKEN` didokumentasikan rinci di domain proxy dan di [01-variables.md](01-variables.md#proxy-keluar) — halaman ini memegang rantai proxy forward, dukungan skema, override per-key, `NO_PROXY`, guard loopback, dan jebakan Docker.

## Override proxy per key

`#590` — setiap kunci API bisa melalui IP keluar miliknya (hindari geo-ban / kontrol risiko). Override mengikuti `AsyncLocalStorage`-terikat scope permintaan (`perKeyProxyStore`, `withKeyProxy(proxyUrl, fn)` `server/src/lib/proxy.ts:15-20`, `dispatchFetch` `996-1027`):

- `resolvePerKeyDispatcher()` mempertahankan peta LRU terbatas (`PER_KEY_CACHE_MAX = 32`, mengeluarkan yang tertua; build gagal di-cache singkat `PER_KEY_FAILURE_TTL_MS = 30s`) kuncinya URL proxy key — berbeda dengan dispatcher global (TTL 30s), entri per-key tidak bisa basi karena URL itulah kuncinya.
- Override per-key menyatakan *proxy mana* yang dipakai, bukan *bahwa permintaan wajib lewat proxy* — pengecualian yang sama tetap berlaku: `proxy_enabled == false` global, daftar `proxy_bypass` per-platform, `NO_PROXY`, dan tujuan lokal/LAN tetap direct. Kegagalan membangun dispatcher per-key jatuh ke proxy global atau direct.
- Diatur per key di dasbor/API (`proxy_url` pada baris key); skema `http`/`https`/`socks*` yang sama dan redaksi juga berlaku.

## Rute jaringan per model

`#1947`: satu model bisa punya rutan sendiri, disetel di halaman modelnya di bawah **Proxy settings**. Pakai saat satu model provider diblokir di wilayah Anda dan model lain harus tetap direct.

| Rute | Perilaku |
| --- | --- |
| Warisi (default) | Tidak ada perubahan: proxy key, lalu saklar platform, lalu proxy global, seperti di atas. |
| Koneksi direct | Selalu direct, juga saat proxy global menyala atau key punya proxy. Platform di `PROXY_REQUIRED_PLATFORMS` menolak permintaan malah. |
| Lewat proxy | Selalu lewat URL proxy model, juga saat proxy global mati atau platform ada di daftar pengecualian. URL kosong memakai alamat proxy global. |

- Rute model tidak pernah jatuh ke jalur lain. Bila proxy-nya tidak dapat dibuka, atau tidak ada URL dan tidak ada alamat global, permintaan gagal dan rantai fallback melanjutkan ke model berikutnya.
- Rute berlaku untuk permintaan chat, retry, dan failover, tombol **Test** model, dan probe kesehatan model. Cek kesehatan key dan penemuan model bersifat per key, jadi mereka mempertahankan rute key.
- Disimpan di `model_egress` (satu baris per model, dihapus bersama model). URL-nya dienkripsi seperti URL proxy key. `GET /api/fallback` mengembalikan `egress` dengan password disamarkan. `PATCH /api/models/:id` menerima `egress: { mode, proxyUrl }`, atau `null` untuk warisi. `POST /api/models/:id/egress/test` menguji rute terhadap endpoint provider sebelum disimpan.
- Keys → Outbound proxy menampilkan semua model beserta rutennya, dengan tombol reset masing-masing.
- Kode: `withModelEgress()` di `server/src/lib/proxy.ts`, `server/src/services/model-egress.ts`.

## Dukungan skema

Skema yang diterima: `http`, `https`, `socks4`, `socks4a`, `socks5`, `socks5h`.

Varian `h`/`a` (`socks5h`, `socks4a`) memecahkan DNS di proxy, bukan lokal — yang Anda butuhkan di jaringan yang diracun DNS. Contoh:

```env
PROXY_URL=socks5h://127.0.0.1:1080
```

> **Catat Fetch-Relay:** bila `PROXY_MODE=fetch-relay` (`server/src/lib/proxy.ts:72` `PROXY_MODES`), URL yang menang diperlakukan sebagai endpoint relay lapisan aplikasi dan harus `http`/`https` — dengan URL SOCKS (atau non-HTTP lain), `enforceRelayUrlPolicy()` mencatat peringatan boot dan jatuh ke `forward` (`server/src/lib/proxy.ts:388-399`), dan `http` biasa hanya diizinkan untuk relay loopback (`isLoopbackRelayHostname` — `localhost`, `127.0.0.1`, `::1`/`[::1]`, `127.*`, `fetchRelayUrlError()` `server/src/lib/proxy.ts:91-101`). Penanganan token terenkripsi saat disimpan dan presedensi env (`FETCH_RELAY_TOKEN` → `readEnv('FETCH_RELAY_TOKEN') || dbValue`, `encodeFetchRelayToken`/`decodeFetchRelayToken` `441-466`) didokumentasikan rinci di [01-variables.md](01-variables.md#proxy-keluar) dan [`../proxy/01-fetch-relay.md`](../proxy/01-fetch-relay.md).

## Pengecualian NO_PROXY

`NO_PROXY` memuat host yang harus diakses langsung, melewati proxy yang menang di atas (`parseNoProxy` / `noProxyMatches` `server/src/lib/proxy.ts:273-300`):

```env
NO_PROXY=localhost,127.0.0.1,.internal.corp
```

- Entitas dipisah koma, di-trim, di-lowercase, awalan `*.` dihapus menjadi `.`.
- Domain polos juga mencakup subdomainnya (`example.com` cocok dengan `api.example.com`); titik di awal secara eksplisit mencakup sufiksnya.
- Entitas `host:port` mempersempit ke port itu (host polos dibandingkan).
- Titik di akhir (bentuk FQDN) dan tanda kurung IPv6 diabaikan untuk pencocokan.
- Nilai khusus `*` menonaktifkan proxy sepenuhnya (cocok dengan host apa pun).

Diparse sekali di `applyProxyUrl()` dari `readEnv('NO_PROXY')` (`server/src/lib/proxy.ts:362`).

## Guard loopback dan LAN

`shouldBypassProxy(url, platform)` (`server/src/lib/proxy.ts:521-534`) mengembalikan direct bila ada yang berikut:

- proxy dinonaktifkan global (`applyProxyEnabled(false)` / `_proxyEnabled`);
- `platform` tercantum di `proxy_bypass` (`applyProxyBypass`);
- `NO_PROXY` cocok dengan host upstream;
- host upstream loopback atau pribadi/LAN dan `FREEAPI_PROXY_LOCAL_DESTINATIONS` tidak disetel (`server/src/lib/proxy.ts:363,533`, `isLoopbackOrPrivateHostname` di `server/src/lib/url-guard.ts`).

Secara default **tujuan lokal dan LAN selalu melewati pengecualian proxy** — proxy jarak jauh tidak punya jalur kembali ke `localhost`/`127.0.0.0/8`/`::1`/`0.0.0.0` atau alamat RFC1918/ULA/CGNAT, dan literal IP harus keluar di kawat sebagai SOCKS ATYP `0x01` apa pun yang dijanjikan `socks5h`, sehingga Tor mencatat “giving Tor only an IP address” dan bisa menolak. Itu default yang benar untuk Ollama / llama.cpp / LM Studio lokal.

Setel `FREEAPI_PROXY_LOCAL_DESTINATIONS=true` (diperiksa case-insensitive `1|true|yes`) hanya saat benar-benar mem-proxy alamat lokal *yang merupakan tujuannya* — mis. tunnel dinamis `ssh -D` di mana `http://127.0.0.1:11434` lewat SOCKS seharusnya terpecahkan di ujung jarak jauh.

### Hostname loopback Fetch-Relay

Fetch Relay membawa kunci API provider *dan* token relay di dalam permintaan yang di-forward, jadi hop ke relay harus terenkripsi. `fetchRelayUrlError()` (`server/src/lib/proxy.ts:91-101`) mengizinkan `http` hanya untuk hostname relay loopback:

```ts
isLoopbackRelayHostname(hostname): localhost, 127.0.0.1, ::1, [::1], 127.*  // server/src/lib/proxy.ts:78-86
```

Selain itu dasbor mensyaratkan `https`. Relay remote plaintext yang disetel lewat variabel env tetap dipakai, tetapi mencatat `Fetch Relay URL must use https, or http only for a loopback relay.` saat boot. Guard yang sama dipakai validator pengaturan sehingga dasbor dan instalasi tanpa kepala sepakat.

> **Panggilan — proxy masuk vs keluar.**
> Rantai keluar di atas (`PROXY_URL`, dasbor, `ALL_PROXY`, … `detectSystemProxy()`, proxy per-key, `NO_PROXY`, guard loopback) mengarahkan trafik **FreeLLMAPI → provider**. `TRUST_PROXY` mengarahkan arah berlawanan — **klien → FreeLLMAPI** — dengan memberi tahu Express apakah mempercayai `X-Forwarded-For` / `X-Forwarded-Proto` dari reverse proxy (Caddy/nginx/Traefik). Mereka knob independen; menyetel satu tidak mengimplikasikan yang lain. Lihat `server/src/lib/config.ts:117-135` `parseTrustProxy()` dibandingkan rantai keluar di `server/src/lib/proxy.ts`.

Lihat juga [`../proxy/OVERVIEW.md`](../proxy/OVERVIEW.md) untuk cakupan transporter penuh.

## Docker: 127.0.0.1 adalah container

Di dalam container, `127.0.0.1` adalah container itu sendiri — bukan mesin Anda (#733). Bila klien proxy Anda berjalan di host (Clash, v2rayN, sing-box, proxy korporat), dua penyesuaian diperlukan:

1. Arahkan FreeLLMAPI ke alamat host alih-alih loopback:

   ```env
   PROXY_URL=socks5h://host.docker.internal:7890
   ```

2. Pastikan proxy mendengarkan lebih dari loopback (di Clash: `allow-lan: true`).

`docker-compose.yml` yang terlampir memetakan `host.docker.internal` ke gateway host melalui entri `extra_hosts`, jadi ini berjalan juga pada Docker Linux biasa, bukan hanya Docker Desktop (yang menyediakan nama itu):

```yaml
extra_hosts:
  - "host.docker.internal:host-gateway"
```

Jalur kedua, tak berhubungan, yang bisa memotong container dari provider sementara host berjalan normal: pada host IPv6-only, jaringan bridge default hanya IPv4, sehingga container tidak dapat menjangkau apa pun — termasuk DNS. Aktifkan IPv6 di `/etc/docker/daemon.json` (`"ipv6": true`, `"ip6tables": true`, rentang `"fixed-cidr-v6"`) dan restart Docker.

Untuk melihat kasus mana yang Anda alami, tanyakan langsung ke container:

```bash
docker compose exec freellmapi node -e "fetch('https://generativelanguage.googleapis.com/').then(r=>console.log('ok',r.status)).catch(e=>console.log('fail',e.cause?.code||e.message))"
```

## TRUST_PROXY: masuk vs keluar

> **Masuk vs keluar — arah berbeda.**
> Keluar (`PROXY_URL`, dasbor, `ALL_PROXY`, `HTTPS_PROXY`, `HTTP_PROXY`, `detectSystemProxy()`, proxy per-key, `NO_PROXY`, guard loopback) mengendalikan egress **FreeLLMAPI → provider**. `TRUST_PROXY` mengendalikan ingress **klien → FreeLLMAPI**: apakah Express mempercayai `X-Forwarded-For` / `X-Forwarded-Proto` dari reverse proxy sehingga Analytics dan pembatas per-IP melihat klien asli. Salah satu tidak mengimplikasikan yang lain.
>
> | Keluar | `PROXY_URL` / `ALL_PROXY` / `detectSystemProxy()`, dll. | `server/src/lib/proxy.ts` | Trafik yang terikat provider |
> | Masuk | `TRUST_PROXY` (`false\|true\|<hops>\|addr/CIDR`, `.env.example:446-455`) | `server/src/lib/config.ts:117-135` `parseTrustProxy()` → `trust proxy` Express | IP klien untuk `REQUEST_ANALYTICS_LOG_CLIENT` + `PROXY_RATE_LIMIT_RPM` / `ADMIN_RATE_LIMIT_RPM` |

`TRUST_PROXY` (`server/src/lib/config.ts:117-135`, `.env.example:446-455`) diteruskan ke `trust proxy` Express di `server/src/app.ts`:

| Nilai `TRUST_PROXY` | `trustProxy` | Efek |
| --- | --- | --- |
| tak diatur / kosong / `false` / `no` / `0` | `false` | **Jangan percaya** header di-forward — `X-Forwarded-For` diabaikan, pemanggil langsung tidak bisa menipu `clientIp`; analytics + pembatas menghitung rekan socket. **Default, aman tanpa reverse proxy.** |
| `true` / `yes` | `true` | Percayai semua hop — hanya di jaringan yang sepenuhnya dipercaya. |
| bilangan non-negatif mis. `1` | `1` (number) | Percayai sebesar itu hop dari rekan socket — idiom Express `trust proxy: 1` untuk satu proxy di depan. `0` → `false`. |
| alamat/CIDR dipisah koma mis. `100.64.0.0/10,192.168.1.10` | `string[]` | Percayai hanya alamat/CIDR proxy itu saja. |

Bila dipercaya, `client-context` (`server/src/lib/client-context.ts`) dan pembatas membaca entri `X-Forwarded-For` paling kiri yang tidak dipercaya, sehingga Caddy/nginx/Traefik tidak dihitung sebagai klien. Bila tidak dipercaya, rekan socket adalah klien apa pun `X-Forwarded-For` — default aman untuk instalasi langsung. Commit `46ea0de` (#1041, menutup #1024). Lihat juga [`../proxy/OVERVIEW.md`](../proxy/OVERVIEW.md) dan [01-variables.md](01-variables.md#batas-rate).

## Konfigurasi batas rate masuk terkait

Meski bernama "proxy" bersama, dua variabel ini membatasi trafik *masuk* ke FreeLLMAPI itu sendiri, bukan pemanggilan provider keluar. Mereka menghitung **IP klien asli** bila `TRUST_PROXY` disetel, selain itu rekan socket.

| Variabel | Default | Tujuan |
| --- | --- | --- |
| `PROXY_RATE_LIMIT_RPM` | `120` | Maks permintaan proxy `/v1` per menit per IP klien. `0` menonaktifkan. |
| `ADMIN_RATE_LIMIT_RPM` | `600` | Maks permintaan dasbor `/api` per menit per IP klien — pengaman banjir; login punya lockout per-email sendiri, ekspor key punya cap 10/menit sendiri, dan tampilkan key punya cap 60/menit sendiri. `0` menonaktifkan. |

Deskripsi lengkap ada di [01-variables.md](01-variables.md#batas-rate).
