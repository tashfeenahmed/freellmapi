**English**

# Using Claude Code plugins with FreeLLMAPI

[← Back to Clients & coding agents](01-agent-clients.md)

Claude Code plugins provide skills, slash commands, hooks, subagents, and MCP
tools inside the Claude Code CLI. FreeLLMAPI serves the Anthropic Messages API
that Claude Code uses, so plugins work when Claude Code is pointed at
FreeLLMAPI. You do not install anything into FreeLLMAPI itself.

For the current list of plugins, use the official
[Claude Marketplace](https://claude.com/marketplace/plugins?works_with=claude-code%2Cclaude)
(backed by [`anthropics/claude-plugins-official`](https://github.com/anthropics/claude-plugins-official)).
The catalog changes often, so this guide links to it instead of keeping a copy.

## 1. Connect Claude Code to FreeLLMAPI

Install Claude Code first (`claude --version` should work in a new terminal),
and start FreeLLMAPI — the desktop app listens on `http://127.0.0.1:31415`,
a self-hosted server on `http://localhost:3001`. Then run:

```bash
npx freellmapi launch
```

Or configure Claude Code directly with the generator:

```bash
npx freellmapi setup-claude --url http://localhost:3001
```

Use `--url http://127.0.0.1:31415` for the desktop app. Both `launch` and
`setup-claude` set `CLAUDE_CODE_AUTO_MODE_SERVER=0` so Claude Code's auto mode
works behind FreeLLMAPI. For manual environment variables and other options,
see [Clients & coding agents](01-agent-clients.md#coding-agents).

## 2. Pull the Claude Code settings file

When Claude Code cannot reach Anthropic (`api.anthropic.com` or `claude.ai`),
claude.ai-synced plugins and skills fail to download or load: terminal sync
requires claude.ai sign-in, feature-flag fetching, and an Anthropic base URL.
Marketplace plugins instead load from `~/.claude/plugins/` without that
round-trip. The settings file in this repository registers the official
marketplace, stops claude.ai sync and background Anthropic traffic, and sets
the gateway flags Claude Code needs:

```bash
curl -fsSL https://raw.githubusercontent.com/tashfeenahmed/freellmapi/main/docs/en/clients/claude-code-freellmapi-settings.json -o ~/.claude/settings.json
npx freellmapi setup-claude --url http://localhost:3001
```

`setup-claude` merges `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, and model
settings into the existing file without removing the keys you pulled. On
Windows, the user file is `%USERPROFILE%\.claude\settings.json`. If you already
have settings, back them up first or copy the keys from
[claude-code-freellmapi-settings.json](claude-code-freellmapi-settings.json)
into your file. To try the pulled file for one session without editing your
settings, run `claude --settings ./claude-code-freellmapi-settings.json`.

The file contains no credentials. What each key does:

| Key | Why |
| --- | --- |
| `extraKnownMarketplaces.claude-plugins-official` | Registers `anthropics/claude-plugins-official` from GitHub with `autoUpdate: false`, so plugins install without Anthropic API access or background update traffic. |
| `syncClaudeAiPlugins`, `syncClaudeAiSkills` | Stop claude.ai-synced plugins and skills that cannot download behind the gateway; use marketplace plugins instead. |
| `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `skipWebFetchPreflight: true` | Turn off feature-flag fetching, auto-updates, and WebFetch's `api.anthropic.com` preflight check. Refresh the catalog manually with `claude plugin marketplace update claude-plugins-official`. |
| `CLAUDE_CODE_AUTO_MODE_SERVER=0`, `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1` | Keep auto mode and the model picker working on routed models. |
| `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1` | Avoid beta headers that some upstream providers reject. Remove it if your upstream supports them; note that it also disables MCP tool search. |

`syncClaudeAiPlugins` and `syncClaudeAiSkills` take effect in user settings
(`~/.claude/settings.json`) or a `--settings` file, not in a project's
`.claude/settings.json`.

## 3. Install a plugin

Choose a plugin in the marketplace and install it in Claude Code:

```text
/plugin install <plugin-name>@claude-plugins-official
```

You can also run `claude plugin install <plugin-name>@claude-plugins-official`
in a separate terminal. This adds `"<plugin-name>@claude-plugins-official": true`
to `enabledPlugins` in your user settings; you can also set that entry by hand
to enable an installed plugin. If Claude Code is already running, run
`/reload-plugins`. Follow the plugin's own setup instructions if it asks for
authentication.

## What to expect

- **Skills, slash commands, hooks, and subagents** run in Claude Code CLI and
  send their model requests through FreeLLMAPI. Route them to a tool-capable
  model for reliable tool calls.
- **Remote MCP plugins** connect from Claude Code to the vendor's server
  directly. Vendor OAuth or API keys belong to that plugin, separate from your
  FreeLLMAPI unified key.
- **LSP and local CLI plugins** require the language server or CLI binary to
  be installed on your `PATH`.
- **Claude Desktop-only plugins** (such as animated backdrops) are not
  rendered by Claude Code CLI. Claude Desktop uses a third-party gateway
  rather than Claude Code plugins.

FreeLLMAPI is not a Claude plugin or skill: nothing is uploaded to claude.ai
or Claude Desktop. Claude Code only needs the FreeLLMAPI base URL and your
unified key.
