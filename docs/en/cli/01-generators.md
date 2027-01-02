**English** · [简体中文](../../zh-cn/cli/01-generators.md)

# Setup generators

## Usage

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

Every generator (`cli/src/tools.ts`) fetches the live catalog, resolves `--model` against the unfiltered catalog (`c942352`), backs up existing config with a timestamped copy, and merges without clobbering unrelated keys. Files that hold the API key are written `0600`; other files keep their existing mode (`0644` when new).

## Generator table

| Command | Target file | Protocol | Notes |
| --- | --- | --- | --- |
| `setup-claude` | `~/.claude/settings.json` | Anthropic Messages | `ANTHROPIC_BASE_URL`/`AUTH_TOKEN`/`MODEL`, `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1`, `launch` zero-persistence launcher |
| `setup-codex` | `~/.codex/config.toml`, key in `~/.codex/.env` (0600; `$CODEX_HOME` when set) | OpenAI Responses | `[model_providers.freellmapi]` `wire_api=responses`, `launch-codex` launcher |
| `setup-cline` | `~/.cline/data/settings/providers.json` | OpenAI Chat | Cline |
| `setup-continue` | `~/.continue/config.yaml`, key in `~/.continue/.env` | OpenAI Chat | Continue |
| `setup-aider` | `~/.aider.conf.yml` | OpenAI Chat | Aider pair-programmer |
| `setup-opencode` | `~/.config/opencode/opencode.json` + key in `~/.local/share/opencode/auth.json` | OpenAI Chat | OpenCode agent |
| `setup-goose` | `~/.config/goose/config.yaml` | OpenAI Chat | Goose agent |
| `setup-qwen` | `~/.qwen/settings.json` | OpenAI/Gemini | Qwen Code, `/v1` or native `/v1beta` |
| `setup-roo` | `~/.roo/freellmapi.json`, `~/.roo/freellmapi-cli.json`, `~/.roo/cli-settings.json` | OpenAI Chat | Roo Code (import files; the notes say how to load them) |
| `setup-kilo` | `~/.config/kilo/kilo.jsonc` | OpenAI Chat | Kilo Code |
| `setup-crush` | `~/.config/crush/crush.json` | OpenAI Chat | Crush (charmbracelet) |
| `setup-dsh` | `~/.dsh/cordis.patch.yml` (+ `settings.yaml` for older releases), key in `~/.dsh/.env` (`$DSH_HOME` when set) | OpenAI Chat | DeepSeek Harness (#995) |
| `setup-mimo` | `~/.config/mimocode/config.json` (`$MIMOCODE_HOME/config` when set) | OpenAI Chat | MiMo Code: `provider.freellmapi` (`npm: @ai-sdk/openai-compatible`, `options.baseURL` = `/v1`, `options.apiKey` = `{env:FREELLMAPI_API_KEY}`, per-model `limit.context`/`limit.output`) and `model: freellmapi/<id>` (#1003) |
| `setup-atomcode` | `~/.atomcode/config.toml` | OpenAI Chat | `default_model=freellmapi` + `[provider_accounts.freellmapi]` + `[models.freellmapi]`; preserves unrelated configuration |
| `setup-openclaw` | `~/.openclaw/openclaw.json` + key in `~/.openclaw/.env` | OpenAI Chat | OpenClaw |
| `setup-hermes` | `~/.hermes/config.yaml` + `~/.hermes/.env` (`%LOCALAPPDATA%\hermes` on Windows) | OpenAI Chat | Hermes Agent |
| `setup-pi` | `~/.pi/agent/models.json` + `settings.json` | OpenAI Chat | Pi |
| `setup-reasonix` | `~/.reasonix/config.toml` + `.env` (`%APPDATA%\reasonix` on Windows) | OpenAI Chat | Reasonix |
| `setup-zcode` | `~/.zcode/v2/provider_config.json` | OpenAI Chat | ZCode |
| `setup-zero` | `~/.config/zero/config.json` (`%APPDATA%\zero` on Windows) | OpenAI Chat | Zero |
| `setup-dyad` | guide only | OpenAI Chat | Prints the Dyad custom provider values (no file) |
| `setup-cursor` | guide only | OpenAI Chat | Manual `Cursor Settings → Models → Add Model` (no file) |
| `setup-generic` | guide only | OpenAI Chat | Any OpenAI-compatible client |

## Zero-persistence launchers

```bash
npx freellmapi launch            # runs `claude` with ANTHROPIC_BASE_URL/AUTH_TOKEN/MODEL in its env
npx freellmapi launch-codex      # runs `codex -c model_provider="freellmapi" ...` with FREELLMAPI_API_KEY in its env
```

These do not write config files; the key and model go only into the child process (env vars, plus `-c` overrides for Codex). Useful for ephemeral or shared machines.

## `freellmapi doctor`

```bash
npx freellmapi doctor
```

Proves a client's requests reach this gateway: for `claude` and `codex` it resolves the base URL each tool will really use (environment over config file) and probes that URL's `/livez`. It exits non-zero when a tool is not routed here.

## Status, usage and request log

```bash
npx freellmapi status
npx freellmapi usage --range 30d --top 5
npx freellmapi requests --status error --limit 50
```

Read-only views of a running gateway, backed by `/livez` and `/api/analytics/{summary,by-platform,requests}` (`cli/src/status.ts`, `cli/src/analytics.ts`). Each prints a table, or JSON with `--json`.

| Command | Flags | Output |
| --- | --- | --- |
| `status` | | Reachability and version (no token needed). With `FREELLMAPI_DASHBOARD_TOKEN` or `--token`: keys per platform and enabled/total models for chat, media, embedding, search, decision. Exit 1 when unreachable or unavailable. |
| `usage` | `--range 24h\|7d\|30d\|all` (default `7d`), `--top N` (default 10) | Totals plus one row per provider or custom endpoint. |
| `requests` | `--range` (default `24h`), `--status success\|error\|canceled`, `--limit N` (default 20, max 500) | Newest requests first with a one-line error. |

`usage` and `requests` need the dashboard session token, shared with `keys` through `cli/src/dashboard.ts`. Provider keys and the token are never printed.

## Models and key switches

```bash
npx freellmapi models list --kind media --disabled
npx freellmapi models enable 42 43
npx freellmapi keys disable groq --id 7
npx freellmapi models add new-models.json --dry-run
```

`models` (`cli/src/dashboard-models.ts`) lists and toggles models through the dashboard route of each kind: `/api/models`, `/api/media`, `/api/embeddings`, `/api/search/engines`, `/api/decisions/models`. `--kind chat|media|embedding|search|decision` (default `chat`); `list` also takes `--platform a,b`, `--enabled|--disabled`, `--json`. Embedding toggles go in one `PUT /api/embeddings` that keeps each row's priority. `keys enable|disable <platform> [--id N]` uses `PATCH /api/keys/:id`, or `PATCH /api/keys/platform/:platform` without `--id`. Both need the dashboard session token.

`models add <file.json> [--dry-run]` registers chat models from a JSON array through `POST /api/models` (fields as in `createModelSchema`: `platform` and `modelId` required; `displayName`, `contextWindow`, `rpmLimit`, `rpdLimit`, `tpmLimit`, `tpdLimit`, `monthlyTokenBudget`, `supportsVision`, `supportsTools`, `keyId`, `endpointScope` optional). All rows are validated before the first request; the result is one `added`, `present` or `failed` line per row, confirmed by reading `/api/models` back, with exit 1 on any failure. `--dry-run` sends no POST.

## Settings and test sample

```bash
npx freellmapi settings get output-limit
npx freellmapi settings set output-limit '{"mode":"auto"}'
npx freellmapi test-sample --platform groq -n 2 --seed 7
```

`settings get [name]` and `settings set <name> <json>` (`cli/src/dashboard-settings.ts`) wrap `GET/PUT /api/settings/<name>` for a fixed list of non-secret router settings: `agent-compatibility`, `anthropic-map`, `compression`, `enable-mcp`, `fusion`, `gemini-map`, `guardrails`, `headroom`, `min-context-window`, `min-reliability-floor`, `output-limit`, `provider-moment-attribution`, `system-date`, `task-weight-share`, `unify`, `update-check`. `set` validates the body against a local copy of each PUT schema and sends it unchanged, so the body is the JSON shown by `settings --help` (for `fusion`, `anthropic-map` and `gemini-map` the config or map itself, not the wrapper `GET` returns). `--dry-run` validates only. `api-key`, `url-tokens` and `proxy` are not exposed.

`test-sample (--platform a,b | --all) [-n 2] [--pace SECONDS] [--seed N]` (`cli/src/test-sample.ts`) tests at most `-n` random enabled chat models per platform through `POST /api/models/:id/test`, one at a time with `--pace` seconds between calls (default 2). A 429 from the server's five-second per-model throttle is retried once. It prints model, result, latency and a one-line error, and exits 1 if any test failed; the printed seed reproduces the sample. Tests spend real free-tier quota.

## Common flags

| Flag | Effect |
| --- | --- |
| `--dry-run` | Preview changes without writing; shows diff |
| `--model <id>` | Pin to a model (resolved against unfiltered catalog) |
| `--profile <name>` | Named profile. Adds a second FreeLLMAPI entry and leaves your default entry as it is (Codex `codex --profile NAME`, Claude `CLAUDE_CONFIG_DIR`, other tools a `freellmapi-<name>` entry or a separate file) |
| `--context-window max\|<tokens>` | `setup-claude` and `launch` only. Sets `CLAUDE_CODE_AUTO_COMPACT_WINDOW`. Default: the `context_window` of `auto` (the window most of your models hold). `max`: the `max_context_window` of `auto` (your largest tool-capable model). See [Claude Code compacts near 105k](../troubleshooting/01-common-issues.md#claude-code-compacts-near-105k-tokens) |

## Related

- [Config files](02-config-files.md) — merge strategies, `tools.json`, adding a new generator.
- [Clients & agents](../clients/01-agent-clients.md) — per-agent wiring recipes, headerless URL tokens, MCP.
