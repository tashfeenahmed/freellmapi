[English](../en/install/OVERVIEW.md) · **Bahasa Indonesia**

# Ringkasan panduan instalasi

## Cakupan

Domain ini mencakup semua jalur instalasi FreeLLMAPI — standar dan khusus platform.

Mulai dari [Install & deploy](01-install.md) untuk jalur standar: quick start Docker satu baris, Docker Compose, pengembangan lokal, konfigurasi startup deklaratif, gambar Docker, dan aplikasi desktop. Panduan di bawah ini mencakup platform atau bentuk faktor yang tidak biasa.

## Panduan

| File | Deskripsi |
| --- | --- |
| [01-install.md](01-install.md) | Install & deploy: quick start satu baris, Docker Compose, pengembangan lokal, konfigurasi startup deklaratif, gambar Docker, aplikasi desktop, dan lokasi data. |
| [02-android-termux.md](02-android-termux.md) | Instalasi Android eksperimental di Termux: berjalan lokal di perangkat menggunakan driver SQLite bawaan Node alih-alih `better-sqlite3` (tanpa toolchain NDK). Menjelaskan persyaratan (Android 7+, Node 22.13+), instalasi dan akses LAN, menjaga proses tetap aktif dengan wake lock, troubleshooting, dan pembaruan. |
| [03-oidc-sso.md](03-oidc-sso.md) | SSO OpenID Connect (OIDC) opsional untuk dashboard menggunakan Authorization Code + PKCE (S256): variabel env, konfigurasi deklaratif, kontrol akses fail-closed, re-autentikasi step-up, dan resep untuk Authentik, Authelia, Pocket ID, dan Keycloak. |
| [04-windows-warnings.md](04-windows-warnings.md) | Peringatan keamanan Windows dan verifikasi unduhan: apa arti SmartScreen, Smart App Control, dan Defender `Wacatac.B!ml`, cara memverifikasi checksum SHA-256, dan alternatif yang aman. |