# Sideboard

**Oversee more coding agents with less of your attention.**

A lead agent orchestrates the coding agents on your Mac (Claude Code, Codex, OpenCode, Grok Build, and the Copilot and Antigravity CLIs) and checks every result, so you see only the decisions, with proof attached.

An agent development environment designed for cognitive ergonomics.

Orchestration multiplies what there is to follow: plans, sub-orchestrators, workspaces, diffs, CI runs, review comments, and workers saying they are done. Sideboard pairs each piece of it with a way to keep the whole effort in view, so only the decisions reach you.

`TODO(person): number from real use` — how many agents one person oversees this way before it stops being calm.

It is open source (Apache-2.0), runs on Apple Silicon, and uses the agent subscriptions you already pay for.

## What you get

Each part of the orchestration comes with the way you keep oversight of it.

| Your agents orchestrate | You keep the picture |
|-|-|
| **A lead agent** plans the work, assigns it across Claude Code, Codex, OpenCode, Grok Build, and the Copilot and Antigravity CLIs, follows up, and checks every result: the diff, and a worker's "done" against CI and the code | **Needs you**: one list of the decisions waiting on you, across the whole fleet, each with its reason |
| **Sub-orchestrators** split a large goal, each with its own workspaces, reporting to the one that started it | **The board and the org chart** are the map of the orchestration: every orchestrator, its workspaces and agents, and where each one stands |
| **Workspaces**, one per task in its own git worktree, with several agents on one checkout when that helps | **The board** runs New, Draft, Review, Approved, Merged, so the state of the whole effort is one glance |
| **Plans** set the steps, the order, and the gates (a check command, CI green, an approving review), and run only after you agree | **The plan diagram** stays current as gates clear and steps start, so you approve the plan, not every step |
| **Reviews** by a different agent than the one that wrote the change | **Verified review findings**: the lead checks each blocking finding against the code, and only the ones that hold up go back to the worker |
| **Changes** to a UI, built and run by the worker | **Proof**: before and after captures of the window under test. Approve or Send back without running it |
| **Schedules and triggers** (automations, follow-ups, GitHub, Slack, repo listeners) start work while you are away | **The phone**: Needs you, Proof, and the diff, so you follow the orchestration and answer from anywhere |

You can also script it from the `sideboard` CLI, or connect any agent over MCP.

`attach` drops you back into the same Claude Code (or Codex, OpenCode, Grok Build) session in your terminal, and `adopt` brings an existing worktree in — move in and out of Sideboard as you choose.

The desktop also has a file editor, a terminal, and a URL preview for when you want to dive in yourself.

Run agents in isolated `thread/*` worktrees from the CLI, desktop, or MCP. A connected phone keeps the Mac awake so the lid can close on power (battery may still sleep). Automations opt in from Settings → Advanced.

![Sideboard desktop — an agent chat with the HTML timeline it opened beside it, and the pull request and its checks in the header](site/desktop.png)

**Agents and backends are plugs, not the product.** CLI, MCP, and the desktop board work with Claude Code, Codex, OpenCode, and Grok Build alone. Schema UI is **JSON Schema → table/form**, not a CMS shell. The agent can invent a schema for whatever data it needs; wire inline JSON or another datasource later. CLI and MCP also run without the desktop app. The phone app is the remote ([pair it](#phone)).

## Who it's for

Fits if you want your agents to orchestrate more of the work and the bottleneck is you: keeping track of the whole effort, checking their claims, and deciding what ships. Sideboard's agents plan, assign, and check across whichever harnesses you use, and you keep a clear picture of it and make the decisions. Extra fit when the agent produces structured content or HTML that should sit next to the diff.

Use something else if you run one agent at a time and read every diff yourself (the harness on its own is simpler), or if you are not on an Apple Silicon Mac.

Peer-by-peer notes: [Compare](docs/COMPARE.md).

## Why it exists

When Conductor started moving agent orchestration into a paid cloud, I built a local one. That was the start. Running more agents at once showed the real limit: not where they run, but how much of their work one person can follow before it stops being oversight. So Sideboard lets the agents orchestrate the work, a lead agent above them, and builds the rest around keeping your picture of that orchestration clear: what should reach you, and what should not.

| Job | Typical tools | Sideboard |
|-----|---------------|-----------|
| Following an orchestrated effort | Open each agent's chat and piece it together | The board and the org chart: every orchestrator, workspace, and agent, and where each stands |
| What reaches you | Every agent's chat, terminal, and notification | Needs you: the decisions waiting on you, each with its reason |
| Who checks a worker's "done" | You, by reading the diff and the CI run | The lead reads the diff and checks the claim against CI and the code before it reaches you |
| Review findings | Paste a bot's comments back to the agent | A different agent reviews. The lead checks each blocking finding against the code, and only the ones that hold go back |
| Evidence for a UI change | Check out the branch and run it | Before and after captures in Proof, on the desktop and the phone. Approve or Send back |
| Oversight across harnesses | One vendor's agents per app | One lead and one board across Claude Code, Codex, and five more |
| Away from the desk | Check back at the laptop | The phone shows Needs you, Proof, and the diff, and you answer there |
| Run work on a schedule | Cloud cron / always-on sandbox | Automations, opt in from Settings → Advanced |
| Drop into the native CLI mid-session | Weak or one-way | `attach` keeps the same session |
| Recurring process guides | Locked in the product, or chat memory | Committed `.claude/skills` — Claude Code and `attach` load them |
| Bring existing worktrees / Conductor workspaces in | Stuck or start over | `adopt` + Conductor import |
| Review HTML / docs the agent built | Copy out, or locked chat UI | `present_artifact` → side column |
| Collect / edit structured data the agent needs | Spreadsheet, separate CMS, or markdown forever | `present_schema` → form/table from a schema the agent can create |
| Files for that data + the git worktree | Two other windows | File manager tabs + far-right repo Files / Changes / CI |

Where it runs: Sideboard runs on your Mac. An optional cloud preview in your own Fly account can run Claude and Codex chats while the Mac is offline. On the Mac, Sideboard.app or `sideboard serve` is the host, automations run there, and a connected phone keeps it awake (the lid can close on power; battery may still sleep). The phone reaches it through a relay that carries a routing token and ciphertext. What the cloud preview copies is under [Phone](#phone).

Agents write code **and** invent data shapes (content, configs, feedback, ops rows). Sideboard is where those meet — **code in the worktree, data in schema UI** — without a CMS product.

A concrete loop: pull or edit page content and media in schema + files tabs, then have the agent write it into a **static site** in the same worktree (Astro, Next export, Eleventy, plain HTML) — review the data and the generated pages before you land.

Mechanical control (list, send, diff, land) stays on the CLI — zero tokens. Use MCP when an agent needs *judgment* across threads or needs to open a pane. CLI `land` and `purge` stay human-only. Orchestrators may tell a worktree agent to merge (`ask_git`) only when the user explicitly asked.

Also true, and useful on the way:

- **Agent-agnostic** — Claude Code, Codex, OpenCode, Grok Build (formerly Cursor; user-installed `@cursor/sdk`)
- **Schema-agnostic / CMS-optional** — render any JSON Schema + `schemaUi`. CMS is a use case, not the category
- **Surface-agnostic** — CLI (`sideboard` / `side`), Electron desktop, MCP, or native interactive via `attach`
- **Origin-agnostic** — create from branch/PR/ticket, adopt any worktree, import Conductor workspaces with chat history
- **Phone remote** — the phone app reaches the Mac where the agents run ([pair it](#phone))
- **Portable process skills** — recurring guides are Claude Code project skills (`.claude/skills/<name>/SKILL.md`). Sideboard `/name`, Claude Code, and `attach` all load that path ([Process skills](#process-skills))

Docs: [www.sideboard.build/docs](https://www.sideboard.build/docs/) · [Settings](#settings) · [Phone](#phone) · [Automations](#automations)

Marketing site: [www.sideboard.build](https://www.sideboard.build) · [docs](https://www.sideboard.build/docs/) (same Fly app as the relay; `relay.sideboard.build` is the phone remote). Desktop downloads: [latest Mac build](https://sideboard-downloads.t3.tigrisfiles.io/Sideboard-latest-arm64.dmg). CLI stays on npm (`@sideboard-ai/cli`).

## Install

### CLI (npm)

```bash
npm i -g @sideboard-ai/cli
sideboard detect
```

Known issue: current `@sideboard-ai/cli` releases do not install from npm (`Unsupported URL Type "workspace:"`). A fix is pending. For the MCP server, use `npx -y -p @sideboard-ai/core sideboard-mcp`.

### Desktop

Download the latest **Apple Silicon** Mac build (macOS 13 or later):

https://sideboard-downloads.t3.tigrisfiles.io/Sideboard-latest-arm64.dmg

The app auto-updates via `electron-updater` (checks on launch and every 4 hours; shows an in-app + OS notification when a new version is available, then **Restart to update** when the download finishes — never restarts mid-session silently). New builds also land on that host as `latest-mac.yml` (existing installs still check GitHub until a later updater cutover).

#### Releasing

```bash
# One-time: copy Brightsy (or your) Developer ID + npm token into apps/desktop/.env
cp apps/desktop/.env.example apps/desktop/.env

# From repo root — bump versions, publish npm + Mac desktop, tag
pnpm release                 # patch → @sideboard-ai/cli + @sideboard-ai/core + desktop
pnpm release minor
pnpm release patch npm       # CLI + MCP only (core ships `sideboard-mcp`)
pnpm release patch mac       # desktop GitHub Release only
pnpm release patch all never # dry-run / local artifacts
```

Pushing a `v*` tag to origin runs the Mac Electron release and CLI checks in [`.github/workflows/release.yml`](.github/workflows/release.yml). For a full release including npm, annotate the tag with `Sideboard vX.Y.Z [publish npm]` to enable trusted publishing. Worktree agents bump, commit, and merge the release, then push the tag for the landed commit. Watch **Actions → Release** with `/long-running` and `scripts/watch-gha-run.cjs`. A person at a terminal can also run `pnpm release patch mac`.

The MCP stdio server is `npx -y -p @sideboard-ai/core sideboard-mcp` (see [MCP](#mcp--agents-that-can-see-the-fleet)); there is no separate `sideboard-mcp` package on npm.

### Agent CLIs

Sideboard shells out to each agent’s CLI. Install the ones you want on your `PATH`, then authenticate. `sideboard detect` reports what’s available.

#### Claude Code

```bash
curl -fsSL https://claude.ai/install.sh | bash
claude          # complete login on first run
```

Docs: [code.claude.com/docs/en/install](https://code.claude.com/docs/en/install)

#### Codex

```bash
npm install -g @openai/codex
codex           # complete login / auth on first run
```

Docs: [github.com/openai/codex](https://github.com/openai/codex)

#### OpenCode

```bash
curl -fsSL https://opencode.ai/install | bash
opencode auth login
```

Docs: [opencode.ai/docs](https://opencode.ai/docs)

#### Cursor (Grok Build)

Cursor is now **Grok Build** (renamed 2026-11-30). The SDK is still `@cursor/sdk` and the key is still `CURSOR_API_KEY`, so nothing below changes. Sideboard shows the agent as Grok Build. Each turn runs a model the key's plan includes. If a chat is pinned to a model, Auto, or an effort / Fast setting that the plan does not offer, the turn uses one it does (Auto, else Grok / Composer) and says so in the chat. This is what happens after a move to The X Subscription Free or Plus, which have no Auto and no third-party models.

Local Cursor agents via the official SDK (same approach Conductor uses — not a CLI spawn). Sideboard does **not** ship `@cursor/sdk`; install or update it from **Settings → Agents → Cursor → Install** (or `npm i -g @cursor/sdk`).

Then set the key in the desktop app under **Settings → Agents → Cursor** (also appears under **Settings → Environment** as `CURSOR_API_KEY`), or in your shell:

```bash
export CURSOR_API_KEY="cursor_..."   # https://cursor.com/dashboard/integrations
sideboard detect                     # cursor should show authenticated
```

Shell env wins if both are set. Docs: [cursor.com/docs/sdk/typescript](https://cursor.com/docs/sdk/typescript)

#### Copilot CLI and Antigravity CLI

Both speak the Agent Client Protocol. Sideboard uses one adapter (`agent: acp`) and a harness setting (`copilot` or `antigravity`). Install from **Settings → Agents**, or:

```bash
npm i -g @github/copilot
copilot         # sign in, or use gh auth
curl -fsSL https://antigravity.google/cli/install.sh | bash   # installs ~/.local/bin/agy
agy acp --login # sign in with Google (or run `agy` once)
sideboard detect
```

Antigravity CLI runs as `agy acp`. It keeps its Google sign-in in the macOS Keychain, so `sideboard detect` counts it as signed in once `~/.gemini/antigravity-cli/` exists. If that guess is wrong, the turn fails with the ACP `Authentication required` error. `GEMINI_API_KEY` works only with `"modelProvider": "gemini"` in `~/.gemini/antigravity-cli/settings.json`. [Docs](https://antigravity.google/docs/cli/acp/)

There is no interactive `sideboard attach` for these harnesses. Continue the chat in Sideboard. A harness that can load a session does; otherwise Sideboard replays the transcript into a new session.

Verify everything Sideboard can see:

```bash
sideboard detect
```

## Quick start

The loop that matches why Sideboard exists: board → send → inspect → attach when you want the native CLI → land when ready.

```bash
sideboard detect
sideboard new --from branch:main --agent claude
sideboard ls
sideboard send <thread> "add a README note"
sideboard diff <thread>
sideboard attach <thread>        # drop into the native CLI, same session
sideboard land <thread>          # interactive y/N; no --yes in v1
sideboard adopt --from-conductor # import Conductor workspaces + history
```

Aliases: `side` → `sideboard`.

For the global board, live orchestration, and the code + data desktop layout, run the app.

## Desktop — union of agent code and data

A worktree chat is **repo + worktree + CMS** in one view:

| Zone | Layer | What it is |
|------|-------|------------|
| **Far right** | Repo | Connected git worktree — Files / Changes / CI / Review, Setup / Run / Terminal |
| **Chat** | Worktree agent | The thread driving that worktree. Nested Task / Agent / `spawn_agent` work shows as a card under the parent tool. |
| **Structure column** (tabs) | CMS / data | Artifacts, schema → form/table, file manager — content and files the agent needs you to see or edit |

Agents open structure tabs via MCP (or you reopen them from message chips). Tabs stick per chat until you close them. An orchestration chat keeps one plan. `show_plan` opens the diagram in that column, and it stays current as gates clear and steps start. A worktree on that plan also opens its `plan.md` when the file exists.

Token counts always show on message chips, the thread Σ total, and worktree hover spend. **Settings → Advanced → Show cost (when available)** (off by default) also shows provider-reported USD when the agent CLI reports it (Claude, Cursor, OpenCode, Brightsy). Codex streams tokens only — no USD. Claude chats also show remaining Claude Code plan usage (5-hour, weekly, and per-model windows when the login has them) next to the context ring. Hover the meter for used/remaining bars, reset time, and extra usage. Global / orchestration chats show the same account-level meter.

### Schema → form (not “a CMS product”)

`present_schema` takes **JSON Schema + optional `schemaUi`** and renders a filterable table and/or form. The agent can **create the schema** for whatever it needs — articles, feedback, config, checklists, research rows — then hand you a UI to fill or correct it. That might back a CMS, feed a **static website** build in the worktree, or be a one-off shape for the turn. A markdown table in chat is enough to *read* the data; use this tool when you need to filter, edit, or persist rows (including after a markdown table, if you ask for an editable one).

Same chrome for every backend:

- Typed fields from the schema; TipTap rich text + markdown via `schemaUi`
- Relationships (has-one / has-many) with in-pane navigation
- Draft / publish only when the resource declares content states — otherwise save-only
- Media fields jump to a Files tab in **select mode**, then return to the form

| Provider | When |
|----------|------|
| `inline` | Agent embeds `resource` / `records` in the tool call — any use, no extra account |
| `brightsy` | Optional — logged-in Brightsy team + `resource_id` |

### Artifacts & file manager

- **`present_artifact`** — HTML / SVG / markdown / React, or **`type=log`** (append-only stream; same `artifact_id`, new lines only)
- **`present_files`** — browse / upload / pick (`memory` demo, or optional Brightsy storage). Drag from Finder or from Sideboard’s worktree file list. Multiple Files tabs can sit beside multiple schema tabs.

New datasources implement list/get/save (and optional publish). They do not fork the column UI.

## MCP — agents that can see the fleet

The stdio MCP server ships in `@sideboard-ai/core` and inside Sideboard.app. **[Connect any MCP client](https://www.sideboard.build/docs/mcp/)** ([source](site/docs/_src/mcp.md)) has copy-paste config for Claude Desktop, Claude Code, Cursor, Codex, OpenCode, Gemini CLI, VS Code, and the MCP Inspector, plus troubleshooting.

```bash
npx -y -p @sideboard-ai/core sideboard-mcp
```

There is no `sideboard-mcp` package on npm: always pass `-p @sideboard-ai/core`. `npm i -g @sideboard-ai/cli` (which adds `sideboard mcp`) does not install in current releases because of a `workspace:*` dependency; use the `npx` command until a fixed release ships.

Sideboard desktop **auto-injects** this MCP into Claude / Cursor / Codex / OpenCode turns (orchestration and worktree). The packaged Mac app also merges a `sideboard` entry into `~/.cursor/mcp.json` (and `~/.claude.json` if it already exists) with the absolute bundled path (`/Applications/Sideboard.app/Contents/Resources/node/bin/node …/sideboard-mcp/core-dist/mcp/run-stdio.js`), so Cursor IDE / Claude Code see the same fleet and store as Sideboard.app (`SIDEBOARD_APP_DATA` → `~/Library/Application Support/sideboard`).

**From 0.1.388**, an app that starts the server itself (no Sideboard chat id in its env) gets the **external profile**: about 26 tools to read the board, create workspaces, send and wait, read diffs and checks, request review, and `ask_git` without merge, plus a short `instructions` note, and every tool carries a title and read-only / destructive hints. Plan tools appear once that chat runs an orchestrator, and the card tools appear in apps that render MCP Apps. Set `SIDEBOARD_MCP_PROFILE=full` in the server's env for every tool. 0.1.387 and earlier, including the `@sideboard-ai/core` that `npx` installs today (0.1.386), still give every app the full set without titles or hints, and ignore that variable. See [docs/system/architecture.md](docs/system/architecture.md).

### Connect Claude Code

```bash
# All projects (user scope)
claude mcp add --scope user sideboard -- npx -y -p @sideboard-ai/core sideboard-mcp

# Or one project only (omit --scope, or use --scope project)
claude mcp add sideboard -- npx -y -p @sideboard-ai/core sideboard-mcp
```

Confirm with `/mcp` inside a Claude session, or `claude mcp list`.

A Claude worktree turn also loads MCP servers from plugins that are enabled for that checkout (`enabledPlugins` in `~/.claude/settings.json`, then the project’s `.claude/settings.json`, then `.claude/settings.local.json`). A server already in `~/.claude.json` wins on the same name. Orchestration turns stay on the injected Sideboard server. Plugin UIs render in the MCP App frame on the desktop and the phone. claude.ai connectors with an MCP App (for example a `ui://` study card) render there too, using your Claude Code login. Codex, Cursor, OpenCode, and ACP chats (Copilot CLI, Antigravity CLI) show the same cards for MCP servers in that agent's own config (`~/.codex/config.toml`, `~/.cursor/mcp.json`, `opencode.json`).

### Connect Cursor

Add a project or global MCP entry (Cursor → Settings → MCP, or `.cursor/mcp.json`). Packaged Sideboard.app writes the absolute bundled `node` + `run-stdio.js` path here on launch (merge, does not clobber other servers):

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

### Connect Codex

Add to `~/.codex/config.toml` (or pass equivalent `-c` overrides). The first `npx` run downloads the package, so raise Codex's 10-second start timeout:

```toml
[mcp_servers.sideboard]
command = "npx"
args = ["-y", "-p", "@sideboard-ai/core", "sideboard-mcp"]
startup_timeout_sec = 30
```

Sideboard does not rewrite `~/.codex/config.toml`.

### Connect OpenCode

Add to `~/.config/opencode/opencode.jsonc` (or a project `opencode.jsonc`) under `mcp`, or merge via `OPENCODE_CONFIG_CONTENT`:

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

### What agents get

Once connected, agents get tools to:

- **Discover** — `list_board` (worktree Kanban: New → Draft → Review → Merged; `create_workspace` adds a workspace), `list_projects` (path + GitHub slug), `list_branches` / `list_prs` (`queue=review` for the unclaimed `eng-review` inbox — PRs for assigned ticket work; a team like `engineering-team` is not a claim; also `state`, `label`, `reviewer` = `me` / `unassigned` / login) / `list_issues` (Linear, AbleTime MCP, or GitHub; `updatedSince` for “any updates since yesterday?”), `list_chats`
- **Linear tickets** — `linear_list_teams`, `linear_list_projects`, `linear_list_initiatives`, `linear_search_issues` / `list_issues` (`query`, `assignee` = `me` / `unassigned` / `all` / user, `updatedSince` for inbox updates + comments, `limit` default 40 max 250; raise `limit` or tighten `query` when `truncated`; rows include the project), `linear_get_issue` (includes project; default SmartCrusher-style crush on redundant comments / huge pasted bodies; small unique tickets pass through; `include=full` for the uncompressed vendor payload), `linear_download_attachment` (Account auth → `.context/attachments/`; do not dump bytes into the tool result), `linear_create_issue`, `linear_create_initiative`, `linear_create_project` (team/teams; optional initiative link), `linear_create_milestone`, `linear_update_issue` (title, state, assignee, priority, cycle, labels, project, parent, relations), `linear_comment` (Settings → Issues OAuth; reconnect if you connected before write access). Linear / AbleTime mutation tools register only when that account is connected.
- **AbleTime tickets** — `abletime_orientation` (call first), `abletime_list_projects`, `abletime_list_tasks` / `abletime_search_tasks` (`updatedSince` for inbox updates when the hosted payload includes timestamps; rows include the project), `abletime_get_task` (includes project; read before update), `abletime_download_attachment` (Account auth → `.context/attachments/`), `abletime_update_task` (title, state, labels, project, parent, relations), `abletime_create_task`, `abletime_ensure_task` (Settings → Issues → hosted AbleTime MCP under the hood; do not mount AbleTime’s Claude plugin MCP). When AbleTime is the preferred issue source, starting work without a ticket auto-creates one to track against.
- **Workspaces** — `add_project` / `remove_project`
- **Worktree chats** — `create_workspace` → `send_to_chat` → `wait_for_turn` / `get_turn_result` (from a Sideboard orchestration chat, omit `parentChatId` — MCP binds the child to that chat; do not invent uuids). A ticket, PR, or named branch has one checkout — `create_workspace` returns it (`alreadyStarted`) and `chats` for every agent on it, instead of a second checkout. Add another agent with `fork_chat`.; default-branch create still opens a new isolated worktree. `wait_for_turn` returns within ~45s with `stillRunning`, `taskState` (submitted / working / input-required / completed / failed / canceled), and live `progress` while the child is still working — call it again; do not assume a hang. `fork_workspace` / `fork_chat` (optional agent; Auto model unless pinned via `list_models`; `fork_chat` also forks Global orchestration chats); `stop_chat` force-stops (kills in-flight turn and clears the prompt queue); `send_to_chat` steers (Settings → Follow-up, default interrupt now) and accepts optional `force_stop` to clear the inbox first; `archive_chat`, `restore_chat`
- **Orchestration cap** — one orchestration chat can create at most **Settings → Advanced → Max orchestration threads** child workspaces (1–32, default 5). `fork_chat` on an existing checkout does not use a slot.
- **Plans** — `set_plan` / `show_plan` / `set_dependency` / `execute_plan`. Each orchestration chat has one plan. `show_plan` opens the diagram beside the chat. Draft plans do not create workspaces until the user agrees and `execute_plan` runs with `agreed: true`.
- **GitHub wakes** — `set_wake_on_github_edges` opts a workspace in after **Settings → Advanced → Wake orchestrator on CI / review-requested** is on (off by default; an agent cannot flip that switch). A check that starts failing, or a new review request, queues one information-only note. It does not merge or start a fix.
- **Present structure (desktop)** — `present_artifact` (HTML/SVG/MD), `present_schema` (JSON Schema → table/form; agent can invent the schema), `present_files` (file manager); tabs beside chat, git repo stays on the far right
- **Cards in Claude and Codex** — when another app starts this server (Claude desktop's Code tab or chat, Codex desktop), `present_artifact` shows the document inline, `list_board` shows workspaces by stage with what needs you first, and `ask_user` shows the question with a Send answer button, in apps that render MCP Apps. Apps without them (Claude Code and Codex in a terminal) get text that tells the agent nothing was shown. `list_org` is a fleet card with what needs you first. Ask such a chat to run a goal and it becomes an orchestrator (`run_as_orchestrator`): in the org chart as run from Claude or Codex, owning its workspaces, with its wakes held until that chat next calls a Sideboard tool (Sideboard never runs a turn for it); `hand_off_orchestrator` gives its workspaces to a Sideboard orchestrator. Inside Sideboard these tools keep their native panes.
- **Ask the user** — `ask_user` (composer multiple-choice when work is blocked on a concrete choice — not greetings or “what next?” menus). Agents explain options in chat first; Sideboard shows the picker and mirrors questions in the transcript. On a worktree child, `ask_user` also wakes the parent Global chat (`notify_orchestrator`, `input-required`) so the coordinator does not have to poll. Worktree agents can call `notify_orchestrator` themselves when blocked without a picker.
- **Automations** — `list_schedules` / `create_schedule` / `update_schedule` / `delete_schedule` / `run_schedule` (orchestration and worktree). `threadId=self` continues this chat; omit `threadId` to start a new Global chat when due. Jobs fire only while Sideboard.app is running. The desktop lists them in the sidebar after **Board**. Creating or enabling a future job turns on **Settings → Advanced → Caffeinate while automations are enabled**. Orchestration chats can also `set_caffeinate`.
- **Setup / run** — `run_setup` (also runs automatically on new worktrees), `list_run_scripts`, `run_dev_script`, `stop_dev_script`, `get_run_log`
- **Inspect / review / PRs** — `get_diff`; `get_pr_checks` (snapshot); `request_review` (opens a Review chat tab on a worktree thread). The review stays in chat so you can read it and type next steps before the PR or ticket author is notified — no immediate Post/Keep picker. `ask_git` (commit & push, draft PR, ready for review, resolve conflicts, merge — same prompts as the desktop git buttons). If a goal is given (Greptile 5/5, CI green), the worktree agent watch-fix-pushes until it lands. Merge only when the user explicitly asked.
- **Keep the Mac awake** — a connected phone holds `caffeinate -dimsu` (lid can close on power; battery may still sleep). `set_caffeinate` from an orchestration chat (released when that chat closes). Independent Advanced toggles: while agents are running, while the phone remote is armed and no phone has joined, and while automations are enabled.

Ready-for-review land (`confirm_land`) and `purge_chat` stay human-only. Coordinators commit, push, and open PRs by asking the worktree agent. They merge when the goal or the person says to merge.

## Settings

Desktop Settings opens on **Agents**. Connections are owned by Sideboard, not per-agent MCP.

| Panel | What |
|-------|------|
| **Agents** | Default agent, model, and effort; default orchestrator agent, model, and effort; **Account context** (roles, tickets, review queues as freeform text); then harness setup (Claude, Codex, OpenCode, Cursor, Brightsy, Copilot CLI, Antigravity CLI) |
| **Projects** | Per-repo context that adds to account context. Agents can update either after you confirm. |
| **Git** | How this Mac and worktree agents authenticate git (`gh`, SSH, or a PAT) |
| **Issues** | Preferred tracker plus Linear and AbleTime |
| **Remote** | Phone app — sign in with GitHub, Cursor, or Entire, then pair this Mac |
| **Connectors** | Optional project services (Vercel, Supabase) and MCP servers registered once for every agent |
| **Environment** | Extra env vars injected into agent runs |
| **Advanced** | Cowboy mode, max orchestration threads (child workspaces one orchestration chat can create; 1–32, default 5), wake orchestrator on CI / review-requested (off by default; each workspace then opts in from Checks), caffeinate (including while automations are enabled), show cost, on usage/session limit (keep going, confirm, switch agent, or wait for reset), Brightsy MCP inject |
| **History** | Archived chats |

Ask the orchestrator **find me some work** to list matching tickets (`list_issues`) and review PRs (`list_prs queue=review`) from that profile. **Find me work and start it** lists, then creates the worktrees. Same split for reviews. The orchestrator stays contextually aware of that profile in every chat.

## Git

**Settings → Git.** Git hosts are listed like agents. Each registered project still uses its own origin. GitHub is how this Mac authenticates github.com. Cursor is the Origin CLI for origin.cursor.com. Entire is the Entire CLI for entire.io. Branch prefix applies to every host.

**GitHub**

- **Auto** (recommended) — HTTPS in the agent process using this Mac’s `gh` login
- **gh CLI auth** — rewrite `git@github.com` remotes to HTTPS; git/gh use a Sideboard credential file
- **SSH** — keep SSH remotes (batch-mode; fails instead of prompting Keychain)
- **Personal access token** — store a PAT on this Mac (not in the agent environment)

If git/gh fail with auth errors, run `gh auth login` on this Mac or set a PAT here. Agents should not wait for a Keychain dialog.

**Cursor.** Open Settings → Git → Cursor and sign in with `origin auth login`, then **Configure git** (`origin auth setup-git`) so pushes to origin.cursor.com authenticate. Worktree agents on a Cursor origin are told to use `origin pr`, not `gh`. Origin has pull requests and labels, not an issue tracker. Tickets for a Cursor repo come from Linear or AbleTime.

**Entire.** Open Settings → Git → Entire and sign in with `entire login`. That login is what `git` uses for `entire://` remotes. Work on an Entire origin is a Trail (`entire trail create`), not a GitHub pull request. Entire does not use GitHub Issues. Linear or AbleTime still apply when that source is selected.

## Linear

**Settings → Issues → Linear → Connect via browser.** Sideboard stores the OAuth token on this Mac and uses it for Create-from / Link issue and MCP ticket tools (`linear_create_issue`, `linear_update_issue`, `linear_comment`). A personal API key still works if you paste one.

OAuth requests `read,write`. Linear’s OAuth app page has no scopes checklist — Sideboard sets them in `LINEAR_OAUTH_SCOPES`. If you connected when Sideboard was read-only, **Disconnect and Connect via browser** so Linear re-consents.

Desktop Connect uses Chromium networking so corporate VPNs/proxies that break Node `fetch` (`Error invoking remote method 'startLinearOAuth': fetch failed`) still reach `api.linear.app`. CLI `sideboard linear login` still uses Node fetch — set `HTTPS_PROXY` or connect off-VPN.

## AbleTime

**Settings → Issues → AbleTime → Connect via browser.** Sideboard uses AbleTime’s hosted MCP as the Account transport and exposes Sideboard-shaped `abletime_*` tools (same pattern as Linear / GitHub). Do **not** mount AbleTime’s Claude Code plugin MCP (`…/mcp/plugins`) into agent sessions — that path is for Claude Code alone; agents here use Settings → Issues.

Connect with AbleTime’s MCP OAuth (PKCE + Client ID Metadata Document at `https://www.sideboard.build/oauth/abletime-client.json`). An admin must enable **Agent access (MCP)**. You can still paste a personal access token (`apt_…`) or an organization API key (`atk_…`). Hosted MCP accepts `apt_…` and browser `acn_…` tokens; organization keys (`atk_…`) and older JWT access tokens use the public REST API.

AbleTime requires an HTTPS redirect, so the browser returns to `https://www.sideboard.build/oauth/abletime/callback` (same host as the CIMD). That page opens the desktop listener at `http://127.0.0.1:19849/callback`. Override the client metadata URL with `SIDEBOARD_ABLETIME_OAUTH_CLIENT_ID` (the document’s `client_id` must match that URL exactly).

Set **Issue source** to AbleTime. Create-from / Home list AbleTime tasks. Starting a thread from the default branch (no ticket) auto-creates an AbleTime task and attaches it. Agents call `abletime_orientation` first, read with `abletime_get_task` before changing a task, and use projects / people / labels that already exist. Orchestration tools: `abletime_orientation`, `abletime_ensure_task`, `abletime_create_task`, and the list/search/get variants.

```bash
sideboard linear login
sideboard linear disconnect
```

Callback URL for the Sideboard Linear OAuth app: `http://127.0.0.1:19848/callback`. Override the client with `SIDEBOARD_LINEAR_CLIENT_ID` (secret optional — the desktop uses PKCE). You will not see that baked app under *your* Linear **API → OAuth applications** — it lives on Sideboard’s Linear workspace. Authorized copies show under workspace **Settings → Applications** after you connect.

## Phone

The Sideboard phone app is the remote surface for the **same local orchestrator**. Pair it from **Settings → Remote**. Messages go to a Global chat on this Mac. Without a cloud host, agents, worktrees, and repos stay here.

```
┌────────────────┐     hosted relay      ┌──────────────────┐
│ Phone app      │ ─────────────────────► │ Sideboard Mac    │
│ composer       │     (WSS /remote)      │                  │
└────────────────┘ ◄──── replies ─────────└────────┬─────────┘
                                                   │
                                                   ▼
                                          Global orchestrator → worktrees
```

**Without a cloud host,** agents, worktrees, repos, and secrets stay on this Mac. The phone reaches it through a relay, which holds a routing token to find this Mac. Message text is encrypted between the phone and this Mac; the relay forwards ciphertext. The default relay is `relay.sideboard.build`. The relay does not host worktrees. Run your own with [docs/self-hosted-relay.md](docs/self-hosted-relay.md) — that service is the relay only, not the website.

**With the optional [cloud preview](docs/cloud-preview.md)** in your own Fly account, the phone can start and continue Claude and Codex chats while this Mac is offline. What goes there, and when:

- **Add the phone, once:** with this Mac on, open it in the phone app and tap **Add this phone**. Pairing and **Start copying** alone do not let the phone reach the cloud while the Mac is off.
- **When you approve the cloud host:** your remote MCP servers are shared with it, except any you mark **This Mac only**. A server that signs in asks you to sign in a second time, for the cloud. Settings → Environment keys go only if you check them and mark them cloud-only.
- **When you press Start copying:** the open chats of projects your GitHub App reaches (messages, tool output, agent session files, which can quote secrets), the changed files and unpushed commits of those workspaces, their env files with their secrets, and the git name and email you commit with. GitHub, Fly and Sprites tokens, VPN configs, and private keys are left out of the env files. A project set to **Keep on this Mac** is not copied.
- **If your orchestrator turned copying on,** or it was on before this button covered idle workspaces, the changed files and unpushed commits of idle workspaces wait for one more yes. Their env files, secrets included, are copied without it, and so are the files of a running turn.
- **Sign-ins:** your Mac’s Claude and ChatGPT sign-ins are not copied. You give the cloud its own: a `claude setup-token` you paste, and a separate ChatGPT sign-in.

The preview has limits, such as open web access from cloud agents. Read [what it does not protect yet](docs/cloud-preview.md#what-the-preview-does-not-protect-yet) before you set it up.

The phone reaches this Mac while Sideboard.app is open, or while `sideboard serve` owns the host after you quit the window. A connected phone keeps the Mac awake (`caffeinate -dimsu`), so the lid can close on power; on battery the lid can still sleep. **Settings → Advanced → Caffeinate while the phone remote is armed** also holds that wake while the remote is running and no phone has joined. `set_caffeinate` from an orchestration chat is a separate hold, released when that chat closes.

```bash
sideboard serve          # automations + phone relay; exits if the app is already the host
sideboard serve --lan    # also print ws://<lan-ip>:<port>/remote for the phone's Relay field
```

A chat waiting on a permission, an ask, a plan, or a decision shows **Needs you** and the reason on the phone list. A `notify_orchestrator` (reported) wake is for the parent coordinator — it does not join **Needs you**. The workspace mark turns amber when nothing in that workspace is still running.

### Pair

1. Open Sideboard on the Mac. **Settings → Remote** should show Relay connected. Set **Relay** if this Mac should use a relay you run. Sign in with GitHub, Cursor, or Entire. Name this Mac if you want.
2. **Show pairing code.** A QR code appears under it.
3. In the phone app, set **Relay** to the same address, then scan that code. Paste the line under the code if you can’t scan. The next messages open a Global chat titled Phone.

A phone can pair with more than one Mac. Name each one in **Settings → Remote** (Work, Personal). The phone lists those desktops and you choose which one to open. Pairing again adds another Mac. Messages go only to the desktop you picked.

Send `stop` to cancel the in-progress turn. When the coordinator calls `ask_user`, the phone shows the options.

**Settings → Remote → Relay** is the phone relay for this Mac. The phone uses `wss://host/remote`. Leave it blank for Sideboard’s relay. Slack sign-in and Listen stay on Sideboard’s relay. A saved URL wins over `SIDEBOARD_REMOTE_RELAY_URL` (that variable applies only when the field is empty; default `wss://relay.sideboard.build/remote`). Push messages are not supported on a custom relay. Steps to deploy the phone relay: [docs/self-hosted-relay.md](docs/self-hosted-relay.md).

The phone project is `apps/mobile`. The Run menu’s **Mobile** entry starts Metro and opens the iOS Simulator when that app is installed. If Simulator.app is missing, Metro stays up and Expo Go opens on a simulator that is already booted. Pair from **Settings → Remote**.

More detail: [docs/remote-integrations.md](docs/remote-integrations.md).

## Slack

Slack is collaboration. Agents notify a teammate that a PR is ready and read the reply. It is not how you reach this Mac — that is the phone.

**Settings → Collaboration → Add via browser** installs the Sideboard Slack app into one workspace. Click it again for another team. That browser install is how a team signs in. Slack issues the bot token during the install. To reconnect a team, disconnect it and add it via browser again. Each team stays until you disconnect it. Posts go out as `@Sideboard`.

Name this Mac on **Settings → Remote**. The phone and Slack both use that name. The relay address there is for the phone. Slack sign-in and Listen stay on Sideboard’s Slack relay. A reply can come back prefixed with that name (`Work: …`). Start a DM with `work:` or `personal:` when more than one Mac is listening.

The community workspace at [sideboard-ai.slack.com](https://sideboard-ai.slack.com) is for product questions. It is not the same as installing the app into your team. Support: support@sideboard.build. Public page: [www.sideboard.build/slack/](https://www.sideboard.build/slack/).

## Connectors

**Settings → Connectors.** Optional tokens for project services. Agents use official CLIs with those tokens injected into the worktree. These two services are not vendor MCPs. PostHog, Sentry, and anything else with an MCP server go under **MCP servers** below.

| Service | Env | Agent path |
|---------|-----|------------|
| Vercel | `VERCEL_TOKEN` | `vercel` CLI |
| Supabase | `SUPABASE_ACCESS_TOKEN` | `supabase` CLI |

Tokens stay in the Mac vault. Disconnect from the same panel. If `vercel` or `supabase` is missing, **Install CLI** runs `npm i -g` (opens Terminal if npm needs sudo). Sideboard does not auto-install on Connect. Agents write CLI/HTTP dumps to `.context/cli/` (local scratch; not composer drops in `.context/attachments/`) and read a slice — never raw `--json` / `--expand` into the tool result. The phone remote is **Settings → Remote**, not here.

**MCP servers.** Register any MCP server (local stdio, or remote Streamable HTTP with OAuth **Connect** or headers) once under **Settings → Connectors → MCP servers**, scoped to All projects or to one project. Every workspace agent of an allowed project gets it next to Sideboard's own MCP: Claude Code, Codex, Cursor and OpenCode, plus local servers on Copilot CLI. Env and header values and sign-in tokens are encrypted on this Mac and never put on a command line; remote servers reach agents only through a loopback proxy on this Mac with a per-turn key, and Sideboard refreshes the token (**Needs you** offers **Reconnect** when it cannot). **Test** lists the server's tools. PostHog (`https://mcp.posthog.com/mcp`, then **Connect**) and Sentry (`https://mcp.sentry.dev/mcp`, then **Connect**) go here; they are no longer built-in connectors. See [Agents — Connectors](https://www.sideboard.build/docs/agents/#connectors-mcp-servers).

<a id="scheduled-orchestration"></a>

## Automations

Local jobs that send a prompt to an existing chat (Global or worktree), or start a new Global chat. Sideboard.app or `sideboard serve` must be the host on this Mac; a sleeping machine skips until wake. Creating or enabling a future job turns on **Settings → Advanced → Caffeinate while automations are enabled** (you can turn it off anytime). Orchestration chats can also call `set_caffeinate`.

**Automations** in the desktop sidebar (after Board), MCP (`list_schedules` / `create_schedule` / `run_schedule` — orchestration and worktree agents), or:

```bash
sideboard schedule ls
sideboard schedule add --prompt "Triage open PRs" --every 1h --thread <id>
sideboard schedule add --prompt "Morning standup" --cron "0 9 * * *" --tz America/Los_Angeles
sideboard schedule add --prompt "One-shot reminder" --at 2026-08-21T18:00:00-07:00
sideboard schedule add --prompt "Start my day" --time 07:30 --days weekdays --no-archive
sideboard schedule run <id>
```

Omit `--thread` to open a new orchestration chat when the job fires (recurring jobs open a new chat each run and archive it when that run finishes; History keeps the last 5 archived chats). Each automation also keeps its last 10 runs (when it fired, success or error, and the chat id). `sideboard schedule ls` prints the latest. A sleeping Mac waits until wake, so a quiet stretch is not a failed run. `--time 07:30 --days weekdays` (or `daily`, `weekends`, `mon,wed,fri`) fires at that clock time. `--no-archive` leaves that chat in the sidebar so you can keep talking. Pass `--thread self` from an agent turn (or `threadId=self` in MCP) to continue that chat. On the desktop, **Schedule this** on a finished chat opens the editor with that prompt (selected text, or the last prompt), a daily repeat, and a suggested clock time. Agents use `create_schedule` the same way. If the target chat is missing or archived when the job fires, that automation is removed.

**Command automations** run a command on a schedule with no model (**Automations → New command**, or **Change to a command** on a prompt automation). The command is a program and its arguments, without a shell. Exit 0 and one line that is `OK` or starts with `OK ` is quiet; anything else is posted to the chat you pick, a crash or time limit is retried once, and there is no back-off. Name the files the command uses to remember what it has seen, and a run that crashes or cannot report puts them back. It can have variables and keys of its own. If the chat is archived or deleted, it keeps running and the output waits in Needs you. You confirm every change, and **Restore** goes back to the version before. Agents can propose a new one or a change and ask for a run; they cannot save or change it, or read its keys.

## Also: Brightsy

Optional agent and one schema/files backend. Skip this if you use Claude, Codex, OpenCode, or Cursor. Remote control of this Mac is the **phone app** (Settings → Remote), not Brightsy.

```bash
npm install -g @brightsy/cli
brightsy login
```

Then Settings → Agents → Brightsy to connect a team. That unlocks Brightsy in the agent picker (its models work in the workspace: files, shell, and MCP tools, under the chat's permissions) and `datasource=brightsy` for `present_schema` / `present_files`. Inline schema and memory files work with no Brightsy account.

`sideboard brightsy teams` / `connect-team` wrap the same team list. Worktree agents get Brightsy MCP only when you ask, or when Settings → Advanced → Inject Brightsy MCP is on.

## Monorepo

```
packages/core     # orchestrator, agents, git, MCP, store
packages/cli      # commander CLI (bins: sideboard, side)
apps/desktop      # Electron (electron-vite + React) — global board UI
```

```bash
pnpm install
pnpm --filter @sideboard-ai/core build
pnpm --filter @sideboard-ai/cli build
pnpm --filter @sideboard-ai/desktop dev
```

## Worktrees & repo config

Worktrees live **outside** the repo (Conductor-style):

```
~/sideboard/workspaces/<repo-slug>/<soccer-team>/
```

New workspaces pick an unused famous soccer team (e.g. `liverpool`, `ajax`) for the worktree directory and a matching placeholder branch — same idea as Conductor’s city nicknames. On the first agent turn, Sideboard asks the agent to rename the branch to match the task; the sidebar then shows the PR title (if any) or that branch name. Create-from-ticket with an empty message (or `sideboard new --from ticket:…` without a prompt) starts that first turn as **Resolve this issue.** Orchestration children still wait for `send_to_chat`.

**Cowboy mode** skips the extra worktree: the chat runs in the registered project folder, which must already be on the default branch. Enable **Settings → Advanced → Cowboy mode** (off by default), then pick Cowboy from New chat → ⋯. CLI `--cowboy` and MCP `create_workspace cowboy=true` also require that setting. Land is commit+push to that branch (no PR). Archiving the chat does not delete the project folder.

Override per repo in `.sideboard/settings.toml`:

```toml
[worktrees]
# root = "~/sideboard/workspaces/my-repo"

[worktree]
# Symlink a gitignored directory from the primary checkout. Skipped unless it
# exists there and is gitignored. The per-worktree package cache stays the default.
shared_directories = ["node_modules"]

[scripts]
setup = "pnpm install"

[scripts.run.dev]
command = "PORT=${SIDEBOARD_PORT:-${CONDUCTOR_PORT:-3000}} pnpm --filter web dev"
default = true

[scripts.run.mobile]
command = "pnpm --filter mobile start -- --port ${SIDEBOARD_PORT}"

# Rules for Claude turns in this repo, local and cloud, in Claude's own syntax.
# There is no `allow`: this file only narrows what an agent may do.
[permissions]
ask = ["Bash(git push:*)"]
deny = ["Bash(rm -rf:*)"]
```

Each `[scripts.run.*]` script gets its own port range. Starting or restarting one does not take another’s ports, so desktop and mobile (or any pair) can stay up together. The Run menu lists every script; ⌘R only toggles the default.

For Electron / electron-vite apps, add `preview = "window"` on that run script. Sideboard still allocates `SIDEBOARD_PORT` for the Vite renderer, but agents are told the **native window** is the app — `http://localhost:<port>` is HMR only (a browser tab will not have preload/IPC). If `preview` is omitted, Sideboard infers `window` from `electron` / `electron-vite` in the command or the filtered package.

Sideboard prefers `.sideboard/settings.toml` and falls back to `.conductor/settings.toml` when present (so existing Conductor-configured repos keep working). Dev scripts get both `SIDEBOARD_PORT` and `CONDUCTOR_PORT`.

New worktrees run setup automatically (create / fork / stack layer) in the background — it does not block the chat. If `[scripts] setup` is missing, Sideboard uses `.cursor/worktrees.json` `setup-worktree`, then a conventional `script/setup`, `bin/setup`, or `scripts/setup(.sh)` when one of those files exists.

### Review guidelines

If the repo already has `.claude/skills/review/SKILL.md`, Review and **Customize guidelines…** use that file. Otherwise Sideboard copies `.sideboard/review.md` into the worktree’s `.context/review.md` (or seeds that file from the stock template). It does not create a review skill. Workspace-local chat scratch (plans, drops) lives under `.context/attachments/` — same idea as Conductor’s `.context` vs committed `.sideboard/` / `.claude/` config.

### Process skills

When the same shape of work will happen again, write a Claude Code project skill at `.claude/skills/<name>/SKILL.md` and commit it. Sideboard’s composer `/name` expander, Claude Code, and `attach` all load that path — so the guide works outside Sideboard. Do not put new skills in `.sideboard/skills` (Sideboard still scans it; other agents do not). Point Codex/OpenCode at the file from `AGENTS.md`. Optional: symlink `.cursor/skills/<name>` to the Claude skill.

- **One-offs** should not create a skill. The first run is still a loop; corrections become sentences in the guide.
- **Same miss twice** → edit the skill (or `.claude/skills/review/SKILL.md` when that review skill exists, else `.context/review.md`) and rerun. Do not patch three threads and leave the process unchanged. A committed `.claude/skills/skill-improver/SKILL.md` replaces this line.
- After merge to the default branch, **new worktrees inherit** the file. Existing siblings need an update from that branch.

This repo’s method skill is [`.claude/skills/graph-engineering/SKILL.md`](.claude/skills/graph-engineering/SKILL.md) (`/graph-engineering`): judge first, state on disk, grow the rulebook, blind review, fix the process not the instances. A Cursor symlink lives at `.cursor/skills/graph-engineering`. Type `/graph-engineering` in the Sideboard composer to attach it.

This repo also has [`.claude/skills/skill-improver/SKILL.md`](.claude/skills/skill-improver/SKILL.md) (`/skill-improver`). When a miss will recur, the agent who heard the correction writes one sentence into the skill before the turn ends. It runs in the turn, not on a schedule. No Sideboard tool hands a chat’s corrections to a later run.

`/long-running` is a **Sideboard product skill** — every worktree agent gets the detach-and-wait playbook (and the helper ships with the app). A committed `.claude/skills/long-running` in a repo still wins if you want to customize it.

Older threads that already point at a repo-local path keep working; new threads always use the home-dir (or configured) root.

## Safety (v1)

- Landing on the default branch is blocked, except **cowboy** chats (project folder on `main` / default; land is commit+push)
- Dirty worktrees require an explicit land confirm (auto-commit then push/PR)
- Fork PRs are not landed in v1
- No `--yes` on `land`

## License

Apache-2.0 — see [LICENSE](LICENSE). Contributions welcome under [CONTRIBUTING.md](CONTRIBUTING.md) and the [Contributor License Agreement](CLA.md).
