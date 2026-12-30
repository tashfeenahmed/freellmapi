[English](../../en/fallback/OVERVIEW.md) · **Bahasa Indonesia**

# Domain Fallback — Ringkasan & Indeks File

Domain ini mendokumentasikan sistem rantai fallback bernama FreeLLMAPI: bagaimana rantai disimpan, bagaimana router menyelesaikan rantai aktif (dan menolak bila kosong), bagaimana rantai bernama muncul ke klien sebagai `auto:<name>`, dan bagaimana sinkronisasi katalog berinteraksi dengan rantai kurasi. [`README.md`](../README.md) dan [`OVERVIEW.md`](../OVERVIEW.md) root mengindeksnya sebagai mekanisme utama operator untuk mengontrol model mana yang boleh dipakai router.

## Indeks File

| File | Scope |
|------|-------|
| [`01-named-chains.md`](01-named-chains.md) | Siklus hidup rantai, penolakan rantai kosong, routing `auto:<name>`, `profiles.auto_include_new_models`, dan commit-commit yang membuat rantai kosong berwenang. |
| [`CHANGELOG.md`](CHANGELOG.md) | Riwayat revisi dokumentasi domain ini. |

## Navigasi

- ← [Documentation root](../README.md)
- Tinjauan mendalam: [`01-named-chains.md`](01-named-chains.md)

## Terkait

- [../architecture/](../architecture/) — Internals router, scoring, dan failover yang menjalankan rantai yang sudah terselesaikan.
- [../api/](../api/) — Strategi routing `auto:*` dan permukaan `GET /v1/models` yang mengekspos rantai bernama ke klien.
- [../providers/](../providers/) — Akuntansi kuota per kunci dan cooldown yang menghalangi setiap hop dalam rantai.