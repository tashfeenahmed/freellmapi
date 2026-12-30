[English](../en/deployment/OVERVIEW.md) · **Bahasa Indonesia**

# Ringkasan penyebaran

## Cakupan

Menjalankan FreeLLMAPI di Docker: gambar yang diterbitkan, quickstart Compose, persistensi, healthcheck, jebakan jaringan kontainer, dan pekerjaan pemeliharaan berkelanjutan — pembaruan, backup, dan konfigurasi deklaratif. Konten diturunkan dari [`Dockerfile`](../../../Dockerfile), [`docker-compose.yml`](../../../docker-compose.yml), [`.dockerignore`](../../../.dockerignore), dan [docs/en/install/01-install.md](../install/01-install.md).

Untuk jalur instalasi di luar Docker (skrip satu baris, pengembangan lokal, aplikasi desktop), lihat [Install & deploy](../install/01-install.md).

## Indeks file

| File | Deskripsi |
| --- | --- |
| [01-docker.md](01-docker.md) | Gambar (build multi-tajam pada `node:24.22.2-alpine3.24`), quickstart Compose, port dan akses LAN, volume dan persistensi, healthcheck, runtime non-root, alasan kompilasi `better-sqlite3` native, dan mengapa kontainer tidak bisa menjangkau pemasok yang host bisa (#733). |
| [02-updates-and-backup.md](02-updates-and-backup.md) | Alur pembaruan (`docker compose pull && docker compose up -d`), pemeriksa pembaruan dasbor (#635/#703), backup volume data SQLite, dan kontrol konfigurasi deklaratif/katalog (#f4cd7b4). |

## Fakta cepat

| Aspek | Nilai |
| --- | --- |
| Image | `ghcr.io/tashfeenahmed/freellmapi:latest` |
| Port | 3001 (dipublikasikan di `127.0.0.1` secara default; `HOST_BIND=0.0.0.0` membukanya ke LAN) |
| Data volume | Volume bernama `freellmapi-data`, terpasang di `/app/server/data` |
| Runtime user | `node` (non-root) |
| Healthcheck | `GET /api/ping` setiap 30s melalui fetch Node di dalam kontainer |