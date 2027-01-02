[English](../../en/proxy/01-fetch-relay.md) · **Bahasa Indonesia**

# Transport Fetch Relay

FreeLLMAPI dapat memutar permintaan HTTP provider melalui Fetch Relay lapisan aplikasi, seperti Cloudflare Worker. Berbeda dengan forward proxy CONNECT/SOCKS, relay menerima permintaan HTTP terautentikasi biasa, mengambil target, lalu mengalirkan respons kembali.

```text
FreeLLMAPI -> Fetch Relay -> provider
```

Pilih `fetch-relay` di **Keys -> Outbound proxy**, masukkan URL Relay dan token, atau konfigurasikan instalasi headless:

```dotenv
PROXY_MODE=fetch-relay
PROXY_URL=https://relay.example.workers.dev
FETCH_RELAY_TOKEN=generate-a-long-random-token
```

`forward` tetap default. Perilaku `PROXY_URL`, `ALL_PROXY`, `HTTPS_PROXY`, `HTTP_PROXY`, SOCKS, proxy per kunci, bypass, dan `NO_PROXY` yang ada tidak berubah kecuali `fetch-relay` dipilih secara eksplisit.

## Protokol

FreeLLMAPI mengirim method, body, header provider, dan sinyal pembatalan asli ke `PROXY_URL`, dengan dua header kontrol khas hop:

```http
Fetch-Relay-Authorization: Bearer <relay-token>
Fetch-Relay-Target: https://api.provider.example/v1/chat/completions
Authorization: Bearer <provider-key>
```

Autentikasi Relay dan autentikasi provider sengaja terpisah. Format kompatibilitas query-string dan `{url}` tidak didukung. FreeLLMAPI menimpa header kontrol Relay dari pemanggil, tidak menampung body respons, dan meminta penanganan redirect manual sehingga redirect tidak bisa berubah menjadi permintaan provider langsung yang tidak sengaja.

Token Relay yang disimpan dashboard dienkripsi di disk dan API setting tidak pernah mengembalikannya. Token kosong didukung untuk relay yang sengaja tanpa autentikasi, tetapi tidak direkomendasikan. Pada deployment headless, `FETCH_RELAY_TOKEN` lebih didahulukan daripada nilai dashboard tersimpan.

## Kontrak keamanan

Relay bisa melihat kredensial provider dan isi permintaan. Gunakan relay yang dikendalikan operator yang Anda percaya. Relay produksi sebaiknya mengautentikasi setiap permintaan, menghapus semua header `Fetch-Relay-*` sebelum mengambil target, menolak tujuan lokal dan metadata, menangani redirect manual, menghindari cookie, tidak pernah mencatat kredensial atau URL target lengkap, dan mengalirkan (stream) alih-alih menampung body.

## Referensi Cloudflare Worker

[`examples/fetch-relay-worker`](../../../examples/fetch-relay-worker/README.md)
memuat Worker tunggal yang netral provider. Tidak ada daftar situs target: setiap permintaan membawa target HTTP(S) publik lengkapnya di `Fetch-Relay-Target`. Implementasinya mengautentikasi dengan secret Cloudflare, menolak tujuan SSRF dan loop relay yang jelas, membuang header khas hop dan cookie, menampilkan lokasi redirect tanpa mengikuti, dan mencatat log terstruktur yang telah disanitasi.
