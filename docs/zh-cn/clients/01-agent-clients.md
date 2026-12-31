[English](../../en/clients/01-agent-clients.md) · **简体中文**

# 客户端与编程智能体

[← 返回 README](../README.md) · [文档索引](../README.md) · [所有支持的智能体](02-supported-agents.md)

- [OpenAI 兼容客户端](#openai-兼容客户端)
- [Dyad](#dyad)
- [Claude Desktop（第三方网关）](#claude-desktop第三方网关)
- [编程智能体](#编程智能体)
- [QwenPaw](#qwenpaw)
- [原生 Gemini 客户端](#原生-gemini-客户端)
- [Ollama 客户端](#ollama-客户端)
- [无头客户端](#无头客户端)
- [MCP 服务器](#mcp-服务器)
- [VS Code 幽灵文本自动完成（Continue）](#vs-code-幽灵文本自动完成continue)
- [上下文交接](#上下文交接)

## OpenAI 兼容客户端

任何能指向 OpenAI 兼容 base URL 的客户端都能使用 FreeLLMAPI：

- **LangChain、LlamaIndex、官方 OpenAI SDK**：把 `base_url` 设为
  `http://localhost:3001/v1`，使用仪表盘里的统一密钥。
- **本地 GPU 盒子**：为 Ollama、llama.cpp、LM Studio、vLLM 或内部网关添加自定义 OpenAI 兼容端点。

## Tencent WorkBuddy

WorkBuddy 的自定义模型表单会严格按照填写的 URL 发送请求，不会自动追加 `/chat/completions`。在对话界面打开模型选择器，选择 **+ Configure Custom Model**，再选 **Custom**，然后填写：

- **URL**：桌面应用用 `http://127.0.0.1:31415/v1/chat/completions`，自托管服务器用 `http://localhost:3001/v1/chat/completions`。自 v0.16.53 起，只写到 `…/v1` 也可以。
- **API Key**：仪表盘（或托盘弹出面板）里的统一密钥。
- **Model**：填 `auto` 由 FreeLLMAPI 自动挑选，或填仪表盘**模型**页面上的任意模型 id。

WorkBuddy 的自定义模型只支持 OpenAI Chat Completions，而 FreeLLMAPI 在这个 URL 上提供的正是它。您仍需在**密钥**下至少添加一个提供方密钥；建议先在**试验台**确认请求能正常返回。如果 WorkBuddy 运行在另一台机器上，请在桌面应用的托盘菜单中打开**允许局域网访问**，并用本机的局域网地址代替 `127.0.0.1`。

## Dyad

[Dyad](https://www.dyad.sh) 是一款开源的桌面应用构建工具。它把 FreeLLMAPI 当作自定义 OpenAI 兼容提供方，通过 Chat Completions 通信，支持流式和工具调用。Dyad 把自定义提供方存在自己的数据库里，密钥存在系统钥匙串中，因此没有配置文件可写；`npx freellmapi setup-dyad --url http://localhost:3001` 会打印出已填好您密钥的各项配置值。

1. 在 Dyad 中打开 **Settings**，滚动到 **AI Providers**，选择 **Add custom provider**。
2. 填写表单：
   - **Provider ID**：`freellmapi`（不含空格）
   - **Display Name**：`FreeLLMAPI`
   - **API Base URL**：自托管服务器用 `http://localhost:3001/v1`，桌面应用用 `http://127.0.0.1:31415/v1`。保留 `/v1`：Dyad 会在您填写的 URL 后直接拼接 `/models` 和 `/chat/completions`。
   - **Environment Variable**：留空。
3. 打开新建的 **FreeLLMAPI** 提供方，选择 **Setup API Key**，粘贴仪表盘里的统一密钥。
4. 在 **Models** 下选择 **Import Models**，从实时模型列表中挑选；或选择 **Add Custom Model**，**Model ID** 填 `auto`（由 FreeLLMAPI 挑选模型）或模型页面上的任意 id。**Max Output Tokens** 和 **Context Window** 可以留空。
5. 在 Dyad 对话界面的模型选择器中选中该模型。

如果导入模型时 Dyad 报告 "The provider endpoint did not return valid JSON"，或对话时出现带 HTML 正文的 `404 Not Found`，说明 base URL 缺少 `/v1`。较新的 FreeLLMAPI 版本也接受只写源地址，但 `/v1` 对所有版本都有效。

## Claude Desktop（第三方网关）

Claude Desktop 可以把 FreeLLMAPI 当作第三方推理网关使用。它使用 Anthropic Messages API，所以 base URL 是**不带 `/v1` 的源地址**。Claude Desktop 会自行追加 `/v1/models` 和 `/v1/messages`。

FreeLLMAPI 不是 Claude 的技能（skill）、插件或扩展。您不需要向 Claude 上传任何文件。FreeLLMAPI 运行在您的电脑上，Claude Desktop 把请求发到那里。您只需要给 Claude Desktop 两个值：一个 URL 和一个密钥。

1. 如果您已在 Claude Desktop 中登录，请先退出登录。在登录界面打开菜单：macOS 上是屏幕顶部的菜单栏，Windows 和 Linux 上是左上角的 **☰** 菜单。
2. 选择 **Help → Troubleshooting → Enable Developer Mode**，然后选择 **Developer → Configure Third-Party Inference…**。
3. 在 **Connection** 部分，把 **Inference provider** 设为 **Gateway**，把 **Credential kind** 设为 **Static API key**。
4. 把 **Gateway base URL** 设为 `http://127.0.0.1:31415`（桌面应用）或 `http://localhost:3001`（服务器安装）。
   - 在桌面应用中，托盘面板的**复制 Claude URL** 按钮会复制这个地址。
   - 在仪表盘上，它是**密钥**页面 **Anthropic** 标签页里的**基础 URL**。
5. 把仪表盘里的统一密钥粘贴到 **Gateway API key**。**Gateway auth scheme** 的两个选项 **Bearer** 和 **x-api-key**，FreeLLMAPI 都接受。
6. 点击 **Test connection**。模型发现会列出 `claude-opus-*`、`claude-sonnet-*` 和 `claude-haiku-*` 这些 id，它们按照密钥页面上的 Claude 模型映射路由到您的免费模型。
7. 点击 **Apply Changes**，然后点击 **Save & Restart**。之后，登录界面会提供通过 FreeLLMAPI 启动 Claude Desktop 的选项。

要回到您平时使用的 Claude 账号，请在登录界面选择 Anthropic 登录选项。这些菜单名称来自 Anthropic 的[安装指南](https://claude.com/docs/third-party/claude-desktop/installation)，在以后的 Claude Desktop 版本中可能会改变。

如果误粘贴了 OpenAI 风格的 URL（`.../v1`），Claude Desktop 会调用 `/v1/v1/models`。FreeLLMAPI 现在会合并重复的 `/v1`，所以照样可用；但旧版本会返回 404，提示 "Gateway /v1/models returned HTTP 404"。

**推理检查超时**（"Gateway was unreachable: The operation was aborted due to timeout"）：连接测试会向发现的某个模型（通常是 `claude-haiku-4-5`）发送一个很小的请求，`max_tokens: 1`。Claude Desktop 只等很短的时间就放弃，而 FreeLLMAPI 要等到某个免费模型回复后才会应答。

- 更新 FreeLLMAPI。旧版本在推理模型还没写出任何文本就用完这 1 个词元的预算时，会逐个改试其他模型，因此测试可能超过时限。
- 打开仪表盘的**日志**页面，找到发往 `claude-haiku-4-5` 的请求。它会显示由哪个模型应答、用了多长时间。
- 如果第一个模型很慢，在密钥页面的 Claude 模型映射中把 **Haiku** 映射到一个快速模型，然后重新测试。
- 在浏览器中打开 `http://127.0.0.1:31415/v1/messages` 测试不了任何东西：该端点只接受 POST 请求，所以浏览器访问总会得到错误。

**"Zip file contains path with invalid characters"**：Claude 在其技能或插件上传界面（claude.ai 上的 **Upload skill**，或 Claude Desktop 中的 **Upload plugin**）拒绝某个 zip 时会显示这条消息。这条消息不是 FreeLLMAPI 产生的，也没有任何 FreeLLMAPI 文件需要上传到那里。

- 要在 Claude Desktop 中使用 FreeLLMAPI，不需要上传任何东西。按上面的步骤操作即可：Claude Desktop 只需要一个 URL 和一个密钥。
- FreeLLMAPI 的下载文件（GitHub 源代码 ZIP，或 `FreeLLMAPI-<version>-win.zip` 这样的发布文件）都不是技能。解压发布文件，在您的电脑上运行应用，见 [安装](../install/01-install.md)。
- 如果您上传的是自己的技能：Anthropic 没有公布确切的规则。其他项目的报告把这条消息与两个原因联系起来：文件名或文件夹名中含有非英文字母；以及在 Windows 上用 PowerShell `Compress-Archive` 制作的 zip，它可能在路径中写入 `\`。请把文件改名为只含字母、数字和短横线的名字，然后用 7-Zip 重新打包，或在 macOS、Linux 上用 `zip -r my-skill.zip my-skill/`。Anthropic 的帮助文档说明，zip 中必须只有一个包含 `SKILL.md` 文件的技能文件夹：[Use skills in Claude](https://support.claude.com/en/articles/12512180-use-skills-in-claude)。

## 编程智能体

请先安装智能体本身：FreeLLMAPI 不附带它们。Claude Code 请参见 [Claude Code 安装指南](https://docs.claude.com/en/docs/claude-code/setup)，然后在新的终端中确认 `claude --version` 能正常运行。桌面应用监听 `http://127.0.0.1:31415`，所以下文中的 `http://localhost:3001` 请换成这个地址。

在 Windows（PowerShell）上，使用仪表盘里的统一密钥：

```powershell
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:31415"
$env:ANTHROPIC_AUTH_TOKEN = "<统一密钥>"
$env:CLAUDE_CODE_AUTO_MODE_SERVER = "0"
claude
```

`CLAUDE_CODE_AUTO_MODE_SERVER=0` 让 Claude Code 的自动模式在 FreeLLMAPI 之后照常工作：Anthropic 服务端的操作审查无法在非 Anthropic 模型上运行，因此 Claude Code 会经由网关用自己的分类器请求检查操作，也不会显示 "isn't eligible" 提示。`setup-claude` 和 `launch` 会替您设置它。见 [REST API 说明](../api/01-rest-api.md)。

### Claude Code 中的图片

Claude Code 有两种发送图片的方式，两种都能经由 FreeLLMAPI 送达模型：

- **粘贴：** Windows 和 WSL 上按 `Alt+V`，macOS 和 Linux 上按 `Ctrl+V`。出现 `[Image #1]` 标记即表示图片已附上。见 [Claude Code: work with images](https://code.claude.com/docs/en/common-workflows#work-with-images)。
- **文件路径：** 把文件拖进窗口，或输入它的路径（例如 `look at C:\Users\me\Pictures\shot.png`）。Claude Code 用其 Read 工具读取文件，FreeLLMAPI 再把图片传给模型。

带图片的请求只会发往带有**视觉**标记的模型。请在**模型 > 对话**中至少启用一个这样的模型（**视觉**筛选会列出它们），并在**密钥**页面为其提供方添加密钥。如果没有可用的视觉模型，请求会立即以 `422 no_vision_model` 失败，并附一条说明需要启用什么的消息；纯文本模型绝不会代为应答。PDF 无法传给模型，请改为发送其文本。

用生成器代替手改客户端配置：

```bash
export FREELLMAPI_API_KEY=<统一密钥>   # 或每条命令传 --api-key
npx freellmapi setup-claude --url http://localhost:3001 --dry-run
npx freellmapi setup-claude --url http://localhost:3001
npx freellmapi setup-dsh --url http://localhost:3001 --api-key <统一密钥>
```

`--dry-run` 打印差异。真实写入会与现有配置合并，并先创建带时间戳的备份。`--profile <name>` 创建一个命名的 Claude/Codex 配置档。实时 `/v1/models` 目录提供模型 id 和上下文窗口。

| 智能体 | 自动化命令 | 手动 base URL | 线上协议 |
| --- | --- | --- | --- |
| **Claude Code** | `setup-claude` 或免凭证 `launch` | `http://localhost:3001` | Anthropic Messages |
| **Codex CLI** | `setup-codex` 或 `launch-codex` | `http://localhost:3001/v1` | Responses (`wire_api = "responses"`) |
| **Cline** | `setup-cline` | `http://localhost:3001/v1` | OpenAI Chat |
| **Continue** | `setup-continue` | `http://localhost:3001/v1` | OpenAI Chat / 旧版 Completions |
| **Aider** | `setup-aider` | `http://localhost:3001/v1` | OpenAI Chat |
| **OpenCode** | `setup-opencode` | `http://localhost:3001/v1` | OpenAI Chat |
| **Goose** | `setup-goose` | `http://localhost:3001/v1` | OpenAI Chat |
| **Qwen Code** | `setup-qwen` | `http://localhost:3001/v1` | OpenAI Chat（原生 Gemini 也可用） |
| **Roo Code** | `setup-roo` | `http://localhost:3001/v1` | OpenAI Chat |
| **Kilo Code** | `setup-kilo` | `http://localhost:3001/v1` | OpenAI Chat |
| **Crush** | `setup-crush` | `http://localhost:3001/v1` | OpenAI Chat |
| **DeepSeek Harness** | `setup-dsh` | `http://localhost:3001/v1` | OpenAI Chat (`api: openai-completions`) |
| **MiMo Code** | `setup-mimo` | `http://localhost:3001/v1` | OpenAI Chat |
| **AtomCode** | `setup-atomcode` | `http://localhost:3001/v1` | OpenAI Chat（`type = "openai"`） |
| **OpenClaw** | `setup-openclaw` | `http://localhost:3001/v1` | OpenAI Chat（`api: openai-completions`） |
| **Hermes Agent** | `setup-hermes` | `http://localhost:3001/v1` | OpenAI Chat（`provider: custom`） |
| **Pi** | `setup-pi` | `http://localhost:3001/v1` | OpenAI Chat（`api: openai-completions`） |
| **Reasonix** | `setup-reasonix` | `http://localhost:3001/v1` | OpenAI Chat（`kind = "openai"`） |
| **ZCode** | `setup-zcode` | `http://localhost:3001/v1` | OpenAI Chat（`openai-chat-completions`） |
| **Zero** | `setup-zero` | `http://localhost:3001/v1` | OpenAI Chat（`openai-compatible`） |
| **QwenPaw** | 手动配置 | `http://localhost:3001/v1` | OpenAI Chat (`chat.completions`) |
| **Cursor** | `setup-cursor` 打印指引 | 公共 `https://…/v1` | OpenAI Chat |
| **其他** | `setup-generic` 打印现成配置块 | `http://localhost:3001/v1` | OpenAI Chat |

根路径与 `/v1` 的区别很重要：Claude Code 期望服务器根路径，因为它会追加 Anthropic Messages 路径。本表中兼容 OpenAI 的客户端——包括 Cline、Aider、Goose、Codex、Continue、OpenCode、Qwen、Roo、Kilo、Crush、MiMo Code、AtomCode、OpenClaw、Hermes Agent、Pi、Reasonix、ZCode、Zero、QwenPaw 和 DeepSeek Harness——期望它们配置的 base URL 包含 `/v1`。

`setup-codex` 把提供方写入 `~/.codex/config.toml`（设置了 `$CODEX_HOME` 时写到那里）。密钥作为 `FREELLMAPI_API_KEY` 写进 `~/.codex/.env`（权限 0600），Codex 启动时会加载它，所以无需导出；`config.toml` 只用 `env_key` 引用它的名字。

ChatGPT 桌面应用读取同一个文件，因此也会切换到 FreeLLMAPI。要恢复原状，请在桌面应用的 Codex 卡片上点击**撤销**，或运行 `npx freellmapi setup-codex --undo`。两者都会恢复你之前的模型设置，并保留文件中的其他内容。卸载 FreeLLMAPI 不会改动 Codex，所以请先撤销，或在卸载后运行该命令。

Codex 每次运行都会打印 "Model metadata for `auto` not found"，因为它不认识网关的模型 id。要给它真实的元数据（上下文窗口、图片支持），请在 `~/.codex/config.toml` 中把该提供方的 `model_catalog_url` 指向 `/v1/codex/models`：

```toml
[model_providers.freellmapi]
# ...existing base_url, env_key and wire_api...
model_catalog_url = "http://localhost:3001/v1/codex/models"
```

该目录保留 Codex 自己的默认系统提示词和工具设置，因此只有这条警告和上下文窗口会发生变化。

### DeepSeek Harness (`dsh`)

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 把每个提供方都作为一条路由放在
`llm-pi-ai.providers` 下面，文件是 `$DSH_HOME/settings.yaml`（默认 `~/.dsh`）。
`setup-dsh` 在那里添加一条 `freellmapi` 路由——`api: openai-completions`、网关的 `/v1` base URL、以及实时目录作为该路由的 `models` 列表（DSH 要求提供方在其自带目录里没有的模型也得列出来）——并把 `freellmapi/auto` 设为默认模型。当前的 DSH 版本改为把 `$DSH_HOME/cordis.patch.yml` 应用到每个配置，所以同样的设置也写到那里；DSH 导入过 `settings.yaml` 后（存在 `settings.yaml.imported` 而不存在 `settings.yaml`），就不再写 `settings.yaml`。密钥写进 `$DSH_HOME/.env`（权限 0600）作为 `FREELLMAPI_API_KEY`，这是 DSH 自己读取的环境层，所以无需导出。所有写入都是结构化合并：文件里其他的路由、注释、设置保持原样。

```bash
npx freellmapi setup-dsh --url http://localhost:3001 --api-key <统一密钥>
npx @deepseek-ai/dsh web
```

设置是热重载的，所以运行中的 `dsh` 下一次请求就会用上这条路由。`--profile <name>` 添加第二条路由（`freellmapi-<name>`）而不改变默认模型；`--model <id>` 固定默认值。路由只声明文本——在 `freellmapi.models` 下给某模型条目加上 `input: [text, image]` 即可发图。尊重 `DSH_HOME`。

### MiMo Code（`mimo`）

[MiMo Code](https://mimo.xiaomi.com/mimocode) 是 OpenCode 的衍生版本，因此任何 OpenAI 兼容端点都可以作为 `provider` 下的一个自定义条目接入——一个用于通信的 `npm` 包（`@ai-sdk/openai-compatible`）、写在 `options` 里的凭据，以及一个 `models` 映射。`setup-mimo` 以 `freellmapi` 为名写入这个条目，并把 `freellmapi/<model>` 设为默认 `model`。

文件是 MiMo 自己的全局配置目录中的 `config.json`：`$XDG_CONFIG_HOME/mimocode`（macOS 和 Linux 上为 `~/.config/mimocode`），设置了 `MIMOCODE_HOME` 时则为 `$MIMOCODE_HOME/config`。该目录依次合并 `config.json`、`mimocode.json` 和 `mimocode.jsonc`，所以生成的文件是优先级最低的一层，您在 `mimocode.json` 中手写的内容仍然优先。写入本身是结构化合并，`config.json` 中已有的其他提供方和设置保持原样。

```bash
npx freellmapi setup-mimo --url http://localhost:3001
export FREELLMAPI_API_KEY=<统一密钥>
mimo
```

密钥以 MiMo 自己的替换语法 `{env:FREELLMAPI_API_KEY}` 引用，因此不会写进配置文件。不存在 `MIMOCODE_API_KEY` 或 `MIMOCODE_BASE_URL`：MiMo 的环境变量用于定位资源和开关功能，并不是配置字段的通用兜底。每个模型都按 MiMo 的 schema 要求声明 `limit.context` 和 `limit.output` 两项，数值均取自实时目录。

### AtomCode（`atomcode`）

[AtomCode](https://atomcode.atomgit.com/docs/en/) 是 AtomGit 用 Rust 编写的终端编程智能体。它读取 `~/.atomcode/config.toml`。`setup-atomcode` 写入 `[provider_accounts.freellmapi]`，其中 `provider = "openai"`、网关的 `/v1` 作为 `base_url`、统一密钥作为 `api_key`。`[models.freellmapi]` 引用这个账户，并保存所选模型及其来自实时目录的 `context_window`。根级的 `default_model` 选中这个模型条目，优先于任何旧版的 `default_provider`。写入是结构化合并：根级键放在已有表之前，两个生成的表被替换，无关的账户、模型、旧版提供方和设置都会保留。

```bash
npx freellmapi setup-atomcode --url http://localhost:3001 --api-key <统一密钥>
atomcode
```

生成器把统一密钥写进配置文件；文件以 0600 权限创建，修改已有文件前会先做带时间戳的备份。`--model <id>` 固定默认模型。重启 AtomCode 即可加载更新后的配置。

### OpenClaw

[OpenClaw](https://docs.openclaw.ai/) 是常驻运行的个人助理，通过其网关接入 WhatsApp、Telegram、Discord 等渠道。它只读取一份 JSON5 文档 `~/.openclaw/openclaw.json`，每个模型端点都是 `models.providers` 下的一个条目；其自带目录不认识的提供方必须写明 `baseUrl`、`api` 和非空的 `models` 列表。`setup-openclaw` 在那里写入一个 `freellmapi` 提供方——`api: openai-completions`、网关的 `/v1` base URL、以及实时目录作为 `models` 列表——并把 `freellmapi/auto` 设为 `agents.defaults.model.primary` 的默认模型。密钥以 OpenClaw 自己的替换语法 `${FREELLMAPI_API_KEY}` 引用，值写进 `~/.openclaw/.env`（权限 0600），这是 OpenClaw 自行加载的全局环境文件，所以无需导出。两次写入都是结构化合并：其他提供方、默认模型上的 `fallbacks`、以及文件里的其他设置保持原样。

```bash
npx freellmapi setup-openclaw --url http://localhost:3001 --api-key <统一密钥>
npm install -g openclaw@latest --allow-scripts=openclaw
openclaw agent exec --model freellmapi/auto "Say hello"   # 无需启动网关守护进程
```

正在运行的 `openclaw gateway` 需要重启才会读到变更。`--profile <name>` 会添加第二个提供方（`freellmapi-<name>`）而不改动默认模型；`--model <id>` 固定默认模型。OpenClaw 对自定义端点只发送 SDK 的通用 User-Agent，所以该提供方带有静态的 `User-Agent: openclaw` 请求头——**智能体**页面的“最近活跃”徽章正是据此点亮。模型默认声明为纯文本；给 `models.providers.freellmapi.models` 里的视觉模型加上 `input: ["text", "image"]` 即可发送图片。设置了 `OPENCLAW_CONFIG_PATH`、`OPENCLAW_STATE_DIR`、`OPENCLAW_HOME` 时会被尊重。

### Hermes Agent（`hermes`）

[Hermes Agent](https://hermes-agent.nousresearch.com/docs/) 是 Nous Research 的自我进化智能体，可在终端使用，也可通过其网关接入 Telegram、Discord 等聊天软件。`~/.hermes/config.yaml` 是端点的唯一事实来源：`OPENAI_BASE_URL` 只对 api.openai.com 生效，`OPENAI_API_KEY` 也只会发给 OpenAI 的主机，所以自定义端点必须写在 `model` 块里。`setup-hermes` 写入这个块——`provider: custom`、`api_mode: chat_completions`、网关的 `/v1` 作为 `base_url`、所选模型作为 `default` 并附上来自实时目录的 `context_length`——并以 Hermes 自己的替换语法 `api_key: "${FREELLMAPI_API_KEY}"` 引用密钥，值写进 `~/.hermes/.env`（权限 0600），Hermes 会自行加载。全新安装自带 `model: ""`（"尚未配置"的哨兵值）；替换它正是 `hermes setup` 会做的事，也正是无人值守首次运行能跳过向导的原因。文件里的其他键保持原样。

```bash
npx freellmapi setup-hermes --url http://localhost:3001 --api-key <统一密钥>
curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash -s -- --skip-setup
hermes -z "Say hello"
```

正在运行的 `hermes gateway` 需要重启才会读到变更。`--profile <name>` 改为添加 `providers.freellmapi-<name>` 条目——在对话里用 `/model custom:freellmapi-<name>:auto` 选择——不改动默认模型；`--model <id>` 固定默认模型。Hermes 对自定义端点只发送 SDK 的通用 User-Agent，所以该块带有 `default_headers: { User-Agent: hermes-agent }`，**智能体**页面的“最近活跃”徽章据此识别。设置了 `HERMES_HOME` 时会被尊重。

### Pi（`pi`）

[Pi](https://pi.dev) 是一个极简的终端智能体框架，可用您自己的扩展、技能和提示词模板来定制。Pi 未内置的端点写在 `~/.pi/agent/models.json` 的 provider 条目里。`setup-pi` 在其中添加 `freellmapi` provider——`api: openai-completions`、网关的 `/v1` 作为 `baseUrl`，并列出实时目录中的全部模型及其上下文窗口（所选模型排在最前）——再在 `~/.pi/agent/settings.json` 中设置 `defaultProvider` 和 `defaultModel`，让全新启动的 `pi` 直接使用它。Pi 不会自行加载 `.env` 文件，所以密钥直接写入 `models.json`（以 0600 权限创建）。两个文件中的其他 provider 和设置保持原样。

```bash
npx freellmapi setup-pi --url http://localhost:3001 --api-key <统一密钥>
npm install -g @earendil-works/pi-coding-agent
pi -p "Say hello"
```

正在运行的会话在打开 `/model` 时会重新加载 `models.json`。`--profile <name>` 改为添加 `freellmapi-<name>` provider——用 `pi --model freellmapi-<name>/<model>` 或在 `/model` 中选择——不改动默认模型；`--model <id>` 固定默认模型。模型声明为纯文本、`reasoning: false`；要给视觉模型发送图片，在其 `input` 中加上 `"image"`。Pi 对自定义端点只发送 SDK 的通用 User-Agent，所以该 provider 带有 `headers: { "User-Agent": "pi-coding-agent" }`，**智能体**页面的“最近活跃”徽章据此识别。设置了 `PI_CODING_AGENT_DIR` 时会被尊重。

### Reasonix（`reasonix`）

[Reasonix](https://github.com/esengine/DeepSeek-Reasonix) 是为 DeepSeek 原生打造、围绕前缀缓存稳定性设计的终端编程智能体。每个端点都是 `~/.reasonix/config.toml`（Windows 上为 `%APPDATA%\reasonix`，设置了 `$REASONIX_HOME` 时以其为准）中的一个 `[[providers]]` 条目。`setup-reasonix` 添加一个名为 `freellmapi` 的条目——`kind = "openai"`、网关的 `/v1` 作为 `base_url`，并列出实时目录中的全部模型（所选模型排在最前）——并把 `default_model` 指向 `freellmapi/<model>`。条目用 `api_key_env = "FREELLMAPI_API_KEY"` 引用密钥，密钥值写入 Reasonix 自行加载的 `~/.reasonix/.env`（0600），无需 export。其他 `[[providers]]` 条目和设置保持原样，重复运行只替换 `freellmapi` 条目。

```bash
npx freellmapi setup-reasonix --url http://localhost:3001 --api-key <统一密钥>
npm install -g reasonix
reasonix -p "Say hello"
```

目录中的每个模型都会以 `freellmapi/<id>` 出现在 `/model` 中。`--profile <name>` 改为添加 `freellmapi-<name>` 条目——用 `reasonix --model freellmapi-<name>/<model>` 选择——不改动默认模型；`--model <id>` 固定默认模型。设置了 `[desktop].provider_access` 时，Reasonix Studio 只列出其中的 provider，请把 `"freellmapi"` 加进去（或在 设置 → 模型 → 访问 中添加）。Reasonix 的 User-Agent 为 `Reasonix/<version>`，**智能体**页面的“最近活跃”徽章据此识别。

### ZCode（`zcode`）

[ZCode](https://zcode.z.ai) 是 Z.ai 为其 GLM 模型打造的编程智能体。桌面端和 CLI 共用同一个 provider 注册表 `~/.zcode/v2/provider_config.json`（可用 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 改变位置）。`setup-zcode` 会在其中添加一个 `freellmapi` provider：`api-key` 访问配置、指向网关 `/v1` 的 `openai-chat-completions` 端点，以及目录中每个模型的一条模型规则（含上下文和输出上限），并把 `freellmapi/auto` 设为默认模型。其他 provider、它们的模型规则和 provider 顺序都会保留，重复运行只替换 `freellmapi` 的条目。ZCode 对自定义 provider 不做环境变量查找，因此密钥保存在该文件中；写入前会先备份，并以 `0600` 权限保护。

```bash
npx freellmapi setup-zcode --url http://localhost:3001 --api-key <统一密钥>
```

运行前请退出 ZCode 桌面端，以免它把内存中的注册表写回该文件。可在模型选择器（或 CLI 的 `/model`）中选择其他 `freellmapi/<model>`。`--profile <name>` 改为添加第二个 `freellmapi-<name>` provider。ZCode 的每个请求都带有自己的 `x-zcode-app-version` 和 `x-title: Z Code@…` 请求头，**智能体**页面的“最近活跃”徽章据此识别。旧的 `~/.zcode/v2/config.json` 和 `~/.zcode/cli/config.json` 只在迁移时读取一次，修改它们不会生效。

### Zero（`zero`）

[Zero](https://github.com/Twigpine/zero) 是一款用 Go 编写的本地终端编程智能体，支持持久化会话与权限控制。它读取 `~/.config/zero/config.json`（macOS/Linux 尊重 `$XDG_CONFIG_HOME`，Windows 为 `%APPDATA%\zero\config.json`）。`setup-zero` 会在 `providers` 中添加 `freellmapi` 条目（`provider: "openai-compatible"`、网关的 `/v1` 作为 `baseURL` 及所选模型）并将 `activeProvider` 设为 `"freellmapi"`。其他 provider 保持原样，重复运行只替换 `freellmapi` 条目。文件以 `0600` 权限写入，Zero 启动时会把内联密钥移入其凭据存储。

```bash
npx freellmapi setup-zero --url http://localhost:3001 --api-key <统一密钥>
npm install -g @twigpine/zero
zero exec "Say hello"
```

`--profile <name>` 改为添加第二个 `freellmapi-<name>` provider 而不改动 `activeProvider`，可在 Zero 中通过 `/provider` 切换。Zero 在每次模型请求中都会发送 `User-Agent: zero/<version>`，**智能体**页面的“最近活跃”徽章据此识别。

### QwenPaw

[QwenPaw](https://github.com/agentscope-ai/QwenPaw) 支持使用 OpenAI
`chat.completions` API 的自定义提供方。先启动 FreeLLMAPI，并从其仪表盘创建或复制统一密钥，
然后在 QwenPaw Console 中打开 **设置 → 模型**：

1. 在 **提供方** 下选择 **添加提供方**。
2. 填写 **提供方 ID**（例如 `freellmapi`）和 **提供方名称**（例如 `FreeLLMAPI`），
   并将 API 兼容模式设为 OpenAI `chat.completions`。
3. 进入该提供方的设置页，将 **Base URL** 设为 `http://localhost:3001/v1`，
   将 **API 密钥** 设为 FreeLLMAPI 统一密钥。
4. 在该提供方的模型页面添加模型。**模型 ID** 可填 `auto` 让 FreeLLMAPI 自动路由，
   或从 `GET http://localhost:3001/v1/models` 复制当前可用的模型 id。
5. 保存后把该模型设为默认（或在单次对话中选用），并发一条消息验证。

如果 QwenPaw 在容器中运行，`localhost` 指向的是该容器，而不是运行 FreeLLMAPI 的宿主机。
请改用 QwenPaw 容器能够访问的主机名或宿主机网关地址，并保留 `/v1` 后缀。不要把统一密钥
放进 URL、截图或 issue 报告。当前 Console 字段名称以 QwenPaw 的
[官方模型配置指南](https://qwenpaw.agentscope.io/docs/models)为准。

## 原生 Gemini 客户端

Gemini CLI 和 Gemini 系客户端能直接说 Google 的线上格式：

```bash
export GOOGLE_GEMINI_BASE_URL=http://localhost:3001
export GEMINI_API_KEY=freellmapi-your-unified-key
gemini
```

原生面实现了 `GET /v1beta/models`、模型元数据、`generateContent`、`streamGenerateContent`（含 `?alt=sse`）和 `countTokens`。鉴权接受 `x-goog-api-key`、Bearer 或 Gemini 的 `?key=` 兜底。首选头部：查询凭证会泄露进历史和代理日志。

**密钥 → 智能体** 标签页把 Gemini Pro、Flash 和 Flash-Lite 系列名映射到 Auto 或某个固定的目录模型。

## Ollama 客户端

Ollama 模拟默认关闭。在 **密钥 → 智能体** 里启用下列模式之一：

- `open-loopback`：本机免密钥。套接字对端必须是
  `127.0.0.1`/`::1`；启用桌面局域网访问不会扩大此范围。
  **Docker 注意事项：** 容器内套接字对端是 Docker 网桥 IP，不是环回，所以此模式甚至拒绝通过发布端口的宿主机本地流量——Docker 部署请用 `key-required`。
- `key-required`：客户端必须发送 `Authorization: Bearer <统一密钥>`。

确切端点是 `/api/tags`、`/api/ps`、`/api/chat`、`/api/generate`、`/api/show`、
`/api/version`、`/api/embed` 和旧版 `/api/embeddings`。流式用
换行分隔 JSON，而非 SSE。把 Zed、JetBrains AI Assistant 或其他
支持 Ollama 的客户端指向 `http://localhost:3001`。

## 无头客户端

如果客户端无法设置头部，在 **密钥 → 智能体** 里单独创建一个可撤销的令牌，然后用：

```text
http://localhost:3001/v1/t/<token>/chat/completions
http://localhost:3001/v1/t/<token>/responses
http://localhost:3001/v1/t/<token>/models
```

同一前缀也暴露 `/api/chat` 和 `/api/tags`。永远别把统一 API 密钥放进 URL。URL 令牌有独立哈希和即时撤销，因为 URL 经常泄露进 shell 历史、反向代理日志和遥测。

## MCP 服务器

在 OpenAI 兼容 API 之上，路由器还是个 **MCP 服务器**：智能体可以请 FreeLLMAPI 的某个模型完成一项文本任务，也能在会话中途内省网关
（可用模型及各模型支持的参数、提供方健康度、用量与缓存统计、
路由策略）。

MCP 接口是一项设置，而非始终开启的端点（#925）。**全新安装默认关闭**；升级时已配置提供方密钥的安装会保持开启，这样已有的 Claude Code 或 Cline 会话不会在升级后中断。可在「密钥」页的**智能体兼容性**里开关，也可以走 API：

```bash
curl -X PUT http://localhost:3001/api/settings/enable-mcp \
  -H "Authorization: Bearer <dashboard-token>" -H "Content-Type: application/json" \
  -d '{"enabled": true}'
```

关闭期间，`/mcp` 的所有方法都会返回 `403` 和一条说明用的 JSON-RPC 错误。

对 Claude Code：

```bash
claude mcp add --transport http freellmapi http://localhost:3001/mcp \
  --header "Authorization: Bearer freellmapi-your-unified-key"
```

任何说 Streamable HTTP 的 MCP 客户端都一样：指向 `/mcp`，用统一密钥作 Bearer 令牌。

### ChatGPT（私有 Secure MCP Tunnel）

`ask_freellmapi` 让您可以在 ChatGPT 对话中直接调用 FreeLLMAPI。它与所有 OpenAI 兼容客户端使用同一套 `/v1/chat/completions` 实现，因此模型路由、回退、响应缓存、提示词压缩、词元记账、执行 id 以及脱敏后的提供方错误都保持一致。结果包含回答、请求的模型和实际服务的模型、用量、路由、回退轨迹、缓存/压缩状态以及执行 id。

三项相关设置刻意分开：

| 设置 | 所在位置 | 示例 |
| --- | --- | --- |
| Base URL | tunnel-client 中的 `mcp.server_urls[].url` | `http://127.0.0.1:3001/mcp` |
| API 密钥 | `FREELLMAPI_MCP_AUTHORIZATION` 环境变量 | `Bearer freellmapi-...` |
| 默认模型 | FreeLLMAPI 的 `MCP_INFERENCE_DEFAULT_MODEL` | `auto`、某个模型 id，或 `auto:<profile>` |

1. 按上文所示启用 MCP 接口。可以在启动 FreeLLMAPI 之前设置默认模型（可选）：

   ```bash
   MCP_INFERENCE_DEFAULT_MODEL=auto
   MCP_INFERENCE_TIMEOUT_MS=120000
   ```

2. 把 [`examples/chatgpt/tunnel-client.yaml.example`](../../../examples/chatgpt/tunnel-client.yaml.example) 复制到仓库之外，或复制成一个被忽略的本地文件，替换其中不属于机密的 `tunnel_id`，两个机密只通过进程环境变量提供。FreeLLMAPI 的变量包含完整的 HTTP 头值，含 `Bearer ` 前缀：

   ```powershell
   $env:CONTROL_PLANE_API_KEY = '<OpenAI tunnel runtime key>'
   $env:FREELLMAPI_MCP_AUTHORIZATION = 'Bearer <FreeLLMAPI unified key>'
   tunnel-client doctor --profile-file .\tunnel-client.yaml --explain
   tunnel-client run --profile-file .\tunnel-client.yaml
   ```

   ```bash
   export CONTROL_PLANE_API_KEY='<OpenAI tunnel runtime key>'
   export FREELLMAPI_MCP_AUTHORIZATION='Bearer <FreeLLMAPI unified key>'
   tunnel-client doctor --profile-file ./tunnel-client.yaml --explain
   tunnel-client run --profile-file ./tunnel-client.yaml
   ```

3. 在 ChatGPT 中启用 **Settings → Security and login → Developer mode**。打开 Plugins 目录，创建一个开发者模式插件，选择 **Tunnel**，再选中您的 tunnel id。保存前请检查发现的工具。先从 `healthcheck` 开始；推理用 `ask_freellmapi`，需要指定模型时用 `list_models`。

隧道的静态 MCP 请求头只会发往配置的 FreeLLMAPI 源地址。不要把任何一个 API 密钥写进 YAML 文件、MCP URL、截图、日志或提交记录。公开插件部署是另一种安全模型，需要一个稳定的公网 HTTPS 端点以及 ChatGPT 要求的鉴权；上面的私有隧道是本地优先的方案。

FreeLLMAPI 设计为本地优先、单用户。您的提供方密钥留在您的 SQLite 里，静态加密，请求从您的机器直达您启用的上游提供方。

## VS Code 幽灵文本自动完成（Continue）

FreeLLMAPI 暴露 `/v1/completions` 给发旧版 OpenAI prompt/suffix 请求的编辑器自动完成客户端。Continue 配置示例：

```yaml
models:
  - name: FreeLLMAPI Autocomplete
    provider: openai
    model: auto
    apiBase: http://localhost:3001/v1
    apiKey: freellmapi-your-unified-key
    useLegacyCompletionsEndpoint: true
    roles:
      - autocomplete
```

## 上下文交接

当 FreeLLMAPI 在对话中途故障转移到另一个模型（额度、限流、冷却），新模型不知道它在接别人的活。**上下文交接**往出站请求里注入一条精简的 `system` 消息，精确告诉新模型这事：

```
FreeLLMAPI context handoff:
You are taking over an ongoing conversation from another model (groq:llama-3 → google:gemini-flash).
Continue the user's task using the conversation context already provided in this request.
Do not restart the task, re-ask already answered setup questions, or discard prior tool results.
Respect the user's latest message as the highest-priority instruction.

Recent session summary:
User: …
Assistant: …
```

**在 `.env` 里启用：**

```env
FREELLMAPI_CONTEXT_HANDOFF=on_model_switch
```

**工作原理：**

- 每会话消息存在内存里（TTL：3 小时）。
- 只有给定会话键的选中模型变了才注入。
- 首次请求、同模型续写、或已有交接消息时不注入。
- 会话键：有 `X-Session-Id` 头则用它，否则用首条用户消息的 SHA-1（同粘性会话）。
- 存储纯内存。不写磁盘、不记日志。

> **重要：** 上下文交接改善了经由 FreeLLMAPI 路由的对话的连贯性。它无法恢复提供方内部的隐藏状态，也无法挽回从未发给代理的消息。
