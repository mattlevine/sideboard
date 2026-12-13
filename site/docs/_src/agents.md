# Agents

Sideboard shells out to each agent’s own CLI. Install the ones you want on your PATH and authenticate. Cursor uses a user-installed `@cursor/sdk` plus a `CURSOR_API_KEY` (Settings → Agents → Cursor → Install). Sideboard does not pack the Cursor SDK — so agents can update it without a new Sideboard build.

```bash
curl -fsSL https://claude.ai/install.sh | bash
npm i -g @openai/codex
curl -fsSL https://opencode.ai/install | bash
npm i -g @cursor/sdk
export CURSOR_API_KEY="cursor_..."
npm i -g @google/gemini-cli @github/copilot
```

Then `sideboard detect` (or Settings → Agents) shows which harnesses are installed and signed in.

| Agent | How it runs |
|-------|-------------|
| Claude Code | Official CLI on PATH |
| Codex | Official CLI on PATH |
| OpenCode | Official CLI on PATH |
| Cursor | User-installed `@cursor/sdk` + API key |
| Gemini CLI | `@google/gemini-cli` over ACP (`gemini --acp`). No attach |
| Copilot CLI | `@github/copilot` over ACP (`copilot --acp`). No attach |
| Brightsy | Optional chat-only adapter |

Mechanical control (list, send, diff, land) stays on the Sideboard CLI — zero tokens. Use MCP when an agent needs judgment across threads or needs to open a pane in the desktop.

Connect the Sideboard MCP from each harness so an agent can drive the board. Stdio command: `npx -y -p @sideboard-ai/core sideboard-mcp`. Packaged Sideboard.app writes the absolute Node + bundled MCP path on launch. [Connect any MCP client](/docs/mcp/) has config for each app and troubleshooting.

A Claude worktree turn also loads MCP servers from plugins enabled for that checkout (`enabledPlugins` in `~/.claude/settings.json`, then the project’s `.claude/settings.json`, then `.claude/settings.local.json`). A server already in `~/.claude.json` wins on the same name. Orchestration turns stay on the injected Sideboard server. Plugin UIs render in the MCP App frame on the desktop and the phone.

When another app starts the Sideboard MCP server (Claude desktop’s Code tab or chat, Codex desktop), four tools show cards in that app’s chat: `present_artifact` shows the document inline, `list_board` shows your workspaces by stage with what needs you first, `list_org` shows each orchestrator and the workspaces it owns with what needs you first, and `ask_user` shows the question with a Send answer button. A card only reads and links; Send answer, and a fleet row’s Ask, post a chat message only after you click them. Board and fleet rows also have Open, which opens that chat in Sideboard. Claude opens only web links from a card, so there it goes through a page on sideboard.build that opens Sideboard; the chat’s id is not sent to the site. Any app on your Mac can do the same with a `sideboard://chat/<id>` link. Claude Code and Codex in a terminal get plain text instead.

That chat can also run a goal as a Sideboard orchestrator when you ask it to. It shows in the org chart as run from Claude or Codex and owns the workspaces it opens. Sideboard never runs its turns: wakes from its workspaces wait until that chat next uses a Sideboard tool. If the chat goes away, hand its workspaces to one of your Sideboard orchestrators.

See [Remote integrations](/docs/remote/) for Settings → Agents vs Git / Issues / Remote / Connectors.
