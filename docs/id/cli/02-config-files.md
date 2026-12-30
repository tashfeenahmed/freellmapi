[English](../en/cli/02-config-files.md) · **Bahasa Indonesia**

# File konfigurasi

## Registri — `cli/tools.json`

`cli/tools.json` adalah sumber kebenaran tunggal untuk daftar generator. Setiap entri memiliki `id`, `name`, `category` (`code`|`agent`), `configType` (`file`|`guide`), `protocol` (`Anthropic Messages`|`OpenAI Chat`|`OpenAI Responses`), `baseUrlSupport`, `command` (`setup-*`), dan `docsUrl`. `client/src/data/agent-tools.json` adalah salinan dasbor (pertahankan sinkron).

## `cli/src/config-files.ts` — lapis merge

Setiap generator `Xxx()` di `cli/src/tools.ts` mengembalikan `Generation { files: { path, format, sensitive, value }[], notes }`. `config-files.ts` menerapkan setiap berkas melalui:

- **JSON** (`settings.json`, `config.json`) — merge dalam, pertahankan kunci yang tidak terkait. Berkas yang memegang kunci API ditulis `0600` (`0o600`); berkas lain mempertahankan mode mereka (`0644` saat baru).
- **TOML** (`config.toml` untuk Codex dan AtomCode) — merge struktural mempertahankan tabel `[providers.*]` lain, dan di dalam tabel FreeLLMAPI ia hanya mengupdate kunci yang ditulis setup, sehingga kunci yang Anda tambahkan tetap bertahan; file tunggal Codex `~/.codex/config.toml` memakai tabel `[profiles.NAME]`, bukan file per-profil.
- **YAML** (`config.yaml` untuk Goose dan Continue) — merge serupa. Jika daftar `models` pada config Continue berada di satu baris (`[...]`) dan berisi entri, setup berhenti dan tidak mengubah berkas itu.

### Backup

Sebelum setiap penulisan yang mengubah sebuah berkas, `config-files.ts` menyalin berkas yang ada ke `<path>.backup-<ISO timestamp>-<8 hex>` (mis. `settings.json.backup-2026-09-02T10-30-00-000Z-1a2b3c4d`). Tidak ada backup jika berkas belum ada. Backup berkas yang memegang kunci API juga `0600`.

### Dry run

`--dry-run` menjalankan merge di memori, menampilkan diff, dan keluar tanpa menyentuh disk.

### Snapshot `tools.test.ts`

`cli/src/__snapshots__/tools.test.ts.snap` mengunci isi berkas yang dihasilkan untuk setiap generator; perbarui dengan `npm run test -- -u` setelah mengubah generator.

## Menambah generator baru

1. Tambahkan entri ke `cli/tools.json` (`id`, `name`, `category`, `configType`, `protocol`, `baseUrlSupport`, `command`, `docsUrl`).
2. Tambahkan `function myTool(ctx: GenerateContext): Generation` di `cli/src/tools.ts` — kembalikan `files` dengan `path`/`format`/`value` yang benar dan `notes` untuk output CLI. Gunakan helper `rootUrl()`/`v1Url()`/`primaryModel()`/`contextWindow()`.
3. Tambahkan kasus snapshot di `cli/src/tools.test.ts`.
4. Dokumentasikan di tabel [01-generators.md](01-generators.md) + bagian `docs/en/clients/01-agent-clients.md`.
5. Sinkronkan `client/src/data/agent-tools.json` bila dasbor memunculannya.

## Terkait

- [Generators](01-generators.md) — semua perintah `setup-*` dan file tujuan.
- [Clients & agents](../clients/01-agent-clients.md) — resep per agen.