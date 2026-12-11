# Agent workbench: running it on your own computer

The agent workbench is a coding agent built into FreeLLMAPI. It reads and edits
your code, runs commands when you approve them, and routes every model call
through your own FreeLLMAPI keys. Nothing else needs to be installed or running.

## Start it

Double-click `scripts\start-local.cmd` (Windows), or run:

```
npm run start:local
```

The launcher:

- installs dependencies the first time, and repairs the workspace links if
  you have moved the checkout to another folder;
- builds the server and dashboard when the sources changed since the last build
  (`--build` forces it);
- starts one server on port 3001 (`PORT` changes it) and opens
  http://localhost:3001/agents/workbench (`--no-open` skips that).

A browser on this computer is signed in without a password, but other
devices still get the sign-in form. Your keys, sessions and settings live in
`server/data`, the same place `npm run dev` uses. Close the window, or press
Ctrl+C, to stop it.

To start it with Windows, put a shortcut to `scripts\start-local.cmd` in the
Startup folder (Win+R, `shell:startup`).

## Work in a project

1. **New project** → choose a git repository or any plain folder.
2. **New session**. In a git repository each session gets its own branch and
   worktree, so your checkout is untouched until you keep or commit the changes.
   In a plain folder the agent edits the files in place, and every change can be
   undone from the **Changes** panel.
3. Ask for what you want. Useful habits with free models:
   - Turn on **plan mode** (Shift+Tab) for anything bigger than one or two files,
     read the plan, then click **Approve and run**.
   - Keep tasks small and concrete. Queue the next step while the agent works.
   - If a turn goes wrong, use the pencil on your message: **Edit and restore
     files** puts the files back as they were before that message.

## What carries over from Claude Code and Antigravity

- `CLAUDE.md`, `GEMINI.md` and `AGENTS.md` are read as project instructions.
- Markdown files in `.claude/commands/`, `.agent/workflows/` or
  `.freellmapi/commands/` become slash commands (`$ARGUMENTS` is filled in).
- Plan mode, Esc to stop, ↑ for earlier prompts, `/compact`, `/clear`, `/init`,
  `/review`, `/model`, `/export`, `@` to attach files, and pasted images.

## Speed and quality

The agent is only as good as the models your keys reach. Add more provider keys
on the **Keys** page so the router has fallbacks when one provider is
rate-limited, and pick a stronger model in the session's model menu for hard
tasks.
