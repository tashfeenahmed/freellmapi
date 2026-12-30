[English](../en/cli/01-generators.md) · **Bahasa Indonesia**

# Generator instalasi

## Penggunaan

```bash
npx freellmapi setup-claude        # wire Claude Code
npx freellmapi setup-codex         # wire Codex CLI
npx freellmapi setup-dsh           # wire DeepSeek Harness
npx freellmapi setup-mimo          # wire MiMo Code
npx freellmapi setup-atomcode      # wire AtomCode
npx freellmapi --dry-run setup-claude  # preview without writing
npx freellmapi setup-claude --model gpt-4o  # pin a model
npx freellmapi setup-claude --context-window max  # size Claude Code to your largest model
```

Setiap generator (`cli/src/tools.ts`) mengambil katalog terkini, menyelesaikan `--model` terhadap katalog tanpa filter (`c942352`), mem-backup konfigurasi yang ada dengan salinan bertimestamp, dan menggabungkan tanpa menimpa kunci yang tidak terkait. Berkas yang memegang kunci API ditulis `0600`; berkas lain mempertahankan mode yang ada (`0644` saat baru).

## Tabel generator

| Perintah | File tujuan | Protokol | Catatan |
| --- | --- | --- | --- |
| `setup-claude` | `~/.claude/settings.json` | Anthropic Messages | `ANTHROPIC_BASE_URL`/`AUTH_TOKEN`/`MODEL`, `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1`, peluncur `launch` tanpa persistensi |
| `setup-codex` | `~/.codex/config.toml`, kunci di `~/.codex/.env` (0600; `$CODEX_HOME` bila disetel) | OpenAI Responses | `[model_providers.freellmapi]` `wire_api=responses`, peluncur `launch-codex` |
| `setup-cline` | `~/.cline/data/settings/providers.json` | OpenAI Chat | Cline |
| `setup-continue` | `~/.continue/config.yaml`, kunci di `~/.continue/.env` | OpenAI Chat | Continue |
| `setup-aider` | `~/.aider.conf.yml` | OpenAI Chat | Aider programmer berpasangan |
| `setup-opencode` | `~/.config/opencode/opencode.json` + kunci di `~/.local/share/opencode/auth.json` | OpenAI Chat | Agen OpenCode |
| `setup-goose` | `~/.config/goose/config.yaml` | OpenAI Chat | Agen Goose |
| `setup-qwen` | `~/.qwen/settings.json` | OpenAI/Gemini | Qwen Code, `/v1` atau `/v1beta` native |
| `setup-roo` | `~/.roo/freellmapi.json`, `~/.roo/freellmapi-cli.json`, `~/.roo/cli-settings.json` | OpenAI Chat | Roo Code (impor berkas; catatan menjelaskan cara memuatnya) |
| `setup-kilo` | `~/.config/kilo/kilo.jsonc` | OpenAI Chat | Kilo Code |
| `setup-crush` | `~/.config/crush/crush.json` | OpenAI Chat | Crush (charmbracelet) |
| `setup-dsh` | `~/.dsh/cordis.patch.yml` (+ `settings.yaml` untuk rilis lama), kunci di `~/.dsh/.env` (`$DSH_HOME` bila disetel) | OpenAI Chat | DeepSeek Harness (#995) |
| `setup-mimo` | `~/.config/mimocode/config.json` (`$MIMOCODE_HOME/config` bila disetel) | OpenAI Chat | MiMo Code: `provider.freellmapi` (`npm: @ai-sdk/openai-compatible`, `options.baseURL` = `/v1`, `options.apiKey` = `{env:FREELLMAPI_API_KEY}`, `limit.context`/`limit.output` per model) dan `model: freellmapi/<id>` (#1003) |
| `setup-atomcode` | `~/.atomcode/config.toml` | OpenAI Chat | `default_model=freellmapi` + `[provider_accounts.freellmapi]` + `[models.freellmapi]`; mempertahankan konfigurasi yang tidak terkait |
| `setup-openclaw` | `~/.openclaw/openclaw.json` + kunci di `~/.openclaw/.env` | OpenAI Chat | OpenClaw |
| `setup-hermes` | `~/.hermes/config.yaml` + `~/.hermes/.env` (`%LOCALAPPDATA%\hermes` di Windows) | OpenAI Chat | Hermes Agent |
| `setup-pi` | `~/.pi/agent/models.json` + `settings.json` | OpenAI Chat | Pi |
| `setup-reasonix` | `~/.reasonix/config.toml` + `.env` (`%APPDATA%\reasonix` di Windows) | OpenAI Chat | Reasonix |
| `setup-zcode` | `~/.zcode/v2/provider_config.json` | OpenAI Chat | ZCode |
| `setup-zero` | `~/.config/zero/config.json` (`%APPDATA%\zero` di Windows) | OpenAI Chat | Zero |
| `setup-dyad` | hanya panduan | OpenAI Chat | Mencetak nilai pemasok kustom Dyad (tanpa berkas) |
| `setup-cursor` | hanya panduan | OpenAI Chat | Tambah Model manual via `Cursor Settings → Models → Add Model` (tanpa berkas) |
| `setup-generic` | hanya panduan | OpenAI Chat | Klien apa pun yang kompatibel OpenAI |

## Peluncur tanpa persistensi

```bash
npx freellmapi launch            # runs `claude` with ANTHROPIC_BASE_URL/AUTH_TOKEN/MODEL in its env
npx freellmapi launch-codex      # runs `codex -c model_provider="freellmapi" ...` with FREELLMAPI_API_KEY in its env
```

Ini tidak menulis file konfigurasi; kunci dan model hanya masuk ke proses anak (variabel env, plus override `-c` untuk Codex). Berguna untuk mesin sementara atau bersama.

## `freellmapi doctor`

```bash
npx freellmapi doctor
```

Membuktikan permintaan klien mencapai gateway ini: untuk `claude` dan `codex` ia menyelesaikan base URL yang benar-benar akan dipakai setiap alat (env di atas file konfigurasi) dan meng-probes `/livez` URL itu. Ia keluar non-nol ketika sebuah alat tidak diarahkan ke sini.

## Flag umum

| Flag | Efek |
| --- | --- |
| `--dry-run` | Tampilkan perubahan tanpa menulis; menampilkan diff |
| `--model <id>` | Tetapkan ke model (diselesaikan terhadap katalog tanpa filter) |
| `--profile <name>` | Profil bernama. Menambah entri FreeLLMAPI kedua dan membiarkan entri default Anda seperti aslinya (Codex `codex --profile NAME`, Claude `CLAUDE_CONFIG_DIR`, alat lain entri `freellmapi-<name>` atau berkas terpisah) |
| `--context-window max\|<tokens>` | Hanya `setup-claude` dan `launch`. Menyetel `CLAUDE_CODE_AUTO_COMPACT_WINDOW`. Default: `context_window` dari `auto` (jendela yang sebagian besar model Anda pegang). `max`: `max_context_window` dari `auto` (model terbesar yang mampu tool). Lihat [Claude Code mengemas dekat 105k](../troubleshooting/01-common-issues.md#claude-code-compacts-near-105k-tokens) |

## Terkait

- [Config files](02-config-files.md) — strategi merge, `tools.json`, menambah generator baru.
- [Clients & agents](../clients/01-agent-clients.md) — resep koneksi per agen, token URL tanpa header, MCP.