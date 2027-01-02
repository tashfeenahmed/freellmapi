[English](../en/logs/OVERVIEW.md) · **Bahasa Indonesia**

# Domain Logs

## Cakupan

Domain ini mendokumentasikan penampil log server yang dilihat operator di dasbor: arsitektur penyimpanan dua lapis (ring buffer di memori + entri warn/error yang tersimpan), kontrak API polling dengan paginasi berbasis kursor dan pemfilteran, jumlah per level di setiap respons polling, endpoint clear, konfigurasi melalui variabel lingkungan, integrasi dengan pipeline redaksi log, dan implementasi klien React.

Untuk internal implementasi (path ingest, metadata `providerLog` terstruktur, preload boot, skema database di balik, dan logger berkas desktop `freeapi.log`), lihat [Observability deep-dive](../architecture/06-observability.md).

## Indeks file

| File | Deskripsi |
| --- | --- |
| [01-server-logs-viewer.md](01-server-logs-viewer.md) | Referensi lengkap untuk penampil log server: penyimpanan dua lapis, API polling `/api/logs`, jumlah per level, endpoint clear, variabel lingkungan, dan integrasi redaksi. |

## Terkait

- [../api/](../api/) — referensi API untuk endpoint inference (penampil log adalah rute administratif di bawah `/api/logs`).
- [../../zh-cn/logs/](../../zh-cn/logs/) — cermin Bahasa China Sederhana (ketika sudah diterjemahkan).