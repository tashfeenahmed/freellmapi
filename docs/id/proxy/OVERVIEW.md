[English](../../en/proxy/OVERVIEW.md) · **Bahasa Indonesia**

# Domain Proxy — Ringkasan & Indeks File

## Cakupan

Domain ini mendokumentasikan transport proxy outbound FreeLLMAPI dan penanganan `TRUST_PROXY` inbound terkaitnya. Trafik yang terikat provider bisa keluar dari gateway melalui dua transport:

- **Forward proxy** (mode `forward`, default) — proxy CONNECT/SOCKS tradisional via `PROXY_URL` (`PROXY_URL` eksplisit → dashboard Keys → pengaturan Outbound proxy → `ALL_PROXY` → `HTTPS_PROXY` → `HTTP_PROXY`, dengan ejaan huruf kecil juga dibaca), dukungan skema `http`/`https`/`socks4`/`socks4a`/`socks5`/`socks5h` (`h`/`a` memresolve DNS di proxy), bypass `NO_PROXY`, override per kunci, dan jebakan Docker `host.docker.internal`. Bila tidak ada konfigurasi, rantai sekarang berlanjut ke **deteksi otomatis sistem** (`detectSystemProxy` di `server/src/lib/proxy.ts` — `scutil --proxy` di macOS, registry Internet Options Windows `ProxyEnable`/`ProxyServer`, GNOME `gsettings` `manual` + `http host/port` di Linux) sebagai penyelamat terakhir (best-effort, timeout 2s, tidak pernah melempar).
- **Fetch Relay** (mode `fetch-relay`, opt-in) — relay lapisan aplikasi seperti Cloudflare Worker (`FreeLLMAPI -> Relay -> provider`), dipilih dengan `PROXY_MODE=fetch-relay` + `PROXY_URL` (URL relay) + `FETCH_RELAY_TOKEN` bearer (header hop `Fetch-Relay-Target`/`Fetch-Relay-Authorization`, terenkripsi di disk, presedensi env `FETCH_RELAY_TOKEN`, pengaman loopback, streaming tanpa buffering atau redirect otomatis) — lihat [01-fetch-relay.md](01-fetch-relay.md).

Untuk trafik inbound, `TRUST_PROXY` (`server/src/lib/config.ts:122` `parseTrustProxy`) mengatur Express `trust proxy` (`false` default — jangan percaya `X-Forwarded-For`/`X-Forwarded-Proto`; `true` — percaya semua; `<hops>` angka — percaya sebanyak hop itu dari peer socket; daftar `addr/CIDR` dipisah koma — percaya hanya itu) sehingga analytics dan `PROXY_RATE_LIMIT_RPM`/`ADMIN_RATE_LIMIT_RPM` melihat IP klien asli di balik reverse proxy (Caddy/nginx/Traefik).

Terkait: seluruh permukaan `.env` ada di [`../env/01-variables.md`](../env/01-variables.md) dan rantai forward-proxy diperluas di [`../env/03-outbound-proxies.md`](../env/03-outbound-proxies.md); routing dan failover provider yang mengonsumsi proxy ada di [`../architecture/`](../architecture/OVERVIEW.md); referensi Cloudflare Worker ada di [`../../../examples/fetch-relay-worker/README.md`](../../../examples/fetch-relay-worker/README.md).

## Indeks file

| File | Description |
| --- | --- |
| [01-fetch-relay.md](01-fetch-relay.md) | Transport Fetch Relay: `FreeLLMAPI -> Fetch Relay -> provider`, `PROXY_MODE=fetch-relay` (`forward` default), `PROXY_URL` sebagai URL relay, `FETCH_RELAY_TOKEN` (terenkripsi di disk, presedensi env, kosong=tanpa auth), header hop `Fetch-Relay-Authorization: Bearer <relay-token>` + `Fetch-Relay-Target: <provider-url>`, pengaman loopback-https, streaming/manual-redirect, referensi Cloudflare Worker (`examples/fetch-relay-worker/`). |
| [CHANGELOG.md](CHANGELOG.md) | Riwayat revisi dokumentasi domain ini. |

## Konvensi

- Sumber: blok proxy [`.env.example`](../../../.env.example) (baris 96-101: `PROXY_MODE`, `PROXY_URL`, `FETCH_RELAY_TOKEN`), [`server/src/lib/proxy.ts`](../../../server/src/lib/proxy.ts) (`PROXY_MODES`, `detectSystemProxy` `scutil`/`registry`/`gsettings`, `fetchRelayFetch`, `isLoopbackRelayHostname`/`fetchRelayUrlError`), [`server/src/lib/config.ts`](../../../server/src/lib/config.ts) (`parseTrustProxy` di baris 122), [`examples/fetch-relay-worker/README.md`](../../../examples/fetch-relay-worker/README.md).
- `forward` tetap `PROXY_MODE` default; `fetch-relay` menimpa header `Fetch-Relay-*` dari pemanggil, membuangnya sebelum mengambil target, menolak tujuan lokal/metadata dan loop relay, mengatur redirect manual, menghindari cookie, tidak pernah mencatat kredensial, dan mengalirkan (stream) alih-alih menampung body.

## Navigasi

- ← [Documentation root](../README.md)
- ↔ [Domain environment](../env/OVERVIEW.md)
- Detail outbound proxy: [`../env/03-outbound-proxies.md`](../env/03-outbound-proxies.md)
- Referensi Worker: [`../../../examples/fetch-relay-worker/README.md`](../../../examples/fetch-relay-worker/README.md)
