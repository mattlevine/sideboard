# Agents

Sideboard shells out to each agent’s own CLI. Install the ones you want on your PATH and authenticate. Cursor uses a user-installed `@cursor/sdk` plus a `CURSOR_API_KEY` (Settings → Agents → Cursor → Install). Sideboard does not pack the Cursor SDK — so agents can update it without a new Sideboard build.

```bash
curl -fsSL https://claude.ai/install.sh | bash
npm i -g @openai/codex
curl -fsSL https://opencode.ai/install | bash
npm i -g @cursor/sdk
export CURSOR_API_KEY="cursor_..."
npm i -g @github/copilot
```

Then `sideboard detect` (or Settings → Agents) shows which harnesses are installed and signed in.

| Agent | How it runs |
|-------|-------------|
| Claude Code | Official CLI on PATH |
| Codex | Official CLI on PATH |
| OpenCode | Official CLI on PATH |
| Cursor | User-installed `@cursor/sdk` + API key |
| Copilot CLI | `@github/copilot` over ACP (`copilot --acp`). No attach |
| Brightsy | Optional. Edits files, runs commands, and uses your MCP servers in the workspace |

Mechanical control (list, send, diff, land) stays on the Sideboard CLI — zero tokens. Use MCP when an agent needs judgment across threads or needs to open a pane in the desktop.

Connect the Sideboard MCP from each harness so an agent can drive the board. Stdio command: `npx -y -p @sideboard-ai/core sideboard-mcp`. Packaged Sideboard.app writes the absolute Node + bundled MCP path on launch. [Connect any MCP client](/docs/mcp/) has config for each app and troubleshooting.

A Claude worktree turn also loads MCP servers from plugins enabled for that checkout (`enabledPlugins` in `~/.claude/settings.json`, then the project’s `.claude/settings.json`, then `.claude/settings.local.json`). A server already in `~/.claude.json` wins on the same name. Orchestration turns stay on the injected Sideboard server. Plugin UIs render in the MCP App frame on the desktop and the phone.

When another app starts the Sideboard MCP server (Claude desktop’s Code tab or chat, Codex desktop), four tools show cards in that app’s chat: `present_artifact` shows the document inline, `list_board` shows your workspaces by stage with what needs you first, `list_org` shows each orchestrator and the workspaces it owns with what needs you first, and `ask_user` shows the question with a Send answer button. A card only reads and links; Send answer, and a fleet row’s Ask, post a chat message only after you click them. Board and fleet rows also have Open, which opens that chat in Sideboard. Claude opens only web links from a card, so there it goes through a page on sideboard.build that opens Sideboard; the chat’s id is not sent to the site. Any app on your Mac can do the same with a `sideboard://chat/<id>` link. Claude Code and Codex in a terminal get plain text instead.

That chat can also run a goal as a Sideboard orchestrator when you ask it to. It shows in the org chart as run from Claude or Codex and owns the workspaces it opens. Sideboard never runs its turns: wakes from its workspaces wait until that chat next uses a Sideboard tool. If the chat goes away, hand its workspaces to one of your Sideboard orchestrators.

## Connectors: MCP servers for every agent

Register an MCP server once in **Settings → Connectors → MCP servers**, and every agent Sideboard starts in a workspace gets it: Claude Code, Codex, Cursor and OpenCode. Copilot CLI gets local servers only. You don't have to repeat it in each harness's own config, and Sideboard never edits `~/.claude.json`, `~/.codex` or `~/.cursor`.

- **Local (stdio):** a command, arguments and environment variables. Example: `npx` with `-y @modelcontextprotocol/server-everything`.
- **Remote (Streamable HTTP):** a URL, then **Connect** to sign in in your browser when the server uses OAuth, or optional headers such as `Authorization: Bearer …`.
- **Scope:** **All projects**, or **This project only** for one registered project. A project's server never reaches another project's agents. If you remove that project, the server reaches nobody.
- **Enabled:** turn a server off without deleting it.
- **Test:** starts the server (or connects to it), lists its tools, and shows **Connected · N tools**, **Needs sign-in**, or **Failed** with the error.
- **Connect:** signs Sideboard in to a remote server in your browser (OAuth, with PKCE). Sideboard keeps the token and refreshes it before it expires. If a refresh fails or you revoke access, the server shows **Needs sign-in** and **Needs you** offers **Reconnect**. **Disconnect** signs out.

Environment and header values, and sign-in tokens, are encrypted on your Mac. They are never written to settings, never shown again, and never put on a command line. Local servers get their environment when a turn starts. Remote servers never reach an agent directly: the agent talks to Sideboard on your Mac, with a key that works only for that turn and that chat's project, and Sideboard adds the token or header and forwards the call. Turning a server off, removing it, or moving it to another project takes effect on the next call. Your servers run alongside Sideboard's own MCP and never replace it, and the names `sideboard` and `brightsy` are reserved. Orchestrator chats don't load these servers. They can see the list, but never a value, with `list_mcp_servers`.

Your orchestrator lists the registered servers with `list_mcp_servers`.

**PostHog and Sentry** are registered MCP servers now (they used to be built-in connectors):

- **PostHog:** Remote (HTTP), URL `https://mcp.posthog.com/mcp` (EU: `https://mcp-eu.posthog.com/mcp`), no headers, then **Connect**. A header `Authorization: Bearer phx_…` (a personal API key with the MCP Server preset) also works.
- **Sentry:** Remote (HTTP), URL `https://mcp.sentry.dev/mcp`, then **Connect**. For self-hosted Sentry: Local (stdio), command `npx`, arguments `-y @sentry/mcp-server`, env `SENTRY_ACCESS_TOKEN` and `SENTRY_HOST`.

## Automations

An automation runs on a schedule while Sideboard is running. Turning one on also turns on **Settings → Advanced → Caffeinate while automations are enabled**, so the Mac can stay awake until it is due. A sleeping Mac waits until it wakes, so a quiet stretch is not a failed run.

- **Prompt:** sends a prompt to a chat, or starts a new Global chat.
- **Command:** runs a command with no model. One line that is `OK` or starts with `OK ` is quiet; anything else goes to the chat you pick. Agents can only propose these.
- **Assigned ticket:** opens a workspace for a ticket newly assigned to you.

Each automation lists its last 10 runs. History keeps the last 5 archived chats it started.

## Continue in cloud

If your [cloud](/docs/remote/) can run prompt automations, a saved prompt automation has **Continue in cloud when the Mac is closed**. It is off until you turn it on.

Turning it on first tells you that preparing the list of what a run uses sends the job’s prompt and files to Claude, as running a Claude job does, and waits for you to continue. The list shows the prompt, the files and why each one, every database query in full, the sites it may reach, and what cannot follow. Nothing is copied to your cloud until you approve it, in the app. An agent or the command line cannot.

- **What is copied:** the prompt, those files, and your Vercel or Supabase token when the job reads them. A connection set to **This Mac only** is never copied.
- **Reach:** with a token or a project key it reaches only the sites you approved, plus GitHub and its AI model. Without one it can browse the web.
- **The main risk:** text someone plants in what it reads, such as a log line, can still mislead it, and copy some of what it reads into the chat or state that comes back.
- **Trial run:** your cloud makes one before it runs on its own, and says whether it could try what happens when the job finds something.
- **Keeping current:** edits to the approved files go up on their own. A new query, site, file or setting waits for your approval; your cloud keeps running what you approved until then.
- **Results:** state files and chats come home when the Mac is back. A run with something to say, and the last 5 runs, keep their chat. A question it asked is answered on your phone.

Turn the switch off to delete your cloud's copy.

## Assigned tickets

Turn this on under **Settings → Advanced → When a ticket is assigned to me**, or add it under **Automations**. Sideboard polls Linear and GitHub for issues newly assigned to you, and opens a workspace the same way as choosing that issue with an empty prompt. The first turn is “Resolve this issue.”, or the prompt you wrote under Automations. It does not merge.

The first check after you turn it on, and the first after Sideboard launches, only records what is already assigned. Turning it off and on records again, including tickets assigned while it was off.

## Repo listeners

A listener is a script at `.sideboard/listeners/<id>/run` in a registered project. It runs on your Mac while Sideboard is running, and each line it prints to stdout queues an information-only wake on your orchestrator. Agents can write the script; only you can turn it on, under **Settings → Advanced → Repo listeners**.

Optional files beside `run`:

- `expire`: an ISO date and time. The script is stopped after it.
- `filter`: a script that gets each line on stdin. Exit 0 keeps the line.
- `spend`: a USD cap on the wakes the listener starts. No file means no limit.
- `batch`: `15m` or `1h`, to gather kept lines into one wake per window.

See [Remote integrations](/docs/remote/) for Settings → Agents vs Git / Issues / Remote / Connectors.
