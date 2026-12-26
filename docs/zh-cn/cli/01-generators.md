[English](../../en/cli/01-generators.md) · **简体中文**

# 安装生成器

## 用法

```bash
npx freellmapi setup-claude        # 接入 Claude Code
npx freellmapi setup-codex         # 接入 Codex CLI
npx freellmapi setup-dsh           # 接入 DeepSeek Harness
npx freellmapi setup-mimo          # 接入 MiMo Code
npx freellmapi setup-atomcode      # 接入 AtomCode
npx freellmapi --dry-run setup-claude  # 预览而不写入
npx freellmapi setup-claude --model gpt-4o  # 固定模型
npx freellmapi setup-claude --context-window max  # 按您最大的模型设定 Claude Code 的上下文
```

每个生成器（`cli/src/tools.ts`）都会拉取实时目录、对照未过滤目录解析 `--model`（`c942352`）、对已有配置做带时间戳的备份，并在不覆盖无关键的前提下合并。含有 API 密钥的文件以 `0600` 权限写入；其他文件保留原有权限（新文件为 `0644`）。

## 生成器一览

| 命令 | 目标文件 | 协议 | 备注 |
| --- | --- | --- | --- |
| `setup-claude` | `~/.claude/settings.json` | Anthropic Messages | `ANTHROPIC_BASE_URL`/`AUTH_TOKEN`/`MODEL`、`CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1`、`launch` 零持久化启动器 |
| `setup-codex` | `~/.codex/config.toml`，密钥写入 `~/.codex/.env`（0600；设置了 `$CODEX_HOME` 时以其为准） | OpenAI Responses | `[model_providers.freellmapi]` `wire_api=responses`、`launch-codex` 启动器 |
| `setup-cline` | `~/.cline/data/settings/providers.json` | OpenAI Chat | Cline |
| `setup-continue` | `~/.continue/config.yaml`，密钥写入 `~/.continue/.env` | OpenAI Chat | Continue |
| `setup-aider` | `~/.aider.conf.yml` | OpenAI Chat | Aider 结对编程 |
| `setup-opencode` | `~/.config/opencode/opencode.json` + 密钥写入 `~/.local/share/opencode/auth.json` | OpenAI Chat | OpenCode 智能体 |
| `setup-goose` | `~/.config/goose/config.yaml` | OpenAI Chat | Goose 智能体 |
| `setup-qwen` | `~/.qwen/settings.json` | OpenAI/Gemini | Qwen Code，`/v1` 或原生 `/v1beta` |
| `setup-roo` | `~/.roo/freellmapi.json`、`~/.roo/freellmapi-cli.json`、`~/.roo/cli-settings.json` | OpenAI Chat | Roo Code（导入文件；输出的说明会告诉您如何加载） |
| `setup-kilo` | `~/.config/kilo/kilo.jsonc` | OpenAI Chat | Kilo Code |
| `setup-crush` | `~/.config/crush/crush.json` | OpenAI Chat | Crush（charmbracelet） |
| `setup-dsh` | `~/.dsh/cordis.patch.yml`（旧版本另写 `settings.yaml`），密钥写入 `~/.dsh/.env`（设置了 `$DSH_HOME` 时以其为准） | OpenAI Chat | DeepSeek Harness（#995） |
| `setup-mimo` | `~/.config/mimocode/config.json`（设置了 `$MIMOCODE_HOME` 时为 `$MIMOCODE_HOME/config`） | OpenAI Chat | MiMo Code：`provider.freellmapi`（`npm: @ai-sdk/openai-compatible`、`options.baseURL` = `/v1`、`options.apiKey` = `{env:FREELLMAPI_API_KEY}`、每个模型的 `limit.context`/`limit.output`）以及 `model: freellmapi/<id>`（#1003） |
| `setup-atomcode` | `~/.atomcode/config.toml` | OpenAI Chat | `default_model=freellmapi` + `[provider_accounts.freellmapi]` + `[models.freellmapi]`；保留无关配置 |
| `setup-openclaw` | `~/.openclaw/openclaw.json` + 密钥写入 `~/.openclaw/.env` | OpenAI Chat | OpenClaw |
| `setup-hermes` | `~/.hermes/config.yaml` + `~/.hermes/.env`（Windows 上为 `%LOCALAPPDATA%\hermes`） | OpenAI Chat | Hermes Agent |
| `setup-pi` | `~/.pi/agent/models.json` + `settings.json` | OpenAI Chat | Pi |
| `setup-reasonix` | `~/.reasonix/config.toml` + `.env`（Windows 上为 `%APPDATA%\reasonix`） | OpenAI Chat | Reasonix |
| `setup-zcode` | `~/.zcode/v2/provider_config.json` | OpenAI Chat | ZCode |
| `setup-zero` | `~/.config/zero/config.json`（Windows 上为 `%APPDATA%\zero`） | OpenAI Chat | Zero |
| `setup-dyad` | 仅指引 | OpenAI Chat | 打印 Dyad 自定义提供方的填写值（无文件） |
| `setup-cursor` | 仅指引 | OpenAI Chat | 手动 `Cursor Settings → Models → Add Model`（无文件） |
| `setup-generic` | 仅指引 | OpenAI Chat | 任意 OpenAI 兼容客户端 |

## 零持久化启动器

```bash
npx freellmapi launch            # 以 env 中的 ANTHROPIC_BASE_URL/AUTH_TOKEN/MODEL 启动 `claude`
npx freellmapi launch-codex      # 以 env 中的 FREELLMAPI_API_KEY 运行 `codex -c model_provider="freellmapi" ...`
```

这些命令不会写入配置文件；密钥和模型只进入子进程（环境变量，Codex 另加 `-c` 覆盖参数）。适用于临时或共享机器。

## `freellmapi doctor`

```bash
npx freellmapi doctor
```

验证客户端请求是否到达本网关：对 `claude` 和 `codex`，它按各工具自身的方式解析实际使用的基础 URL（环境变量优先于配置文件），再探测该 URL 的 `/livez`。若有工具未路由到本网关，则以非零状态退出。

## 状态、用量与请求日志

```bash
npx freellmapi status
npx freellmapi usage --range 30d --top 5
npx freellmapi requests --status error --limit 50
```

对运行中网关的只读视图，基于 `/livez` 与 `/api/analytics/{summary,by-platform,requests}`（`cli/src/status.ts`、`cli/src/analytics.ts`）。默认输出表格，加 `--json` 输出 JSON。

| 命令 | 参数 | 输出 |
| --- | --- | --- |
| `status` | | 可达性与版本（无需令牌）。设置 `FREELLMAPI_DASHBOARD_TOKEN` 或 `--token` 后，另列出各平台的密钥数，以及 chat、media、embedding、search、decision 各类已启用/总模型数。无法访问或不可用时退出码为 1。 |
| `usage` | `--range 24h\|7d\|30d\|all`（默认 `7d`）、`--top N`（默认 10） | 总计，加上每个提供商或自定义端点一行。 |
| `requests` | `--range`（默认 `24h`）、`--status success\|error\|canceled`、`--limit N`（默认 20，最大 500） | 按时间倒序，错误信息压缩为一行。 |

`usage` 与 `requests` 需要仪表盘会话令牌，通过 `cli/src/dashboard.ts` 与 `keys` 共用。提供商密钥和令牌均不会被打印。

## 模型与密钥开关

```bash
npx freellmapi models list --kind media --disabled
npx freellmapi models enable 42 43
npx freellmapi keys disable groq --id 7
npx freellmapi models add new-models.json --dry-run
```

`models`（`cli/src/dashboard-models.ts`）通过各类别的仪表盘路由列出并切换模型：`/api/models`、`/api/media`、`/api/embeddings`、`/api/search/engines`、`/api/decisions/models`。`--kind chat|media|embedding|search|decision`（默认 `chat`）；`list` 还支持 `--platform a,b`、`--enabled|--disabled`、`--json`。embedding 的切换合并为一次 `PUT /api/embeddings`，并保留各行的 priority。`keys enable|disable <platform> [--id N]` 使用 `PATCH /api/keys/:id`；不带 `--id` 时使用 `PATCH /api/keys/platform/:platform`。两者都需要仪表盘会话令牌。

`models add <file.json> [--dry-run]` 从 JSON 数组通过 `POST /api/models` 注册 chat 模型（字段同 `createModelSchema`：`platform`、`modelId` 必填；`displayName`、`contextWindow`、`rpmLimit`、`rpdLimit`、`tpmLimit`、`tpdLimit`、`monthlyTokenBudget`、`supportsVision`、`supportsTools`、`keyId`、`endpointScope` 可选）。首个请求发出前会校验所有行；每行输出一条 `added`、`present` 或 `failed`，并回读 `/api/models` 确认，任一失败则退出码为 1。`--dry-run` 不发送 POST。

## 设置与抽样测试

```bash
npx freellmapi settings get output-limit
npx freellmapi settings set output-limit '{"mode":"auto"}'
npx freellmapi test-sample --platform groq -n 2 --seed 7
```

`settings get [name]` 与 `settings set <name> <json>`（`cli/src/dashboard-settings.ts`）封装固定清单内非敏感路由设置的 `GET/PUT /api/settings/<name>`：`agent-compatibility`、`anthropic-map`、`compression`、`enable-mcp`、`fusion`、`gemini-map`、`guardrails`、`headroom`、`min-context-window`、`min-reliability-floor`、`output-limit`、`provider-moment-attribution`、`system-date`、`task-weight-share`、`unify`、`update-check`。`set` 先按本地复制的各 PUT schema 校验，再原样发送，请求体即 `settings --help` 给出的 JSON（`fusion`、`anthropic-map`、`gemini-map` 为配置或映射本身，而不是 `GET` 返回的外层包装）。`--dry-run` 只校验。`api-key`、`url-tokens`、`proxy` 不开放。

`test-sample (--platform a,b | --all) [-n 2] [--pace SECONDS] [--seed N]`（`cli/src/test-sample.ts`）通过 `POST /api/models/:id/test`，对每个平台最多随机抽取 `-n` 个已启用的 chat 模型，逐个测试，调用间隔 `--pace` 秒（默认 2）。服务端对每个模型有五秒节流，遇到 429 会在窗口后重试一次。输出模型、结果、延迟和单行错误，任一失败则退出码为 1；打印出的 seed 可复现同一抽样。测试会消耗真实的免费额度。

## 通用参数

| 参数 | 作用 |
| --- | --- |
| `--dry-run` | 预览变更而不写入；显示 diff |
| `--model <id>` | 固定到指定模型（对照未过滤目录解析） |
| `--profile <name>` | 命名配置档（Codex `codex --profile NAME`、Claude `CLAUDE_CONFIG_DIR`） |
| `--context-window max\|<tokens>` | 仅用于 `setup-claude` 和 `launch`。设置 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`。默认值：`auto` 的 `context_window`（您多数模型都具备的窗口）。`max`：`auto` 的 `max_context_window`（您最大的支持工具调用的模型）。见[常见问题](../troubleshooting/01-common-issues.md)中的“Claude Code 在约 105k 词元处压缩” |

## 相关

- [配置文件](02-config-files.md) —— 合并策略、`tools.json`、新增生成器。
- [客户端与编程智能体](../clients/01-agent-clients.md) —— 按智能体接入配方、无头 URL 令牌、MCP。
