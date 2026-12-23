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

## 2. Install a plugin

Choose a plugin in the marketplace and install it in Claude Code:

```text
/plugin install <plugin-name>@claude-plugins-official
```

You can also run `claude plugin install <plugin-name>@claude-plugins-official`
in a separate terminal. Follow the plugin's own setup instructions if it asks
for authentication.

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
