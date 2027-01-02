[English](../en/env/OVERVIEW.md) · **Bahasa Indonesia**

# Ringkasan konfigurasi lingkungan

## Cakupan

Domain ini mendokumentasikan permukaan konfigurasi runtime FreeLLMAPI: setiap variabel yang dibaca server dari `.env`, bagaimana kunci API provider dienkripsi saat disimpan, dan bagaimana trafik keluar dapat diarahkan lewat proxy. Sumber kebenaran tunggal adalah [`.env.example`](../../../.env.example) di root repositori; referensi di sini diturunkan darinya (dan dari jalur kode yang dijelaskannya) dan tidak menciptakan nilai.

Untuk menjalankan instalasi pertama kali, lihat [Install & deploy](../install/01-install.md).

## Indeks file

| File | Deskripsi |
| --- | --- |
| [01-variables.md](01-variables.md) | Referensi variabel lengkap yang dikelompokkan berdasarkan concerns (server/bind, keamanan, batas rate, override routing, proxy keluar, batas body/media, lain-lain), dengan nilai default diambil verbatim dari `.env.example`. |
| [02-security-and-keys.md](02-security-and-keys.md) | Siklus hidup `ENCRYPTION_KEY`: pembuatan, file key otomatis dev, enkripsi AES-256-GCM saat disimpan untuk kunci provider tersimpan, pengetatan key-file-di luar DB, dan izin direktori data. |
| [03-outbound-proxies.md](03-outbound-proxies.md) | Konfigurasi proxy keluar: dukungan skema, presedensi rantai resolusi (`PROXY_URL` hingga `HTTP_PROXY`), bypass `NO_PROXY`, jebakan `host.docker.internal` Docker, dan knob batas rate masuk terkait. |

## Konvensi

- Variabel dimuat oleh [`server/src/env.ts`](../../../server/src/env.ts) via dotenv; `FREEAPI_ENV_PATH` memilih lokasi `.env` alternatif untuk embedder.
- Baris yang dikomentari di `.env.example` bersifat opsional; yang tidak dikomentari mengirim default aktif.
- Di tempat suatu variabel juga dapat diubah saat runtime dari dasbor, kunci pengaturan runtime dicatat dan lebih berpriority daripada nilai lingkungan. Pengecualian: `PROXY_URL`, `PROXY_MODE`, dan `FETCH_RELAY_TOKEN` mengalahkan nilai dasbor (`server/src/lib/proxy.ts`).
