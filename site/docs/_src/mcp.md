# Connect any MCP client

Sideboard's MCP server is a local stdio server, and Sideboard.app can also serve it over HTTP (below). Any app that speaks MCP (Claude Desktop, Claude Code, Cursor, Codex, OpenCode, Gemini CLI, VS Code, the MCP Inspector) can start it and drive your Sideboard workspaces from its own chat: see the board, start a workspace, send it a prompt, wait for the turn, and read the diff and checks.

## Before you start

- **Sideboard.app is running** (or `sideboard serve`). Without it, a turn you start runs inside the MCP process and stops when the app closes the server.
- **The agent you delegate to is installed and signed in** (Claude Code by default). Sideboard runs that CLI in the new workspace.
- **Node.js is on PATH**, for the `npx` command below.

## The command

```bash
npx -y -p @sideboard-ai/core sideboard-mcp
```

Or use the copy bundled with Sideboard.app. It starts faster, needs no network, and always matches the app's version:

```bash
/Applications/Sideboard.app/Contents/Resources/node/bin/node \
  /Applications/Sideboard.app/Contents/Resources/sideboard-mcp/core-dist/mcp/run-stdio.js
```

Sideboard.app already writes the bundled command into `~/.cursor/mcp.json`, and into `~/.claude.json` when that file exists.

**There is no `sideboard-mcp` package on npm.** `npx sideboard-mcp` without `-p @sideboard-ai/core` fails, and it would run someone else's code if anyone published that name. `npm i -g @sideboard-ai/cli` does not install in current releases (a `workspace:*` dependency); use the command above until a fixed release ships.

## Claude Desktop

`~/Library/Application Support/Claude/claude_desktop_config.json`, then restart Claude Desktop:

```json
{
  "mcpServers": {
    "sideboard": {
      "command": "npx",
      "args": ["-y", "-p", "@sideboard-ai/core", "sideboard-mcp"]
    }
  }
}
```

## Claude Code

```bash
claude mcp add --scope user sideboard -- npx -y -p @sideboard-ai/core sideboard-mcp
claude mcp list
```

Drop `--scope user` to add it to one project only.

## Cursor

`~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project):

```json
{
  "mcpServers": {
    "sideboard": {
      "command": "npx",
      "args": ["-y", "-p", "@sideboard-ai/core", "sideboard-mcp"]
    }
  }
}
```

## Codex

`~/.codex/config.toml`. The first `npx` run downloads the package, so give it more than Codex's default 10-second start:

```toml
[mcp_servers.sideboard]
command = "npx"
args = ["-y", "-p", "@sideboard-ai/core", "sideboard-mcp"]
startup_timeout_sec = 30
```

## OpenCode

`~/.config/opencode/opencode.json` (or a project `opencode.json`):

```json
{
  "mcp": {
    "sideboard": {
      "type": "local",
      "command": ["npx", "-y", "-p", "@sideboard-ai/core", "sideboard-mcp"],
      "enabled": true
    }
  }
}
```

## Gemini CLI

`~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "sideboard": {
      "command": "npx",
      "args": ["-y", "-p", "@sideboard-ai/core", "sideboard-mcp"]
    }
  }
}
```

## VS Code

`.vscode/mcp.json` in a workspace (or **MCP: Open User Configuration**):

```json
{
  "servers": {
    "sideboard": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "-p", "@sideboard-ai/core", "sideboard-mcp"]
    }
  }
}
```

## MCP Inspector

```bash
# Browser UI
npx @modelcontextprotocol/inspector npx -y -p @sideboard-ai/core sideboard-mcp

# One call from the terminal
npx @modelcontextprotocol/inspector --cli npx -y -p @sideboard-ai/core sideboard-mcp --method tools/list
```

## Over HTTP

From 0.1.389, Sideboard.app can also serve the same tools over Streamable HTTP, for apps that connect to MCP by URL. Turn it on in **Settings → Remote → Assistants**, then copy the address (default `http://127.0.0.1:8790/mcp`):

```bash
claude mcp add --transport http sideboard http://127.0.0.1:8790/mcp
```

The first time an app connects, it opens a Sideboard sign-in page in your browser with a short code. The same code shows under **Needs you** (and as a notification). Approve it there if the codes match. The app gets a token for this Mac only, and Settings → Remote → Assistants lists every app you approved, with **Revoke**. Revoking ends its open sessions at once.

The address answers only on this Mac (`127.0.0.1`). For claude.ai, Claude Duet, ChatGPT, and other cloud assistants, turn on **Public address** under it. It needs the account under Phone sign-in and a relay that offers public addresses. If the relay does not, Settings says "This relay does not offer public addresses for assistants."

With it on, this Mac gets its own address, like `https://m-<12 letters and digits>.mac.sideboard.build/mcp`, and a certificate whose key never leaves the Mac. TLS ends on this Mac. Sideboard's edge reads only the name each connection asks for and passes the encrypted bytes through, so it cannot read tokens, tool calls, or prompts. The address works while the Mac is awake. A sleeping Mac gives the assistant a fast "can't connect".

- An app sees the same tools as above. One app can create as many workspaces a day as **Settings → Advanced → Max orchestration threads**.
- Grants and token hashes are stored in `remote-connectors.json` in the app's data folder. Raw tokens are never written down.

## What the app gets

**From 0.1.388** (Sideboard.app 0.1.388 or later, using the path it writes), an app that starts the server itself gets about 26 tools and a short `instructions` note, and every tool has a title and read-only / destructive hints so the app can auto-approve reads. **0.1.387 and earlier**, including the `@sideboard-ai/core` that `npx` installs today (0.1.386), give every app the full set of about 80 tools, with no titles, hints, or `instructions`. The loop below works the same in both.

- **See the work:** `list_projects`, `list_board`, `list_chats`, `get_chat`, `search_chats`, `list_archive`, `list_org`, `list_branches`, `list_prs`, `list_issues`, `list_models`
- **Delegate:** `add_project`, `create_workspace`, `send_to_chat`, `wait_for_turn`, `get_turn_result`, `fork_chat`, `stop_chat`, `archive_chat`, `restore_chat`
- **Review and ship:** `get_diff`, `get_pr_checks`, `request_review`, `ask_git` (the worktree agent commits, pushes, or opens a PR; merging stays with you in Sideboard)
- **Run a goal across workspaces:** `run_as_orchestrator` and `hand_off_orchestrator`. Once the chat runs an orchestrator, its plan tools appear (`set_plan`, `set_dependency`, `execute_plan`, …).
- **Cards:** in apps that render MCP Apps (Claude Desktop, Codex desktop), `present_artifact` and `ask_user` also appear and show inline.

The loop is `list_projects` → `create_workspace` → `send_to_chat` → `wait_for_turn`. `wait_for_turn` returns within 45 seconds; while `stillRunning` is true, call it again.

On 0.1.388 or later, set `SIDEBOARD_MCP_PROFILE=full` in the server's `env` to get every tool Sideboard's own agents have (schedules, env, run scripts, GitHub / Linear / AbleTime issue tools, computer use). On 0.1.387 and earlier that variable does nothing, because every app already gets the full set. Landing and purging a workspace are never available over MCP.

The server uses the same store as Sideboard.app (`~/Library/Application Support/sideboard`). Set `SIDEBOARD_APP_DATA` in `env` only to point it at another store.

## Troubleshooting

| What you see | Fix |
|---|---|
| `Failed to connect` or `CONNECTION_CLOSED` with `npx sideboard-mcp` | Add `-p @sideboard-ai/core`: `npx -y -p @sideboard-ai/core sideboard-mcp`. |
| The server times out on first start (Codex: `startup_timeout_sec`) | The first `npx` run downloads the package. Raise the start timeout to 30 seconds, or use the bundled command. |
| `create_workspace failed: claude CLI not found on PATH` | Apps start MCP servers with a short PATH. Add `"env": { "PATH": "<the folder from which claude>:/usr/bin:/bin" }` to the server entry. |
| `claude auth status failed — run claude auth login` | Sign in to that agent's CLI in a terminal. |
| `No folder at …`, `… is not a git repo`, or `… is not a Sideboard project` (0.1.388 and later) | Call `list_projects` and pass one of its paths as `repoPath`, or `add_project` a git repo first. On 0.1.387 and earlier a wrong `repoPath` is not reported: the tool uses the folder the server started in, so copy paths from `list_projects` exactly. |
| `list_projects` says `(no projects)` | Add a project in Sideboard.app, or call `add_project` with a repo path. |
| Over HTTP: `Port 8790 is in use` in Settings → Remote → Assistants | Another program holds that port. Enter another port there and save, then use the new address. |
| Over HTTP: the sign-in page keeps waiting | Open Sideboard.app and approve the code under Needs you. A request expires after 10 minutes. |
| `wait_for_turn` comes back with `stillRunning: true` | Expected. It returns within 45 seconds so the app's tool timeout never hits; call it again. |
| A turn stopped when the app closed | Sideboard.app was not running, so the turn ran inside the MCP process. Open Sideboard.app (or `sideboard serve`) first. |
| A tool you expected is missing (0.1.388 and later) | It is on the full profile: set `SIDEBOARD_MCP_PROFILE=full`. |
