**English** · [简体中文](../../zh-cn/clients/01-agent-clients.md)

# Clients & coding agents

[← Back to README](../README.md) · [Documentation index](../README.md) · [All supported agents](02-supported-agents.md)

- [OpenAI-compatible clients](#openai-compatible-clients)
- [Dyad](#dyad)
- [Claude Desktop (third-party gateway)](#claude-desktop-third-party-gateway)
- [Coding agents](#coding-agents)
- [QwenPaw](#qwenpaw)
- [Native Gemini clients](#native-gemini-clients)
- [Ollama clients](#ollama-clients)
- [Headerless clients](#headerless-clients)
- [MCP server](#mcp-server)
- [VS Code ghost-text autocomplete (Continue)](#vs-code-ghost-text-autocomplete-continue)
- [Context Handoff](#context-handoff)

## OpenAI-compatible clients

Any client that can target an OpenAI-compatible base URL can use FreeLLMAPI:

- **LangChain, LlamaIndex, official OpenAI SDKs**: set `base_url` to
  `http://localhost:3001/v1` and use the unified key from the dashboard.
- **Local GPU boxes**: add custom OpenAI-compatible endpoints for Ollama,
  llama.cpp, LM Studio, vLLM, or an internal gateway.

## Tencent WorkBuddy

WorkBuddy's custom model form sends requests to the URL exactly as typed; it
does not add `/chat/completions`. In the chat view open the model picker,
choose **+ Configure Custom Model**, pick **Custom**, and fill in:

- **URL**: `http://127.0.0.1:31415/v1/chat/completions` for the desktop app,
  or `http://localhost:3001/v1/chat/completions` for a self-hosted server.
  Since v0.16.53 the bare `…/v1` also works.
- **API Key**: the unified key from the dashboard (or the tray popover).
- **Model**: `auto` to let FreeLLMAPI pick, or any model id from the
  dashboard's Models page.

WorkBuddy only speaks OpenAI Chat Completions for custom models, which is what
FreeLLMAPI serves on that URL. You still need at least one provider key under
**Keys**; check that requests work in the **Playground** first. If WorkBuddy
runs on a different machine, turn on **Allow LAN access** in the desktop app's
tray menu and use that machine's LAN address instead of `127.0.0.1`.

## Dyad

[Dyad](https://www.dyad.sh) is an open-source desktop app builder. It talks to
FreeLLMAPI as a custom OpenAI-compatible provider over Chat Completions, with
streaming and tool calls. Dyad stores custom providers in its own database and
keeps the key in the system keychain, so there is no config file to write;
`npx freellmapi setup-dyad --url http://localhost:3001` prints the values with
your key filled in.

1. In Dyad open **Settings**, scroll to **AI Providers** and choose **Add
   custom provider**.
2. Fill in the form:
   - **Provider ID**: `freellmapi` (no spaces)
   - **Display Name**: `FreeLLMAPI`
   - **API Base URL**: `http://localhost:3001/v1` for a self-hosted server, or
     `http://127.0.0.1:31415/v1` for the desktop app. Keep `/v1`: Dyad adds
     `/models` and `/chat/completions` to this URL as typed.
   - **Environment Variable**: leave empty.
3. Open the new **FreeLLMAPI** provider, choose **Setup API Key** and paste
   the unified key from the dashboard.
4. Under **Models**, choose **Import Models** to pick from the live model list,
   or **Add Custom Model** with **Model ID** `auto` (FreeLLMAPI picks the
   model) or any id from the Models page. **Max Output Tokens** and **Context
   Window** can stay empty.
5. Pick the model in Dyad's chat model picker.

If Dyad reports "The provider endpoint did not return valid JSON" when you
import models, or a `404 Not Found` with an HTML body when you chat, the base
URL is missing `/v1`. Newer FreeLLMAPI builds also accept the bare origin, but
`/v1` works with every version.

## Claude Desktop (third-party gateway)

Claude Desktop can use FreeLLMAPI as a third-party inference gateway. It speaks
the Anthropic Messages API, so the base URL is the **bare origin, without
`/v1`**. Claude Desktop appends `/v1/models` and `/v1/messages` itself.

This gateway replaces Claude's inference provider; it is different from the
local MCP integration. For MCP tools routed through FreeLLMAPI, keep Claude's
normal inference provider and install the [Claude Desktop MCP extension](03-setup-mcp.md#claude-desktop-extension).
If the gateway returns `422` because no available model supports `tool_calling`,
use the MCP extension or enable a tool-capable model/provider before using the
gateway.

This inference-gateway setup is separate from the Claude Desktop MCP
extension; it does not install an extension. FreeLLMAPI runs on your computer,
and Claude Desktop sends its inference requests there. You provide a URL and
key for the gateway.

**Gateway `422` about tool calling:** in **Models > Chat**, add or enable a
tool-capable model in the active **Fallback Chain**. With **Manual** routing,
models outside the chain are not considered even if their quota appears in the
model list. If you pinned a Claude family in **Keys > Anthropic**, map it to a
tool-capable model as well.

1. In Claude Desktop, sign out if you are signed in. On the sign-in screen, open
   the menu: the menu bar on macOS, or the **☰** menu at the top left on Windows
   and Linux.
2. Choose **Help → Troubleshooting → Enable Developer Mode**, then
   **Developer → Configure Third-Party Inference…**.
3. In the **Connection** section, set **Inference provider** to **Gateway** and
   **Credential kind** to **Static API key**.
4. Set the **Gateway base URL** to `http://127.0.0.1:31415` for the desktop app,
   or `http://localhost:3001` for a server install.
   - In the desktop app, the tray panel's **Copy Claude URL** button copies this.
   - On the dashboard it is the **Claude base URL** on the Keys page's **Anthropic** tab.
5. Paste the unified key from the dashboard into **Gateway API key**. FreeLLMAPI
   accepts both **Gateway auth scheme** options, **Bearer** and **x-api-key**.
6. Click **Test connection**. Model discovery lists `claude-opus-*`, `claude-sonnet-*`
   and `claude-haiku-*` ids, which route to your free models according to the
   Claude model mapping on the Keys page.
7. Click **Apply Changes**, then **Save & Restart**. The sign-in screen then lets
   you start Claude Desktop with FreeLLMAPI.

To go back to your normal Claude account, choose the Anthropic sign-in option on
the sign-in screen. The menu names come from Anthropic's
[installation guide](https://claude.com/docs/third-party/claude-desktop/installation)
and can change in a later version of Claude Desktop.

If you paste the OpenAI-style URL (`.../v1`) by mistake, Claude Desktop calls
`/v1/v1/models`. FreeLLMAPI now collapses the duplicate `/v1`, so this works
anyway, but older builds answer 404 with "Gateway /v1/models returned HTTP 404".

**Inference check times out** ("Gateway was unreachable: The operation was
aborted due to timeout"): the connection test sends one small request,
`max_tokens: 1`, to a discovered model, usually `claude-haiku-4-5`. Claude
Desktop gives up after a short wait, while FreeLLMAPI answers only once a free
model has replied.

- Update FreeLLMAPI. Older builds tried model after model when a reasoning model
  used up that 1-token budget before writing any text, so the test could run
  past the time limit.
- Open the dashboard's **Logs** page and find the request to `claude-haiku-4-5`.
  It shows which model answered and how long it took.
- If the first model is slow, map **Haiku** to a fast model in the Claude model
  mapping on the Keys page, then run the test again.
- Opening `http://127.0.0.1:31415/v1/messages` in a browser does not test
  anything: the endpoint takes POST requests only, so a browser always gets an
  error there.

**"Zip file contains path with invalid characters"**: Claude shows this message
when it rejects a zip on its skill or plugin upload screen (**Upload skill** on
claude.ai, or **Upload plugin** in Claude Desktop). FreeLLMAPI does not make
this message, and no FreeLLMAPI file is meant to be uploaded there.

- To use FreeLLMAPI with Claude Desktop, do not upload anything. Follow the
  steps above: a URL and a key are all that Claude Desktop needs.
- The FreeLLMAPI downloads (the GitHub source code ZIP, or a release file such
  as `FreeLLMAPI-<version>-win.zip`) are not skills. Unzip the release and run
  the app on your computer, as in [Install](../install/01-install.md).
- If you upload your own skill: Anthropic does not document the exact rule.
  Reports from other projects link this message to two causes: file or folder
  names with non-English letters, and zips made on Windows with PowerShell
  `Compress-Archive`, which can write `\` in paths. Rename the files to plain
  letters, numbers and dashes. Then make the zip again with 7-Zip, or with
  `zip -r my-skill.zip my-skill/` on macOS or Linux. Anthropic's help says the
  zip must hold one skill folder with a `SKILL.md` file:
  [Use skills in Claude](https://support.claude.com/en/articles/12512180-use-skills-in-claude).

## Coding agents

Install the agent itself first: FreeLLMAPI does not bundle it. For Claude Code, see
[the Claude Code setup guide](https://docs.claude.com/en/docs/claude-code/setup), then check
that `claude --version` works in a new terminal. The desktop app listens on
`http://127.0.0.1:31415`, so use that in place of `http://localhost:3001` below.

On Windows (PowerShell), with the unified key from the dashboard:

```powershell
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:31415"
$env:ANTHROPIC_AUTH_TOKEN = "<unified-key>"
$env:CLAUDE_CODE_AUTO_MODE_SERVER = "0"
claude
```

`CLAUDE_CODE_AUTO_MODE_SERVER=0` keeps Claude Code's auto mode working behind
FreeLLMAPI: Anthropic's server-side action review cannot run on non-Anthropic
models, so Claude Code checks actions with its own classifier requests through
the gateway and does not show the "isn't eligible" notice. `setup-claude` and
`launch` set it for you. See the [REST API notes](../api/01-rest-api.md).

### Images in Claude Code

Claude Code sends an image in two ways, and both reach the model through
FreeLLMAPI:

- **Paste:** `Alt+V` on Windows and WSL, `Ctrl+V` on macOS and Linux. An
  `[Image #1]` chip shows that the image is attached. See
  [Claude Code: work with images](https://code.claude.com/docs/en/common-workflows#work-with-images).
- **File path:** drag the file into the window, or type its path (for example
  `look at C:\Users\me\Pictures\shot.png`). Claude Code reads the file with its
  Read tool, and FreeLLMAPI passes the image on to the model.

A request with an image goes only to a model with the **Vision** badge. Enable
at least one on **Models > Chat** (the **Vision** filter lists them) and add a
key for its provider on the **Keys** page. With no usable vision model, the
request fails at once with `422 no_vision_model` and a message that says what
to enable; a text-only model never answers in its place. PDFs cannot be passed
to the model; send the text instead.

Use the generator instead of hand-editing a client configuration:

```bash
export FREELLMAPI_API_KEY=<unified-key>   # or pass --api-key on each command
npx freellmapi setup-claude --url http://localhost:3001 --dry-run
npx freellmapi setup-claude --url http://localhost:3001
npx freellmapi setup-dsh --url http://localhost:3001 --api-key <unified-key>
```

`--dry-run` prints a diff. Real writes merge with the existing configuration
and create a timestamped backup first. `--profile <name>` creates a named
Claude/Codex profile. The live `/v1/models` catalog supplies the model ids and
context windows.

| Agent | Automated command | Manual base URL | Wire |
| --- | --- | --- | --- |
| **Claude Code** | `setup-claude` or credential-free-on-disk `launch` | `http://localhost:3001` | Anthropic Messages |
| **Codex CLI** | `setup-codex` or `launch-codex` | `http://localhost:3001/v1` | Responses (`wire_api = "responses"`) |
| **Cline** | `setup-cline` | `http://localhost:3001/v1` | OpenAI Chat |
| **Continue** | `setup-continue` | `http://localhost:3001/v1` | OpenAI Chat / legacy Completions |
| **Aider** | `setup-aider` | `http://localhost:3001/v1` | OpenAI Chat |
| **OpenCode** | `setup-opencode` | `http://localhost:3001/v1` | OpenAI Chat |
| **Goose** | `setup-goose` | `http://localhost:3001/v1` | OpenAI Chat |
| **Qwen Code** | `setup-qwen` | `http://localhost:3001/v1` | OpenAI Chat (native Gemini also works) |
| **Roo Code** | `setup-roo` | `http://localhost:3001/v1` | OpenAI Chat |
| **Kilo Code** | `setup-kilo` | `http://localhost:3001/v1` | OpenAI Chat |
| **Crush** | `setup-crush` | `http://localhost:3001/v1` | OpenAI Chat |
| **DeepSeek Harness** | `setup-dsh` | `http://localhost:3001/v1` | OpenAI Chat (`api: openai-completions`) |
| **MiMo Code** | `setup-mimo` | `http://localhost:3001/v1` | OpenAI Chat |
| **AtomCode** | `setup-atomcode` | `http://localhost:3001/v1` | OpenAI Chat (`type = "openai"`) |
| **OpenClaw** | `setup-openclaw` | `http://localhost:3001/v1` | OpenAI Chat (`api: openai-completions`) |
| **Hermes Agent** | `setup-hermes` | `http://localhost:3001/v1` | OpenAI Chat (`provider: custom`) |
| **Pi** | `setup-pi` | `http://localhost:3001/v1` | OpenAI Chat (`api: openai-completions`) |
| **Reasonix** | `setup-reasonix` | `http://localhost:3001/v1` | OpenAI Chat (`kind = "openai"`) |
| **ZCode** | `setup-zcode` | `http://localhost:3001/v1` | OpenAI Chat (`openai-chat-completions`) |
| **Zero** | `setup-zero` | `http://localhost:3001/v1` | OpenAI Chat (`openai-compatible`) |
| **QwenPaw** | Manual setup | `http://localhost:3001/v1` | OpenAI Chat (`chat.completions`) |
| **Cursor** | `setup-cursor` prints the guide | public `https://…/v1` | OpenAI Chat |
| **Anything else** | `setup-generic` prints a ready block | `http://localhost:3001/v1` | OpenAI Chat |

The root-vs-`/v1` distinction matters: Claude Code expects the server root
because it appends the Anthropic Messages path. OpenAI-compatible clients in
this table—including Cline, Aider, Goose, Codex, Continue, OpenCode, Qwen,
Roo, Kilo, Crush, MiMo Code, AtomCode, OpenClaw, Hermes Agent, Pi, Reasonix, ZCode, Zero, QwenPaw, and DeepSeek Harness—expect their configured
base URL to include `/v1`.

`setup-codex` writes the provider to `~/.codex/config.toml` (`$CODEX_HOME` when
set). The key goes into `~/.codex/.env` (mode 0600) as `FREELLMAPI_API_KEY`,
which Codex loads at startup, so nothing needs exporting; `config.toml` only
names it with `env_key`.

The ChatGPT desktop app reads the same file, so it switches to FreeLLMAPI too.
To go back, press **Undo** on the Codex card in the desktop app, or run
`npx freellmapi setup-codex --undo`. Both restore your earlier model settings and
keep everything else in the file. Uninstalling FreeLLMAPI does not change Codex,
so undo it first, or run the command afterwards.

Codex prints "Model metadata for `auto` not found" on every run because it
does not know the gateway's model ids. To give it real metadata (context
window, image support), point the provider's `model_catalog_url` at
`/v1/codex/models` in `~/.codex/config.toml`:

```toml
[model_providers.freellmapi]
# ...existing base_url, env_key and wire_api...
model_catalog_url = "http://localhost:3001/v1/codex/models"
```

The catalog keeps Codex's own default system prompt and tool settings, so
only the warning and the context window change.

### DeepSeek Harness (`dsh`)

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) keeps
every provider as a route under `llm-pi-ai.providers` in
`$DSH_HOME/settings.yaml` (`~/.dsh` by default). `setup-dsh` adds a
`freellmapi` route there — `api: openai-completions`, the gateway's `/v1`
base URL, and the live catalog as the route's `models` list, which DSH
requires for a provider its installed catalog does not ship — and makes
`freellmapi/auto` the default model. Current DSH releases apply
`$DSH_HOME/cordis.patch.yml` to every profile instead, so the same settings
also go there; `settings.yaml` is skipped once DSH has imported it
(`settings.yaml.imported` exists and `settings.yaml` does not). The key goes
into `$DSH_HOME/.env` (mode 0600) as `FREELLMAPI_API_KEY`, the environment
layer DSH reads on its own, so nothing needs exporting. All writes are
structural merges: other routes, comments, and settings in the file are left
as they were.

```bash
npx freellmapi setup-dsh --url http://localhost:3001 --api-key <unified-key>
npx @deepseek-ai/dsh web
```

Settings are hot-reloaded, so a running `dsh` uses the route on its next
request. `--profile <name>` adds a second route (`freellmapi-<name>`) without
changing the default model; `--model <id>` pins the default. Routes are
declared text-only — add `input: [text, image]` to a model entry under
`freellmapi.models` to send it images. `DSH_HOME` is honoured when set.

### MiMo Code (`mimo`)

[MiMo Code](https://mimo.xiaomi.com/mimocode) is an OpenCode derivative, so it
takes any OpenAI-compatible endpoint as a custom entry under `provider` — an
`npm` package to speak with (`@ai-sdk/openai-compatible`), the credentials in
`options`, and a `models` map. `setup-mimo` writes that entry as `freellmapi`
and names `freellmapi/<model>` as the default `model`.

The file is `config.json` in MiMo's own global config directory:
`$XDG_CONFIG_HOME/mimocode` (`~/.config/mimocode` on macOS and Linux), or
`$MIMOCODE_HOME/config` when `MIMOCODE_HOME` is set. That directory merges
`config.json`, `mimocode.json` and `mimocode.jsonc` in that order, so the
generated file is the weakest layer and anything you hand-write in
`mimocode.json` still wins. The write itself is a structural merge, so other
providers and settings already in `config.json` are left as they were.

```bash
npx freellmapi setup-mimo --url http://localhost:3001
export FREELLMAPI_API_KEY=<unified-key>
mimo
```

The key is referenced as `{env:FREELLMAPI_API_KEY}`, MiMo's own substitution
syntax, so it stays out of the config file. There is no `MIMOCODE_API_KEY` or
`MIMOCODE_BASE_URL`: MiMo's environment variables locate resources and toggle
features, they are not a general fallback for config fields. Each model is
declared with the `limit.context` and `limit.output` pair MiMo's schema
requires, both taken from the live catalog.

### AtomCode (`atomcode`)

[AtomCode](https://atomcode.atomgit.com/docs/en/) is AtomGit's terminal
coding agent, written in Rust. It reads `~/.atomcode/config.toml`.
`setup-atomcode` writes `[provider_accounts.freellmapi]` with `provider = "openai"`,
the gateway's `/v1` as `base_url`, and the unified key as `api_key`.
`[models.freellmapi]` references that account and stores the chosen model and
its `context_window` from the live catalog. The root `default_model` selects
this model entry, taking precedence over any legacy `default_provider`.
The write is a structural merge: the root key is placed above existing
tables, the two generated tables are replaced, and unrelated accounts,
models, legacy providers and settings are preserved.

```bash
npx freellmapi setup-atomcode --url http://localhost:3001 --api-key <unified-key>
atomcode
```

The generator writes the unified key into the config file; the file is
created with mode 0600 and a timestamped backup is taken before an existing
one is changed. `--model <id>` pins the default model. Restart AtomCode to
load the updated configuration.

### OpenClaw

[OpenClaw](https://docs.openclaw.ai/) is the always-on personal assistant
that answers on WhatsApp, Telegram, Discord and the other channels its
gateway connects to. It reads one JSON5 document, `~/.openclaw/openclaw.json`,
and every model endpoint is an entry under `models.providers`; a provider its
bundled catalog does not know must spell out `baseUrl`, `api` and a non-empty
`models` list. `setup-openclaw` writes a `freellmapi` provider there —
`api: openai-completions`, the gateway's `/v1` base URL, the live catalog as
its `models` list — and makes `freellmapi/auto` the default model under
`agents.defaults.model.primary`. The key is referenced as
`${FREELLMAPI_API_KEY}`, OpenClaw's own substitution, and the value goes into
`~/.openclaw/.env` (mode 0600), the global env file OpenClaw loads on its own,
so nothing needs exporting. Both writes are structural merges: other
providers, `fallbacks` on the default model, and every other setting in the
file are left as they were.

```bash
npx freellmapi setup-openclaw --url http://localhost:3001 --api-key <unified-key>
npm install -g openclaw@latest --allow-scripts=openclaw
openclaw agent exec --model freellmapi/auto "Say hello"   # no gateway daemon needed
```

A running `openclaw gateway` needs a restart to pick the change up.
`--profile <name>` adds a second provider (`freellmapi-<name>`) without
changing the default model; `--model <id>` pins the default. OpenClaw sends a
bare SDK user agent to custom endpoints, so the provider carries a static
`User-Agent: openclaw` header — that is what lights the "seen recently" badge
on the Agents page. Models are declared text-only; add `input: ["text",
"image"]` to a model entry under `models.providers.freellmapi.models` to send
it images. `OPENCLAW_CONFIG_PATH`, `OPENCLAW_STATE_DIR` and `OPENCLAW_HOME` are
honoured when set.

### Hermes Agent (`hermes`)

[Hermes Agent](https://hermes-agent.nousresearch.com/docs/) is Nous
Research's self-improving agent, in the terminal or behind Telegram, Discord
and the other messengers its gateway serves. `~/.hermes/config.yaml` is its
single source of truth for the endpoint: `OPENAI_BASE_URL` is ignored for
anything but api.openai.com and `OPENAI_API_KEY` is only sent to OpenAI hosts,
so a custom endpoint has to be declared in the `model` block. `setup-hermes`
writes that block — `provider: custom`, `api_mode: chat_completions`, the
gateway's `/v1` as `base_url`, the chosen model as `default` with its
`context_length` from the live catalog — and references the key as
`api_key: "${FREELLMAPI_API_KEY}"`, Hermes's own substitution, with the value
in `~/.hermes/.env` (mode 0600), which Hermes loads on its own. A fresh
install ships `model: ""`, the "not configured" sentinel; replacing it is
exactly what `hermes setup` would do, and it is what lets a headless first
run skip the wizard. Every other key in the file is left as it was.

```bash
npx freellmapi setup-hermes --url http://localhost:3001 --api-key <unified-key>
curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash -s -- --skip-setup
hermes -z "Say hello"
```

A running `hermes gateway` needs a restart to pick the change up.
`--profile <name>` adds a `providers.freellmapi-<name>` entry instead —
picked inside a chat with `/model custom:freellmapi-<name>:auto` — and leaves
the default model alone; `--model <id>` pins the default. Hermes sends a bare
SDK user agent to custom endpoints, so the block carries
`default_headers: { User-Agent: hermes-agent }`, which is what the Agents
page's "seen recently" badge keys on. `HERMES_HOME` is honoured when set.

### Pi (`pi`)

[Pi](https://pi.dev) is a minimal terminal agent harness you extend with your
own extensions, skills and prompt templates. Endpoints it does not ship are
provider entries in `~/.pi/agent/models.json`. `setup-pi` adds a `freellmapi`
provider there — `api: openai-completions`, the gateway's `/v1` as `baseUrl`,
and every model in the live catalog with its context window, the chosen model
first — then sets `defaultProvider` and `defaultModel` in
`~/.pi/agent/settings.json` so a fresh `pi` starts on it. Pi does not load a
`.env` file of its own, so the key is written into `models.json`, which is
created with mode 0600. Other providers and settings in both files are left
as they were.

```bash
npx freellmapi setup-pi --url http://localhost:3001 --api-key <unified-key>
npm install -g @earendil-works/pi-coding-agent
pi -p "Say hello"
```

A running session reloads `models.json` when `/model` is opened.
`--profile <name>` adds a `freellmapi-<name>` provider instead, picked with
`pi --model freellmapi-<name>/<model>` or from `/model`, and leaves the
default model alone; `--model <id>` pins the default. Models are declared
text-only with `reasoning: false`. To send images to a vision model, add
`"image"` to its `input`. Pi sends a bare SDK user agent to custom endpoints,
so the provider carries `headers: { "User-Agent": "pi-coding-agent" }`, which
is what the Agents page's "seen recently" badge keys on.
`PI_CODING_AGENT_DIR` is honoured when set.

### Reasonix (`reasonix`)

[Reasonix](https://github.com/esengine/DeepSeek-Reasonix) is a DeepSeek-native
terminal coding agent built around prefix-cache stability. Every endpoint is a
`[[providers]]` entry in `~/.reasonix/config.toml` (`%APPDATA%\reasonix` on
Windows, `$REASONIX_HOME` when set). `setup-reasonix` adds one named
`freellmapi` — `kind = "openai"`, the gateway's `/v1` as `base_url`, and every
model in the live catalog, the chosen model first — and points `default_model`
at `freellmapi/<model>`. The entry names its key with
`api_key_env = "FREELLMAPI_API_KEY"`; the value goes to `~/.reasonix/.env`
(0600), which Reasonix loads itself, so nothing needs exporting. Your other
`[[providers]]` entries and settings are left as they were, and a rerun
replaces only the `freellmapi` entry.

```bash
npx freellmapi setup-reasonix --url http://localhost:3001 --api-key <unified-key>
npm install -g reasonix
reasonix -p "Say hello"
```

Every catalog model is in `/model` as `freellmapi/<id>`. `--profile <name>`
adds a `freellmapi-<name>` entry instead, picked with
`reasonix --model freellmapi-<name>/<model>`, and leaves the default model
alone; `--model <id>` pins the default. A zero `price` keeps Reasonix's cost
readout at $0. Reasonix Studio only lists the providers in
`[desktop].provider_access` when that list is set, so add `"freellmapi"` there
(or under Settings → Model → Access). Reasonix sends `Reasonix/<version>` as
its user agent, which is what the Agents page's "seen recently" badge keys on.

### ZCode (`zcode`)

[ZCode](https://zcode.z.ai) is Z.ai's coding agent, built for its GLM models.
Its Desktop app and CLI share one provider registry,
`~/.zcode/v2/provider_config.json` (`ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`
moves it). `setup-zcode` adds a `freellmapi` provider there: an `api-key`
access block, an `openai-chat-completions` endpoint at the gateway's `/v1`,
and one model rule per catalog model with its context and output limits. It
also makes `freellmapi/auto` the default model. Your other providers, their
model rules and your provider order are kept, and a rerun replaces only the
`freellmapi` entries. ZCode has no environment-variable lookup for custom
providers, so the key lives in that file; the writer backs the file up first
and keeps it at `0600`.

```bash
npx freellmapi setup-zcode --url http://localhost:3001 --api-key <unified-key>
```

Quit ZCode Desktop before running it so the app does not save its in-memory
registry over the file. Pick another `freellmapi/<model>` in the model picker
(or `/model` in the CLI). `--profile <name>` adds a second
`freellmapi-<name>` provider instead. ZCode tags every request with its own
`x-zcode-app-version` and `x-title: Z Code@…` headers, which is what the
Agents page's "seen recently" badge keys on. The older `~/.zcode/v2/config.json`
and `~/.zcode/cli/config.json` files are only read once, for migration, so
editing them has no effect.

### Zero (`zero`)

[Zero](https://github.com/Twigpine/zero) is a local terminal coding agent
written in Go with durable sessions and permission controls. It reads
`~/.config/zero/config.json` (`$XDG_CONFIG_HOME/zero/config.json` on
macOS/Linux, `%APPDATA%\zero\config.json` on Windows). `setup-zero` adds a
`freellmapi` entry under `providers` (`provider: "openai-compatible"`, the
gateway's `/v1` as `baseURL`, and the chosen model) and sets `activeProvider`
to `"freellmapi"`. Other providers are kept, and rerunning replaces only the
`freellmapi` entry. The key is written with `0600` permissions and Zero moves
inline keys into its credential store on startup.

```bash
npx freellmapi setup-zero --url http://localhost:3001 --api-key <unified-key>
npm install -g @twigpine/zero
zero exec "Say hello"
```

`--profile <name>` adds a second `freellmapi-<name>` provider without changing
`activeProvider`; switch to it with `/provider` in Zero. Zero sends
`User-Agent: zero/<version>` on every model request, which is what the Agents
page's "seen recently" badge keys on.

### QwenPaw

[QwenPaw](https://github.com/agentscope-ai/QwenPaw) supports custom providers
that use the OpenAI `chat.completions` API. Start FreeLLMAPI, create or copy a
unified key from its dashboard, then open **Settings → Models** in the QwenPaw
Console:

1. Under **Providers**, choose **Add Provider**.
2. Give it a **Provider ID** such as `freellmapi` and a **Provider Name** such
   as `FreeLLMAPI`, and set the API compatibility mode to OpenAI
   `chat.completions`.
3. Open the new provider's settings and set **Base URL** to
   `http://localhost:3001/v1` and **API Key** to your FreeLLMAPI unified key.
4. On the provider's models page, add a model. Use `auto` as the **Model ID**
   to let FreeLLMAPI route the request, or copy a current id from
   `GET http://localhost:3001/v1/models`.
5. Save, then pick the model as the default (or per chat) and send a test
   message.

If QwenPaw runs in a container, `localhost` refers to that container rather
than the host running FreeLLMAPI. Use a hostname or host-gateway address that
the QwenPaw container can reach, while keeping the `/v1` suffix. Do not put the
unified key in a URL, screenshot, or issue report. See QwenPaw's
[official model configuration guide](https://qwenpaw.agentscope.io/docs/models)
for the current Console field names.

## Native Gemini clients

Gemini CLI and Gemini-lineage clients can speak Google's wire format directly:

```bash
export GOOGLE_GEMINI_BASE_URL=http://localhost:3001
export GEMINI_API_KEY=freellmapi-your-unified-key
gemini
```

The native surface implements `GET /v1beta/models`, model metadata,
`generateContent`, `streamGenerateContent` (including `?alt=sse`), and
`countTokens`. Authentication accepts `x-goog-api-key`, Bearer, or Gemini's
`?key=` fallback. Prefer the header: query credentials leak into history and
proxy logs.

The **Keys → Agents** tab maps Gemini Pro, Flash, and Flash-Lite family names to
Auto or a pinned catalog model.

## Ollama clients

Ollama emulation is off by default. Enable one of these modes on
**Keys → Agents**:

- `open-loopback`: no key on this machine only. The socket peer must be
  `127.0.0.1`/`::1`; enabling desktop LAN access does not widen it.
  **Docker note:** inside a container the socket peer is the Docker bridge
  IP, not loopback, so this mode refuses even host-local traffic through a
  published port — use `key-required` for Docker deployments.
- `key-required`: clients must send `Authorization: Bearer <unified-key>`.

The exact endpoints are `/api/tags`, `/api/ps`, `/api/chat`, `/api/generate`,
`/api/show`, `/api/version`, `/api/embed`, and legacy `/api/embeddings`. Streaming uses
newline-delimited JSON, not SSE. Point Zed, JetBrains AI Assistant, or another
Ollama-capable client at `http://localhost:3001`.

## Headerless clients

If a client cannot set headers, create a separately revocable token on
**Keys → Agents** and use:

```text
http://localhost:3001/v1/t/<token>/chat/completions
http://localhost:3001/v1/t/<token>/responses
http://localhost:3001/v1/t/<token>/models
```

The same prefix exposes `/api/chat` and `/api/tags`. Never put the unified API
key in a URL. URL tokens have independent hashes and immediate revocation
because URLs routinely leak into shell history, reverse-proxy logs, and
telemetry.

## MCP server

> To let an agent install and set up FreeLLMAPI for you, use the
> [setup MCP server](03-setup-mcp.md). This section is about the router's own `/mcp` endpoint.

On top of the OpenAI-compatible API, the router is an **MCP server**: agents can ask a
FreeLLMAPI model to perform a text task and introspect the gateway mid-session (usable
models and the params each one honors, provider health, usage and cache stats, routing
strategy).

The MCP surface is a setting rather than an always-on endpoint (#925). **Fresh installs
start with it off**; installs that already had provider keys configured when they upgraded
keep it on, so an existing Claude Code or Cline session does not break on upgrade. Toggle
it on the Keys page under **Agent compatibility**, or from the API:

```bash
curl -X PUT http://localhost:3001/api/settings/enable-mcp \
  -H "Authorization: Bearer <dashboard-token>" -H "Content-Type: application/json" \
  -d '{"enabled": true}'
```

While it is off, every verb on `/mcp` answers `403` with a JSON-RPC error saying so.

For Claude Code:

```bash
claude mcp add --transport http freellmapi http://localhost:3001/mcp \
  --header "Authorization: Bearer freellmapi-your-unified-key"
```

Any MCP client that speaks Streamable HTTP works the same way: point it at `/mcp` with the
unified key as a Bearer token.

### ChatGPT (private Secure MCP Tunnel)

`ask_freellmapi` makes FreeLLMAPI directly callable from a ChatGPT conversation. It uses
the same `/v1/chat/completions` implementation as every OpenAI-compatible client, so model
routing, fallback, response caching, prompt compression, token accounting, execution ids,
and redacted provider errors stay consistent. The result includes the answer, requested and
served model, usage, route, fallback trail, cache/compression state, and execution id.

The three relevant settings are deliberately separate:

| Setting | Where it lives | Example |
| --- | --- | --- |
| Base URL | `mcp.server_urls[].url` in tunnel-client | `http://127.0.0.1:3001/mcp` |
| API key | `FREELLMAPI_MCP_AUTHORIZATION` environment variable | `Bearer freellmapi-...` |
| Default model | FreeLLMAPI `MCP_INFERENCE_DEFAULT_MODEL` | `auto`, a model id, or `auto:<profile>` |

1. Enable the MCP surface as shown above. Optionally set the default model before starting
   FreeLLMAPI:

   ```bash
   MCP_INFERENCE_DEFAULT_MODEL=auto
   MCP_INFERENCE_TIMEOUT_MS=120000
   ```

2. Copy [`examples/chatgpt/tunnel-client.yaml.example`](../../../examples/chatgpt/tunnel-client.yaml.example)
   outside the repository or into an ignored local file, replace its non-secret `tunnel_id`,
   and provide both secrets only through the process environment. The FreeLLMAPI variable
   contains the complete HTTP header value, including `Bearer `:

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

3. In ChatGPT, enable **Settings → Security and login → Developer mode**. Open the Plugins
   directory, create a developer-mode plugin, choose **Tunnel**, and select the tunnel id.
   Review the discovered tools before saving. Start with `healthcheck`; use
   `ask_freellmapi` for inference and `list_models` when selecting an explicit model.

The tunnel's static MCP headers are sent only to the configured FreeLLMAPI origin. Do not
put either API key in the YAML file, MCP URL, screenshots, logs, or commits. A public plugin
deployment is a different security model and needs a stable public HTTPS endpoint plus the
authentication required by ChatGPT; the private tunnel above is the local-first path.

FreeLLMAPI is local-first and single-user by design. Your provider keys stay in
your SQLite database, encrypted at rest, and requests go from your machine to the
upstream providers you enabled.

## VS Code ghost-text autocomplete (Continue)

FreeLLMAPI exposes `/v1/completions` for editor autocomplete clients that send legacy OpenAI prompt/suffix requests. Example Continue config:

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

## Context Handoff

When FreeLLMAPI falls over to a different model mid-conversation (quota, rate limit, cooldown), the new model has no idea it is picking up someone else's task. **Context handoff** adds a single compact `system` message to the outbound request that tells the new model exactly that:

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

**Enable it in `.env`:**

```env
FREELLMAPI_CONTEXT_HANDOFF=on_model_switch
```

**How it works:**

- Messages per session are stored in memory (TTL: 3 hours).
- Only injected when the selected model changes for a given session key.
- Not injected on the first request, on same-model continuations, or if a handoff message is already present.
- Session key: `X-Session-Id` header if present, otherwise SHA-1 of the first user message (same as sticky sessions).
- Storage is in-memory only. Nothing is written to disk or logged.

> **Important:** Context Handoff improves continuity for conversations routed through FreeLLMAPI. It cannot recover provider-internal hidden state or messages that were never sent to the proxy.
