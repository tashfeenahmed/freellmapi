**English**

# Setup MCP server

[← Back to README](../../../README.md) · [Clients & coding agents](01-agent-clients.md)

Add this MCP server to your agent, and the agent installs FreeLLMAPI, helps you add free
provider keys, tests them, and then sends work to free models. It works before the router is
installed.

```bash
npx -y freellmapi mcp
```

The server is part of the `freellmapi` npm package and runs on your computer. Its source is in
[`cli/src/mcp/`](../../../cli/src/mcp).

## Add it to your agent

You need Node.js 20.18 or newer.

**Claude Code**

```bash
claude mcp add --scope user freellmapi -- npx -y freellmapi mcp
```

**Codex CLI**

```bash
codex mcp add freellmapi -- npx -y freellmapi mcp
```

**VS Code**

```bash
code --add-mcp '{"name":"freellmapi","command":"npx","args":["-y","freellmapi","mcp"]}'
```

**Cursor** (`~/.cursor/mcp.json`), **Claude Desktop, Cline, Gemini CLI** and other clients that
use the `mcpServers` format:

```json
{
  "mcpServers": {
    "freellmapi": {
      "command": "npx",
      "args": ["-y", "freellmapi", "mcp"]
    }
  }
}
```

### Claude Desktop

Open **Settings → Developer → Edit Config** and merge the `freellmapi` entry above
under the existing `mcpServers` object; keep any other servers already in the file.
Save the file and restart Claude Desktop. This adds FreeLLMAPI setup and inference
tools to Claude; it does **not** replace Claude Desktop's own model. To route
Claude Desktop's own messages through FreeLLMAPI instead, use the separate
[third-party inference gateway setup](01-agent-clients.md#claude-desktop-third-party-gateway).

For a named model, ask the MCP server to search `list_models` by model name or provider,
then use only an exact ID it returns. The live catalog depends on the router's provider
keys and catalog tier. A ChatGPT subscription does not include free OpenAI API usage.

On Windows, if the client cannot start `npx`, use `"command": "cmd"` and
`"args": ["/c", "npx", "-y", "freellmapi", "mcp"]`.

Then start a new session and say:

> Set up FreeLLMAPI for me.

## What happens

1. **Check.** The agent looks for a router on ports 3001 and 31415.
2. **Install.** If there is none, it offers the desktop app or Docker. For Docker it can run the
   [normal installer](../install/01-install.md); it first says what it will do and asks you.
3. **Link.** A dashboard page opens and shows a code. Check that the agent shows the same code,
   then click **Approve**. On a new install you create the dashboard account first.
4. **Add keys.** The agent suggests free providers and opens the Add key form. You sign up with
   the provider and paste the key into the dashboard.
5. **Test.** The agent sends one short request and tells you which provider answered.

After that you can say, for example, "ask a free model to review this function".

## Tools

| Tool | What it does |
| --- | --- |
| `setup_status` | Shows what is done and the next step. |
| `install_router` | Installs with Docker, updates a Docker install, or opens the desktop download. |
| `link_router` | Connects the agent to the router after you approve it in the browser. |
| `suggest_providers` | Lists good free providers and what each sign-up needs. |
| `add_provider_key` | Opens the Add key form for one provider. |
| `test_router` | Sends one short request, for one provider if you name it. |
| `connect_agent` | Makes FreeLLMAPI the main model of a coding agent. Same as [`setup-*`](02-supported-agents.md). |
| `ask_freellmapi` | Sends a task to a free model and returns the answer. |
| `list_models` | Lists the models you can use now. |
| `quota_outlook` | Shows how much of the free limits is left. |
| `usage_summary` | Shows requests, tokens and success rate. |
| `premium_info` | Explains [Premium](https://freellmapi.co/pricing). |

`ask_freellmapi` does not change the model your agent runs on. `connect_agent` does.

## Your keys

- **Provider keys** go into the dashboard only. No tool has a field for them, and the server
  cannot read them.
- **The unified key** goes straight from the router to the MCP server when you approve. It is
  saved in `~/.freellmapi/mcp.json`, which only your user can read, and it is sent only to the
  router it came from. It does not appear in the conversation.
- **Your approval is needed** to link, to install, and to change an agent's settings. Changed
  settings files are backed up.
- To unlink, regenerate the unified API key in the dashboard, or delete `~/.freellmapi/mcp.json`.

What the agent sends with `ask_freellmapi` goes to a free provider. Some free tiers use prompts
to improve their products, so do not send private data to them.

After the first successful test the server gives the agent one short note about Premium. Your agent
decides whether to show it. Routers with Premium do not get the note.

## Router on another computer, or an older router

The browser approval works only on the computer where the router runs. For a remote router, or a
version without it, save the key yourself. The command asks for the unified API key and does not
show it:

```bash
npx freellmapi mcp-login --url https://my-router.example
```

For a remote router, also turn on the MCP server in the dashboard (**Keys**, **Agent
compatibility**).

| Setting | Use |
| --- | --- |
| `FREELLMAPI_URL` or `--url` | Use this router instead of looking for one. |
| `FREELLMAPI_API_KEY` | Use this unified key instead of the saved one. |
| `FREELLMAPI_NO_BROWSER=1` | Do not open the browser. The agent shows the address. |

## The router's own MCP server

The router also has an HTTP MCP server at `/mcp`, with more tools for routing, cache and web
search. It needs a running router and the unified key. See
[MCP server](01-agent-clients.md#mcp-server). Most people need only the setup server.

## Troubleshooting

| Problem | Do this |
| --- | --- |
| The agent does not show the tools | Start a new session. Check that `npx -y freellmapi list` works. |
| "No running FreeLLMAPI router found" | Start the desktop app or the container. If it uses another port, set `FREELLMAPI_URL`. |
| The approval page says the request expired | A request is valid for 10 minutes. Ask the agent to link again. |
| "The router no longer accepts the saved key" | The unified key was regenerated. Ask the agent to link again. |
| A key test fails | Open **Keys** in the dashboard and check that key. |
