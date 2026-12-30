[English](../en/cli/OVERVIEW.md) · **Bahasa Indonesia**

# Domain CLI — Ringkasan & Indeks file

## Cakupan

Domain ini mendokumentasikan CLI setup FreeLLMAPI (`cli/`) — generator `npx freellmapi` yang menghubungkan agen coding ke gateway lokal dalam satu perintah. Setiap generator (`setup-claude`, `setup-codex`, …) mengambil katalog terkini, mem-backup konfigurasi yang ada, tidak menimpa kunci yang tidak terkait, dan merekam metadata `tools.json` untuk peluncur tanpa persistensi `freellmapi launch` / `launch-codex` serta `freellmapi doctor`.

Sumber otoritatif: [`cli/src/tools.ts`](../../../cli/src/tools.ts) (semua fungsi generator `Xxx()`), [`cli/tools.json`](../../../cli/tools.json) (registri), [`cli/src/config-files.ts`](../../../cli/src/config-files.ts) (merge + `0600` + backup bertimestamp), [`cli/README.md`](../../../cli/README.md), [`client/src/data/agent-tools.json`](../../../client/src/data/agent-tools.json).

Untuk resep koneksi per agen dan cerita MCP/klien tanpa header, lihat [Clients & coding agents](../clients/OVERVIEW.md). Untuk variabel env yang disuntikkan CLI (`FREELLMAPI_API_KEY`, `FREELLMAPI_MODEL`), lihat [env/](../env/OVERVIEW.md).

## Indeks file

| File | Deskripsi |
| --- | --- |
| [01-generators.md](01-generators.md) | Semua generator `setup-*` (claude/codex/cline/continue/aider/opencode/goose/qwen/roo/kilo/crush/dsh/mimo/atomcode/openclaw/hermes/pi/reasonix/zcode/zero/dyad/cursor/generic), file tujuan, perilaku merge, resolusi `--model`, dan perintah `launch`/`launch-codex`/`doctor`. |
| [02-config-files.md](02-config-files.md) | Lapis file konfigurasi: registri `tools.json`, strategi merge `config-files.ts` (JSON/TOML/YAML), izin `0600`, backup bertimestamp, `--dry-run`, dan cara menambah generator baru. |
| [CHANGELOG.md](CHANGELOG.md) | Riwayat revisi dokumen untuk domain ini. |

## Navigasi

- ← [Root dokumentasi](../README.md)
- ↑ [Indeks dokumentasi](../OVERVIEW.md)