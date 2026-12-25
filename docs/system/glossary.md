# Glossary

Product words follow [Conductor](https://www.conductor.build/docs/concepts/workspaces-and-branches) (project → workspace → chat/agent) and [Orca](https://www.onorca.dev/docs/model/worktrees) (isolated git checkout per task). Use these names in UI, MCP, CLI, and coordinator playbooks.

| Term | Means | Use for | Not for |
|------|--------|---------|---------|
| **Project** | Registered git repo | Settings → Projects, `list_projects`, `add_project`, `sideboard project` | An isolated checkout |
| **Workspace** | Isolated copy of a project for one task, issue, or PR | Home card, **New workspace**, `create_workspace`, `fork_workspace` | The registered repo |
| **Chat** | One conversation (transcript + session) | Nested tabs, `send_to_chat`, `list_chats`, `get_chat` | The checkout or the harness |
| **Agent** | CLI harness that runs a chat | Settings → Agents, **Add agent**, Claude / Codex / Cursor / OpenCode | The checkout or the conversation |
| **Orchestrator** | An orchestration chat that owns one goal; a **sub-orchestrator** is one another orchestrator created. Named "<title> orchestrator" in the org chart | Sidebar **Orchestration**, **Org chart**, `create_orchestrator`, `list_org` | A workspace |
| **Lead** | The person's standing orchestrator and the desktop's home. It acts for them and keeps a role and a memory. One per person on this Mac | Sidebar **Lead**, **Role & memory**, `lead_memory` | Any orchestrator named "Lead"; who the lead is lives in `lead-agent.json` |

## How they nest

```
Project (registered repo)
  └── Workspace (git worktree + branch + PR)
        └── Chat (persisted record; store type Thread)
              └── Agent (harness + session)
```

One project has many workspaces. One workspace has many chats (sibling tabs share files, Run, and git identity). One chat has exactly one agent session. **Orchestration** is a chat with no project workspace (synthetic home).

**No local or cloud kind (design, not built).** A workspace and a chat exist once. With a cloud host they are mirrored there, and the cloud runs them only while the Mac is offline ([self-hosted-cloud.md](self-hosted-cloud.md)). Do not name a workspace, chat, agent or orchestrator "local" or "cloud" as a type; say where it is running.

## What each is for

- **New workspace** when the work needs its own files or PR (ticket, PR, named branch, or a fork that must not share dirty files). A ticket/PR/named branch may have only one live workspace — `create_workspace` returns that checkout (`alreadyStarted`). Add another agent on it with `fork_chat`.
- **Add agent** / `fork_chat` when a second conversation should share the same files (review, second harness, provider switch). The desktop **+** (chat header and sidebar workspace row) opens the new chat on the Settings → Agents default (orchestrator default for an orchestration) with no picker; switch harness or model from the composer's agent chip. If Settings cannot be read, it creates nothing and shows an inline Retry. The defaults loaders reject rather than guess an agent or autonomy.
- **Agent** is *which CLI* runs the chat, not the name of the workspace.
- **Archive a workspace** (`archive_workspace`) when the checkout should leave Home. **Archive one agent** (`archive_chat`) when other agents should keep the files. `list_archive` is Settings → History. `search_chats` finds a phrase in stored messages, including archived chats. `restore_workspace` / `restore_chat` bring a checkout or one agent back.

## Git vs product

A workspace is implemented as a **git worktree**. Say “worktree” when talking about cwd isolation, `git worktree`, or folder nicknames. Humans click **workspace** (Conductor). Orca’s product word for the same unit is worktree — Sideboard prefers workspace in UI/MCP so “worktree” does not compete with chat.

Cowboy mode uses the project folder on the default branch (no extra worktree). Land is commit+push, not a PR.

## Remote

The **phone app** is how you reach this Mac away from the desk. Pair it from **Settings → Remote**, then pick that desktop in the app. One phone can hold several Macs. Message text crosses the relay. Agents, worktrees, repos, and secrets stay on the Mac.

Slack is collaboration, not the remote. **Settings → Collaboration** connects teams one at a time. Agents post as @Sideboard and read replies. The public page is `/slack/`. Do not describe Slack as how you reach this Mac.

## Do not say thread

**Thread** is leftover store/API vocabulary (`Thread` type, `parentThreadId`, `threads/` on disk, placeholder `thread/<team>` branches). It is not a product word. Deep links are `sideboard://chat/<id>` (legacy `sideboard://thread/<id>` still opens).

## MCP names

| Job | Tool |
|-----|------|
| List registered repos | `list_projects` |
| Register / unregister a repo | `add_project` / `remove_project` |
| Create isolated checkout + first chat | `create_workspace` |
| Create a sub-orchestrator that reports to this one | `create_orchestrator` (orchestration only) |
| Home Kanban (one card per workspace) | `list_board` |
| List / read chats | `list_chats` / `get_chat` |
| Steer a chat | `send_to_chat` |
| Every orchestrator (sub-orchestrators with reportsTo) and the workspaces it owns | `list_org` (orchestration only) |
| Tell another orchestrator something without starting its turn | `note_orchestrator` (orchestration only) |
| Wait for a turn | `wait_for_turn` / `get_turn_result` |
| Stop a chat | `stop_chat` |
| Browse Settings → History | `list_archive` |
| Find a chat by a phrase in its messages (live and archived) | `search_chats` |
| Archive / restore a workspace | `archive_workspace` / `restore_workspace` |
| Archive / restore one agent | `archive_chat` / `restore_chat` |
| New checkout + chat (copy transcript) | `fork_workspace` |
| New chat on the same workspace | `fork_chat` |
| This agent's orchestrator | `get_orchestrator` (worktree agents) |
| Parent orchestration chat | `parentChatId` (legacy `parentThreadId` still accepted) |
| Automation target | `chatId` or `chatId=self` (legacy `threadId` still accepted) |
