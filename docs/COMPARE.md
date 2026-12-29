# Sideboard vs peers

Short positioning for contributors and evaluators. Not a feature-complete matrix. Sources were read on 2026-11-22 unless a page itself carries an earlier date this quarter. Undated product docs are cited as read that day.

Spawning one agent per git worktree is a crowded 2026 pattern (Conductor, Orca, Paradev (formerly Superset), Cursor's Agents window, Claude Code, Emdash). One view of every agent is common too: GitHub calls Agent HQ's view "mission control", and Antigravity 2.0 calls its desktop app a "command center" for agents. Running agents locally is common as well: Conductor, Orca, Cursor, Claude Code, and Codex all do. None of those is the split.

The comparison that matters is **oversight of the orchestration**: your agents orchestrate the work, and you keep a clear picture of the whole effort. In Sideboard each orchestration capability comes paired with how you keep that picture:

| Your agents orchestrate | You keep the picture |
|-|-|
| A lead agent plans the work, assigns it across the fleet, and checks every result (the diff, and a worker's "done" against CI and the code) | Needs you: only the decisions, each with its reason |
| Sub-orchestrators split a large goal, each with its own workspaces | The board and the org chart: the map of the orchestration |
| Workspaces, one per task in its own git worktree | The board: New, Draft, Review, Approved, Merged |
| Plans with gates (a check command, CI green, an approving review) that run only after you agree | The plan diagram, current as gates clear and steps start |
| Reviews by a different agent | Verified review findings: the lead checks each one against the code, and only those that hold go back |
| UI changes | Proof: before and after captures, on the desktop and the phone |
| Schedules and triggers that start work while you are away | The phone: Needs you, Proof, and the diff |

It does this across Claude Code, Codex, OpenCode, Grok Build, and the Copilot and Antigravity CLIs. README [Who it's for](../README.md#who-its-for) is the ICP cut.

Sideboard is an ADE (agent development environment) built for orchestration and designed for cognitive ergonomics. Its desktop has a file editor, a terminal, and a URL preview beside a board of the fleet, an orchestrator MCP, and remotes (phone, CLI, MCP). The checkout is the unit, and `attach` returns to the harness session.

Sideboard began as a local port when Conductor started moving agent orchestration into a paid cloud. That is history, not the pitch.

Where it runs: Sideboard runs on your Mac. An optional cloud preview in your own Fly account can run Claude and Codex chats while the Mac is offline. On the Mac, Sideboard.app or `sideboard serve` is the host. The phone reaches it through a relay that carries a routing token and ciphertext.

## vs Conductor (Melty)

Conductor is joining Meta. The founder's announcement is [Conductor is joining Meta](https://www.conductor.build/announcement) (November 4, 2026). [TechCrunch](https://techcrunch.com/2026/11/04/meta-acquires-ai-coding-startup-conductor/) reported the acquisition the same day.

The Mac app is a board around local worktrees. Since [0.107.0](https://www.conductor.build/changelog/0.107.0-introducing-conductors) (December 18, 2026) it also has Conductors. A Conductor is a long-running chat that runs your other agents: it starts workspaces and chats for the work, keeps track of them, and, when it needs a decision, asks in its chat and flags itself in the sidebar. Conductor Cloud is the sandbox product. A Cloud shutdown was announced with the acquisition and withdrawn on November 13, 2026 ([changelog 0.94.2](https://www.conductor.build/changelog/0.94.2-conductor-is-back), "Conductor is back"). The announcement page still contains both the earlier Cloud wind-down and the later "plans have changed."

The iOS app is not only the cloud product. [Remote control](https://www.conductor.build/docs/reference/remote-control) (shipped in [0.92.0](https://www.conductor.build/changelog/0.92.0-remote-control), October 23, 2026) lets the iOS app browse and create **local** workspaces, read and send chats, pick models, stop agents, and archive workspaces. It left Experimental in [0.106.0](https://www.conductor.build/changelog/0.106.0-remote-control) (December 17, 2026) and is now under `Settings → Remote control`. Both devices sign in to the same Conductor account, Conductor must be open on a Mac that is awake and online, and the traffic is end-to-end encrypted through Conductor's relay.

| | Conductor | Sideboard |
|-|-----------|-----------|
| Who orchestrates | You, or a Conductor: a long-running chat that starts and tracks workspaces and chats, and asks in its chat when it needs a decision (0.107.0, December 18, 2026) | A lead agent plans, assigns, and opens sub-orchestrators |
| Who checks a worker's "done" | You, on the board | The lead reads the diff and checks it against CI and the code |
| What reaches you | Every workspace on the board. A Conductor flags itself in the sidebar when it needs a decision | Needs you: the decisions, with Proof attached |
| Orchestration | Conductors run your other agents in the app. The Cloud API drives cloud workspaces | A lead agent and an orchestrator MCP. The board and org chart are its map |
| Phone | iOS remote control of local workspaces, out of Experimental since 0.106.0 (December 17, 2026). Same Conductor account. Conductor open on an awake, online Mac | Phone app paired to the Mac: Needs you, Proof (Approve / Send back), the diff. No vendor account between the phone and the fleet |
| Away from the laptop | Cloud workspaces, where Cloud is available. Remote control keeps the Mac awake while the iPhone is connected and the Mac is plugged in (0.92.0) | A connected phone keeps this Mac awake while Sideboard.app or `sideboard serve` is the host (lid can close on power; battery may still sleep). Automations still opt in |
| Work on `main` in the project folder | Always a sidecar worktree | Opt-in cowboy (Settings → Advanced; off by default) |
| Lock-in | Sessions live in the app | `attach` / `adopt` — move in and out of native CLIs |

Where it runs: Conductor runs local workspaces on the Mac and Conductor Cloud. Sideboard runs on your Mac. An optional cloud preview in your own Fly account can run Claude and Codex chats while the Mac is offline.

Use Conductor when you want its board and a Conductor chat running your agents inside one app and account. Use Sideboard when you want a lead agent that checks each worker's result against CI and the code, and brings you the decisions with Proof, on the desktop and the phone.

## vs Orca

[Orca](https://www.onorca.dev/) is an **agent development environment**: parallel worktrees, terminals, an embedded browser, design mode, a mobile companion, and Windows and Linux, with many CLI harnesses. It also has an [orchestration CLI](https://orca.dev/docs/cli/orchestration): a Run, tasks, supervised workers, and decision gates. The CLI talks to a running Orca app. The docs mark orchestration experimental (`Settings → Experimental`). A worker can be Claude, Codex, Cursor, OpenCode, or another harness Orca launches, often in its own worktree.

Orca having that CLI means "Sideboard has an orchestrator and Orca does not" is not the split. Both are ADEs. Orca's ADE centers a terminal, an embedded browser, and design mode, its phone Home lists what needs you, and its decision gates are where a Run stops. Sideboard centers oversight of the orchestration: a clear picture of the whole effort, and what reaches you with what evidence.

- Sideboard's lead plans, assigns, and opens sub-orchestrators, and the board and org chart map all of it. The lead checks a worker's claim against CI and the code, and sends back only the review findings that hold up, before a decision reaches you.
- Several Sideboard chats share one checkout (`fork_chat`). Orca's supervised workers are started on a worktree, including a new child worktree.
- One Sideboard lead and board cover every harness. Orca's orchestration runs inside the Orca app.
- The desktop has a file editor, a terminal, and a URL preview. `attach` returns to the harness session. Orca's workspace is the embedded terminal, browser, and design mode.

| | Orca | Sideboard |
|-|------|-----------|
| Category | ADE with a terminal, embedded browser, and design mode | ADE built for orchestration, designed for cognitive ergonomics |
| What reaches you | A Needs you list on its phone Home, and decision gates in a Run | Needs you, with Proof and verified review findings |
| Map of the orchestration | A Run's tasks and workers in the Orca app | The board and org chart: every orchestrator, sub-orchestrator, workspace, and agent |
| Checkout | A worker can take the current worktree or a new child | Several chats share one checkout |
| Board | Inside the Orca app | One board across Claude Code, Codex, OpenCode, Grok Build, and the Copilot and Antigravity CLIs |
| Other systems | `orca` CLI against a running Orca app; mobile companion | `sideboard` CLI, stdio MCP, phone paired to this Mac |
| Desktop OS | macOS, Windows, Linux | macOS (Apple Silicon) |

Where it runs: Orca is local by default. It can also run agents on an SSH host or a remote Orca server, and, in an experimental Cloud VM (`Settings → Experimental`), in a disposable environment per workspace on your own cloud account: Vercel Sandbox, Fly, Modal, an SSH host, or local Docker. An `orca.yaml` recipe and its lifecycle scripts define it. Orca does not host any of it. Sideboard runs on your Mac. An optional cloud preview in your own Fly account can run Claude and Codex chats while the Mac is offline.

Use Orca when you want an ADE with a terminal, an embedded browser, and design mode, and you are happy driving it from that app. Use Sideboard when a lead agent should orchestrate every harness and the limit is your attention.

## vs Paradev (formerly Superset)

[Paradev](https://paradev.com) is the product formerly called Superset ([superset-sh/superset](https://github.com/superset-sh/superset)). It is the same shape as Sideboard: a task gets its own git worktree, and many CLI harnesses run there. The hosted MCP is still `https://api.superset.sh/mcp` ([Paradev MCP server](https://docs.paradev.com/mcp-server)).

That MCP is not a local stdio server. OAuth 2.1 scopes the token to the active organization. A headless client uses an API key created in the app (`Settings → API Keys`), and that key also grants the organization. Sideboard's MCP is a stdio server and needs no org sign-in.

| | Paradev | Sideboard |
|-|----------|-----------|
| Shape | Task, git worktree, many CLIs | Workspace, git worktree, many chats |
| Orchestration | You start and review each task | A lead agent plans, assigns, and checks each worker. The board and org chart map it |
| MCP | Hosted at `api.superset.sh`. Org OAuth, or an org API key | Stdio. No account |

Where it runs: Paradev runs on a registered host or a Paradev-managed cloud workspace. Sideboard runs on your Mac. An optional cloud preview in your own Fly account can run Claude and Codex chats while the Mac is offline.

## vs Claude Code desktop

Claude Code desktop is the **Code** tab in Anthropic's [Claude desktop app](https://code.claude.com/docs/en/desktop), on macOS, Windows, and Linux (beta). It is a strong single app for Claude's own work:

- **Parallel sessions** from a sidebar, each in its own git worktree when you turn **Worktree** on (it is off by default). Claude can read and message your other desktop sessions.
- **Review and preview** beside the chat. Comment on lines in the diff view and Claude makes the changes. In a local session the built-in browser runs your dev server and Claude clicks through the app to check its work. There is an iOS Simulator pane, and on supported plans computer use drives other apps on macOS and Windows.
- **Pull requests** show their CI status. **Auto-fix** has Claude fix failing checks, and **Merge when ready** turns on GitHub's auto-merge.
- **Past the laptop**, a session can run in Anthropic's cloud (it keeps going with the app closed) or on another machine over [SSH](https://code.claude.com/docs/en/desktop-ssh). The [Claude mobile app](https://code.claude.com/docs/en/mobile) opens cloud sessions, and local ones through Remote Control.
- **Scheduled tasks** ([docs](https://code.claude.com/docs/en/desktop-scheduled-tasks)) run locally while the app is open and the computer is awake, or in the cloud with the computer off.
- **Projects** ([docs](https://code.claude.com/docs/en/claude-projects), public beta on Pro, Max, Ultra, Team, and Enterprise, rolling out gradually on Pro, Max, and Ultra): in one conversation Claude starts and tracks parallel threads, and an Overview pane shows which are ready for review or waiting on you.

With Projects, "Sideboard orchestrates and Claude does not" is not the split. The split is which agents you can put to work, and what a lead checks before something reaches you.

| | Claude Code desktop | Sideboard |
|-|---------------------|-----------|
| Agents | Claude Code | Claude Code, Codex, OpenCode, Grok Build, and the Copilot and Antigravity CLIs |
| Checkout | Your project folder, or a worktree per session | A worktree per workspace, which several chats can share |
| Who orchestrates | You, with Claude messaging your other sessions, or a Project where Claude starts and tracks threads | A lead agent plans, assigns, opens sub-orchestrators, and checks each result against the diff, CI, and the code |
| What reaches you | Session notifications, and in a Project an Overview of its threads | Needs you: the decisions, each with its reason, and Proof for UI changes |
| Where agents run | Your computer, Anthropic's cloud, or an SSH host | This Mac. Optional cloud preview in your own Fly account (Claude and Codex) |
| Phone | Claude app or claude.ai/code with your Claude account | Phone app paired to this Mac, one client for every harness |
| Desktop OS | macOS, Windows, Linux (beta) | macOS (Apple Silicon) |

Use Claude Code desktop when Claude is the agent you use and you want its diff, preview, and pull request loop in one app, work that keeps going in the cloud or over SSH, or Windows or Linux. Use Sideboard when you run more than one vendor's agent, or when you want a lead agent that checks every worker's result and brings you the decisions with Proof, on one board and one phone app.

## vs Codex, Claude Code Remote Control, and Claude Duet

Each of these reaches one vendor's harness.

Codex now lives in the ChatGPT desktop app, which the Codex app [merged into](https://learn.chatgpt.com/docs/whats-new) on July 9, 2026. Its [remote connections](https://learn.chatgpt.com/docs/remote-connections) let the ChatGPT mobile app (iOS and Android), or another Mac or Windows device where the feature is available, drive work on a Mac or Windows PC that is running the desktop app. That host can also open projects on an SSH host. Phone setup starts in the desktop app (`Settings → Connections → Control this Mac or PC`), not in the Codex CLI. Files, credentials, and tools come from the connected host or its SSH environment.

[Claude Code Remote Control](https://code.claude.com/docs/en/remote-control) connects the Claude app (iOS and Android) or claude.ai/code to a Claude Code session on your computer, started from the CLI, the desktop app, or VS Code. The session keeps running on the machine, so the filesystem and MCP servers stay there. The computer has to stay on, and the `claude` process has to keep running. It is Claude Code only.

[Claude Duet](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet) left research preview on December 10, 2026. It runs on iOS, Android, Mac, and the web for Pro, Max, Ultra, and Team plans (Team from December 17, 2026), and is not yet available in the EEA, the UK, or Switzerland. It can start a Claude Code session and message one running on your computer, and it asks before it messages a session. It is Claude Code only, through a Claude account.

Sideboard's lead orchestrates every harness on the Mac, and its phone app is one client for all of it: Needs you, Proof, and the diff, whichever agent did the work.

## vs “open Conductor” clones

Several OSS projects aim to recreate Conductor’s local board (worktrees + terminals + diffs). A board is where Sideboard starts, not what it is for:

1. **Agents orchestrate, you keep the picture** — a lead agent plans, assigns, opens sub-orchestrators, and checks every result. The board and org chart map it, and Needs you brings you only the decisions, with Proof attached
2. **Phone to the Mac** — pair from Settings → Remote and pick which desktop to open. Needs you, Proof, and the diff are there
3. **Handoff** — attach/adopt/Conductor import, not a closed session cage
4. **Surface split** — CLI (zero tokens) vs MCP (judgment) vs desktop (board)

## vs YAML workflow runners (e.g. Microsoft Conductor)

Those tools version **deterministic multi-agent pipelines** in YAML. Sideboard orchestrates **live coding sessions** in git worktrees. Related category name; different job.

Recurring *method* still belongs on disk — as a committed Claude Code skill (`.claude/skills/<name>/SKILL.md`), not a locked DAG. Sideboard `/name`, Claude Code, and `attach` load the same file. Exploratory fleet work stays a loop; fan-out that will repeat earns a skill. This repo’s method skill is [`/graph-engineering`](../.claude/skills/graph-engineering/SKILL.md). Sideboard also ships `/long-running` to every worktree agent (product skill). See [Process skills](../README.md#process-skills).

## Sources

Read 2026-11-22 unless noted.

- GitHub Agent HQ and mission control, October 28, 2025 (read 2026-12-12): [Introducing Agent HQ](https://github.blog/news-insights/product-news/welcome-home-agents/).
- Antigravity 2.0 desktop app (read 2026-12-12): [Antigravity overview](https://antigravity.google/docs/overview).
- Conductor joining Meta, November 4, 2026: [announcement](https://www.conductor.build/announcement), [TechCrunch](https://techcrunch.com/2026/11/04/meta-acquires-ai-coding-startup-conductor/).
- Conductor Cloud shutdown withdrawn, November 13, 2026: [changelog 0.94.2](https://www.conductor.build/changelog/0.94.2-conductor-is-back).
- Conductor iOS remote control of local workspaces, October 23, 2026: [changelog 0.92.0](https://www.conductor.build/changelog/0.92.0-remote-control), [Remote control](https://www.conductor.build/docs/reference/remote-control).
- Conductors, a long-running chat that runs your other agents, December 18, 2026 (read 2026-12-19): [changelog 0.107.0](https://www.conductor.build/changelog/0.107.0-introducing-conductors).
- Conductor remote control out of Experimental, December 17, 2026 (read 2026-12-19): [changelog 0.106.0](https://www.conductor.build/changelog/0.106.0-remote-control), [Remote control](https://www.conductor.build/docs/reference/remote-control).
- Orca orchestration CLI: [Orchestration](https://orca.dev/docs/cli/orchestration).
- Orca local, SSH, remote server, and the experimental Cloud VM (read 2026-12-13): [Ways to run](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/ways-to-run.mdx).
- Orca Needs you list on its phone Home, December 23, 2026 (read 2026-12-23): [release v1.4.320](https://github.com/stablyai/orca/releases/tag/v1.4.320).
- Paradev (formerly Superset) hosted MCP: [MCP server](https://docs.paradev.com/mcp-server).
- Codex on a connected computer (read 2026-12-24): [Remote connections](https://learn.chatgpt.com/docs/remote-connections).
- Claude Code Remote Control (read 2026-12-24): [Remote Control](https://code.claude.com/docs/en/remote-control).
- Claude Code desktop, the Code tab (read 2026-12-24): [Desktop application](https://code.claude.com/docs/en/desktop), [Claude Desktop on Linux](https://code.claude.com/docs/en/desktop-linux), [SSH sessions](https://code.claude.com/docs/en/desktop-ssh), [scheduled tasks](https://code.claude.com/docs/en/desktop-scheduled-tasks).
- Claude Code on mobile and Projects (read 2026-12-24): [Claude Code on mobile](https://code.claude.com/docs/en/mobile), [Projects](https://code.claude.com/docs/en/claude-projects).
- Codex app merged into the ChatGPT desktop app, July 9, 2026 (read 2026-12-24): [What's new](https://learn.chatgpt.com/docs/whats-new).
- Claude Duet out of research preview, December 10, 2026 (read 2026-12-10): [changelog](https://claude.com/changelog/claude-duet-out-of-research-preview), [Get started with Claude Duet](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet).
