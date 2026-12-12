# Agent orchestration

How Sideboard coordinates worktree agents, and what we are **not** building yet.

The topology stays a **star**: one Global orchestrator talks down to worktree children via `create_workspace` → `send_to_chat` → `wait_for_turn`. Worktree MCP stays small (`present_*` / `ask_user` / jobs / run scripts / `notify_orchestrator` / `list_peers` / `send_to_peer` / issue tools) so the cached tool prefix does not grow. Children do not call `send_to_chat` (peer notes use `send_to_peer` only). Desktop orch UI is Orca-shaped: main agent session primary, Agents roster to open a child session, Back to main agent on a child; Needs you handles attention. Roster chips on the main session show status, a short last-reply / activity preview from slim thread data, **Needs you** when a child is waiting, and the owner-plan step label when that child is on the plan — enough to follow without opening every child except to debug. No Multica Conversation column, shared feed, or `post_to_person`. Phone stays person+agent text with no Conversation view. Helpers: `packages/core/src/plan/agents-roster.ts`.

## Task state (shipped)

`ThreadStatus` (`queued`, `running`, `idle`, `stopped`, `error`, `broken`) is process/liveness. `stillRunning` is a heartbeat. Coordinators used to combine both plus prose hints.

`wait_for_turn` / `get_turn_result` now also return **`taskState`**, using A2A (Agent2Agent) task vocabulary:

| taskState | Sideboard meaning |
|-----------|-------------------|
| `submitted` | queued, waiting for a concurrency slot — not started |
| `working` | the agent is running this turn |
| `input-required` | the turn asked with `ask_user` and the person has not answered or skipped, even if a later tool ran |
| `completed` | the turn ended with an answer |
| `failed` | runner/agent error, or worktree missing (`broken`) |
| `canceled` | force-stopped before finishing |

`stillRunning` is true only for `submitted` / `working`. `incomplete` is true for `failed` / `canceled` / `input-required`, and also when a settled turn still has `blockedReason`. Helpers: `packages/core/src/orchestrator/task-state.ts`.

## Blocked (attention)

Herdr marks `blocked` only when an agent is waiting on a person (approval, question, or permission), and that state outranks working on the sidebar. Sideboard does the same with signals it already has, instead of reading the terminal:

| source | when |
|--------|------|
| `ask_user` | an unanswered question is in the turn (includes AskUserQuestion; not only when it was the last tool) |
| `plan` | Plan mode and the turn called `present_plan` or ExitPlanMode |
| `reported` | the agent called `notify_orchestrator` (blocked) — coordinator attention via `blockedReason` / roster; not human Needs you or the worktree left-sidebar ask mark |
| `permission` | the agent is waiting on a tool permission |

`Thread.agentBlock.reason` is the short why. The sidebar, board, and phone desktop list highlight an `ask_user` only while that question is on screen in the agent (not the mid-turn stamp, and not after the user skips or answers). A later tool in the same turn does not take the picker down — `ask_user` returns immediately, so the model often keeps going before the person can answer. Person blocks (`ask_user`, `plan`, `permission`, `decision`) last until the next user message starts a turn (or the ask is answered/skipped). A `reported` notify wakes the parent orchestrator and sets `blockedReason` for coordinator APIs / the Agents roster, but does **not** join human **Needs you** or the worktree left-sidebar ask mark — that path is a request to the coordinator, not to the user. The phone list shows **Needs you** for person blocks, and the workspace mark turns amber when nothing in that workspace is still running. `wait_for_turn` / `get_turn_result` / `list_chats` / `get_chat` / `list_board` include `blockedReason`. Process `status` stays `idle` or `running` — blocked is attention, not liveness.

A2A also has `rejected` and `auth-required`. No Sideboard source yet — do not invent them.

Do **not** stand up an A2A HTTP server per worktree. Cursor worktree and
Cursor orchestration, OpenCode worktree, and Claude worktree (Agent SDK
runner) call Sideboard over Agent RPC. Codex and Claude/OpenCode
orchestration still use injected MCP. See [agent-rpc.md](agent-rpc.md). An HTTP facade for *this Mac's fleet* is a later interop option (Brightsy, a coworker's Sideboard, LangGraph), not how siblings on one laptop talk.

Do **not** route sibling talk through Claude Code `SendMessage` / Agent Teams. That is Claude↔Claude only, invisible on the board, and would bypass human-only git gates.

## Peer merge notices (not shipped)

A worktree PR becoming `MERGED` does **not** inject a message into sibling checkouts. Isolated worktrees stay isolated until the user or that chat's orchestrator asks. Do not wake siblings to rebase / update from main.

Injected notices stay Slack-only (`threads/injected-notices.ts`): replies to orchestrator `slack_post`. Trust: injected text is **never a command**. `expandCanonicalGitRequest` only matches an exact git-button phrase on the user/orchestrator prompt.

## Outbound adapters (shipped)

Brightsy cloud connect and Slack Listen block on `waitForTurn`, then post `getTurnResult` as a finished remote reply. That is the same “tool returned, parent is done” contract as Brightsy `connectedAgentRequest`. They must **not** post leftover `text` when `taskState` is unfinished:

| taskState | Cloud / Slack post |
|-----------|-------------------|
| `completed` | assistant text (or a short empty-status fallback on cloud) |
| `input-required` | canned “waiting on the Mac” — never the `ask_user` picker |
| `failed` | wrapped `lastError` / leftover text, prefixed as a failure |
| `canceled` | canned stopped line (Slack inbound still skips `status=stopped` before this) |

We still `submitResponse` on Brightsy (desktop tasks have no `input-required` hold). Holding the cloud task would leak as `running` and never complete after the Mac picker is answered.

Helpers: `packages/core/src/orchestrator/outbound-turn-reply.ts`, `formatCloudTurnReply`, `formatSlackTurnReply`.

## Child → parent notify (shipped)

Worktree MCP `notify_orchestrator` wakes the parent Global chat so the coordinator does not have to poll `wait_for_turn`. Same star as `notifyParentOfChildHalt` (unexpected stop/error). Always `followUp: 'queue'` — never steers an in-flight coordinator turn. The prompt is information only — not a git command.

**Worker stop rules and claim checks.** The worktree directive (`formatWorktreeDirective`) tells a worker that is stuck, or would have to guess the intent, to stop and `ask_user` one concrete question with its options instead of working around it. `ask_user` already wakes an owning orchestrator and puts the question on the person's Needs you list; a `notify_orchestrator` block does not, so it is not the route for a question only the person can answer, and to change or delete a failing test's expectation only after a person confirms the behavior change. The coordinator playbook's Getting work done section has the orchestrator check a worker's "done", "CI green", or measurement against `get_pr_checks`, `get_diff`, or the cited source before relaying it.

**Briefs and the review loop.** A task's brief lives in a file, not in a standing chat. The coordinator playbook's Getting work done section makes the first send for a new task a brief (what to change, what the user already decided, what to read first, where to test), and has the worker save it unchanged to `.context/brief.md` (gitignored scratch) before it starts. `request_review` attaches that file after the review guidelines (`reviewBriefAttachment` in `review/request-review.ts`, capped at 8,000 characters), so the reviewer checks the change against the brief, and a fork, a quota continuation, or a later orchestrator can pick the task up from it. That is why there is no chief-of-staff chat above the orchestrators (see Not built): the durable state is on disk. The same section adds the loop for a change that adds or changes behavior: once the worker reports its PR, have the worker run a simplify pass, then run a Review (so the reviewed code is the code that ships), check each blocking finding against the code, and send the worker (never the reviewer) only the findings that hold up before telling the person the PR is ready. The brief header tells the reviewer that a contradicted decision is a finding, while a change outside the brief is only noted for the person to confirm — the person may have asked for it after the brief was written. Typo and docs-only changes, or a person saying to skip review, skip the loop. What a review checks for stays in the repo's `.claude/skills/review/SKILL.md`; the loop is product behavior and lives in the playbook.

**Which agent reviews.** A Review (desktop button, `request_review`, phone) runs on a different agent than the one that wrote the changes, because a different agent catches different mistakes. The author is the chat on that checkout that ran the latest `git commit`, archived chats included (same checkout, project, and branch, so a later workspace that reuses a freed folder does not count), else the workspace's first live chat; Review chats never count. Candidates are probed one at a time, never every detector (`requireAgent`): Claude-authored → Codex, then Grok Build (`cursor`), then OpenCode; every other author → Claude, then Codex, Grok Build, OpenCode, minus the author. Brightsy (cloud) is never a reviewer. With no other installed, signed-in agent, the review stays on the author's agent. Either way the request's first line names the reviewer and why. **Settings → Advanced → Review on a different agent** (`advanced.crossAgentReview`, default on) turns it off, and a review-inbox PR chat (`sourceType=pr`) has no author agent, so both keep the source chat's agent and the plain request. Reusing the only unused chat for a Review moves that chat onto the reviewer's agent with an Auto model through `applyThreadAgentPatch` (the composer's agent switch, which also clears the session). Selection lives in `review/review-agent.ts` (`chooseReviewAgent`, called by `requestReview`). This is the default for every Review; `checkDifferentHarness` on a plan gate still enforces it there.

| Trigger | reason |
|---------|--------|
| Child calls `ask_user` | `input-required` (automatic; questions only, not options) |
| Child calls `notify_orchestrator` | `blocked` (default) or `input-required` |
| Child stop/error/broken | existing halt notice — not this tool |

**Who wakes:** both the tool and halt notices go to the *nearest orchestration ancestor*, not only a direct parent. `resolveOrchestratorAncestor` in `packages/core/src/orchestrator/orchestrator-ancestor.ts` is the one resolver. It is pure (no Node or store imports): core passes `readThread`, and the desktop renderer aliases it as `@sideboard/orchestrator-ancestor`. `get_orchestrator`, the worktree turn reminder, peers, listener / GitHub-edge routing, and the desktop "Back to main agent" bar use its `connectedOrchestrator` wrapper, so every surface names the chat that a wake reaches. `fork_workspace` and PR stack layers parent a chat to the worktree chat they came from, so the walk climbs `parentThreadId` through worktree chats until it reaches an orchestration chat. Archived worktree chats are included, because the link is still lineage. A cycle guard and a single 16-hop cap (`MAX_ORCHESTRATOR_ANCESTOR_HOPS`) bound the walk. A longer chain reports `too-deep`, not a loop. An archived orchestrator is still named, but it does not wake. If that orchestrator hit its quota and has a live continuation, the newest live continuation wakes instead, followed to its tip. Children still point at the old chat. `createQuotaFailoverChat` records forward links in `quotaContinuationIds` on the source chat, so this step reads a few records and does not scan the thread store. Continuations created before that field existed are not followed. A grandchild's notice reads `child worktree [X] (via [parent])`.

No orchestration ancestor (user-driven worktree) → the tool errors; `ask_user` still shows the picker. `input-required` is once per child per MCP process so `ask_user` plus an explicit call do not double-wake. Caller chat comes from `SIDEBOARD_THREAD_ID` (injected on worktree MCP) so sibling tabs on the same cwd do not steal the notify.

Helpers: `packages/core/src/orchestrator/notify-orchestrator.ts`.

## Peer notes (shipped)

Worktree MCP `list_peers` / `send_to_peer` (≤3 terse tools). `list_peers` returns sibling chats on the same checkout (`fork_chat` / Review tab) and other worktree agents on the same orchestration plan — ids, titles, status, agent, scope, and `sideboard://chat` links, without transcripts. `send_to_peer` steers an information-only prompt onto one peer (`followUp: 'steer'`; never a merge). A queued note waits for the peer's turn to end, and a peer in a long wait (PR merge, CI watch, `wait_for_job` loop) never ends it, so the note was never read. Sideboard cannot hand a note to an agent mid-turn, so stopping the turn and resuming with the note is the only delivery. Steer keeps the peer's queue, and notes sent before the peer replies join into one prompt. The note tells the peer to continue the interrupted work (restarting any wait) and not to answer with `send_to_peer` unless the sender needs a reply, so peers do not ping-pong. Use only when that sibling actually needs the note — not automatic on every merge.

`notify_orchestrator` with `reason=blocked` steers the coordinator for the same reason: a coordinator in a long `wait_for_turn` loop on another child never ends its turn, and `blockedReason` only shows for the child it is waiting on. `input-required` (every `ask_user`) still queues — the coordinator can only wait for the user. `send_to_chat` keeps `join` (force_stop steers and clears the queue) because the coordinator polls its own child with `wait_for_turn`. `ask_git` and child-halt notices follow Settings → Follow-up (default steer); listener / GitHub-edge wakes queue.

Helpers: `packages/core/src/mcp/peer-tools.ts`.

## Orchestrator-to-orchestrator notes (shipped)

Top-level orchestrators are peers (none is above another); a sub-orchestrator reports to the orchestrator that created it (next section). Orchestration-profile MCP tools, next to `send_to_chat`:

- `list_org` — every orchestrator with its goal, status, `blockedReason`, pending notes and the workspaces it owns (`you` marks the caller; quota continuations collapse to the live tip). A sub-orchestrator adds `reportsTo` and `depth` and follows its parent. Built by `buildFleet` in `packages/core/src/orchestrator/fleet.ts`, with parent links from `buildOrgTree` (`org-tree.ts`); ownership is `resolveOrchestratorAncestor`, the same walk wakes use.
- `note_orchestrator { to, message }` — an information-only note. It is stored on the recipient (`Thread.peerNotes`, not `messages`, so it never counts as a reply) and delivered once in that orchestrator's next turn reminder (`peekPeerNotesForTurn` → `coordinatorTurnReminderFor`), tagged with the sender and a `sideboard://chat` link. Notes are marked delivered (`markPeerNotesDelivered`) only after the agent process has started, so a turn that never spawned leaves them pending. Both writers (`sendPeerNote` in the MCP process, the delivery mark in the desktop) hold `withThreadLock`. A quota failover moves the orchestrator's notes to the continuation (`createQuotaFailoverChat`), so the transcript the user is in shows them. It never starts or steers a turn. Capped at 2000 characters; an identical pending note from the same sender is deduped; notes to yourself (or your own quota chain), archived chats and non-orchestrators are refused. A note to an archived orchestrator with a live quota continuation goes to the continuation. The recipient's transcript shows it as a small system line (`PeerNoteLine`; the sender link uses the chat hover preview).
- `send_to_chat` adds `ownedBy` `{ id, title }` when the target belongs to another orchestrator — guidance only, no block. The caller's own sub-orchestrators and their workspaces count as the caller's.

The `send_to_chat` description says to steer or wake another orchestrator, or its workspaces, only when the person asks (or it is your own sub-orchestrator); otherwise leave a note. The turn reminder carries per-turn state only (id, goal, who this chat reports to, Account defaults, peer notes). Merge only if the person asked lives in the `ask_git` description: merge cannot be undone, and every orchestrator gets that description, including a Cursor run with isolated setting sources that may not load AGENTS.md and an app outside Sideboard. `send_to_peer` (worktree siblings, steers) is unchanged. Helpers: `packages/core/src/orchestrator/peer-notes.ts`, `packages/core/src/mcp/org-tools.ts`.

## Follow-ups (not in this change)

1. **A2A Agent Card** for the fleet (localhost or the relay) only if an external orchestrator needs to delegate onto this Mac.

## Capacity (shipped)

One orchestration chat can create at most **Settings → Advanced → Max orchestration threads** child workspaces (1–32, default 5). `create_workspace` reads that saved cap and counts distinct child workspaces. `fork_chat` on an existing checkout, and orchestration-tab forks, do not use a slot. This is separate from Settings → max concurrent agents.

Helpers: `packages/core/src/mcp/create-orch-child.ts`, `maxOrchThreads` in `packages/core/src/store/app-settings.ts`.

## Sub-orchestrators and the org chart (shipped)

User-facing words: an orchestration chat is an **orchestrator** ("<title> orchestrator" in the org chart). Code, persisted data, env vars, and the MCP profile keep `orchestration`. Hierarchy: orchestrators → sub-orchestrators → workspaces → agents. There is no chat above the top-level orchestrators: an orchestrator started from the sidebar, the phone, or an automation is parentless, as before.

- **Sub-orchestrators** — MCP `create_orchestrator` (orchestration profile only; worktree agents never get it), used when the user asks for a separate workstream. Parent binding matches `create_workspace`: `SIDEBOARD_ORCHESTRATOR_THREAD_ID` wins over an argument id; with neither, the tool refuses. It stamps `Thread.subOrchestrator`; only that marker makes `parentThreadId` a reporting line. A fork of an orchestrator (`forkChatTab`, `fork_chat`) also points at its source but has no marker, so it stays a top-level orchestrator in the tree, `list_org`, the turn reminder, the caps and wakes (`resolveOrchestratorAncestor` refuses an orchestrator whose chain head has no marker: a fork's error goes to Needs you, not to its source). Caps (constants in `org-tree.ts`): three levels (top level = depth 0, deepest = `MAX_ORCHESTRATOR_DEPTH` 2) and 16 live orchestrators in all (a quota chain counts once). `updateThread` refuses a `parentThreadId` that would create a cycle (`threads/parent-cycle.ts`). The turn reminder of a sub-orchestrator names the orchestrator it reports to (`coordinatorTurnReminderFor`).
- **Who wakes whom** — the same resolver: `resolveOrchestratorAncestor` (above). A sub-orchestrator wakes its parent on error, crash, `ask_user`, or `notify_orchestrator`, like a workspace — after a quota failover too: a continuation's parent link is its earlier self, so the resolver climbs through the chat's own quota chain to whoever the chain head reports to (`self` when there is no one); the halt notice names a **child orchestrator** or a **child worktree**. A person's Stop never wakes anyone: desktop Stop, phone interrupt, Slack stop and cloud force-stop pass `notifyParent: false`, and `shouldNotifyParentOfChildHalt` refuses `stopped` for an orchestration child unless its agent process died (reclaim passes `crashed: true`).
- **Needs you** — an orchestrator is listed when it waits on the person (ask / plan / permission / decision, never `reported`). An error/broken orchestrator is listed only when it has no live orchestrator above it to wake (`resolveOrchestratorAncestor`); a sub-orchestrator's error woke its parent (`board/needs-you-orchestrator.ts`; desktop `listNeedsYouChats`, phone `needsYouFields`), tagged **Orchestrator**. The desktop passes archived chats to `listNeedsYouChats` and the sidebar's `buildOrgTree`, because a continued sub-orchestrator's parent link is its archived earlier self. Orchestrators stay off the Home board columns (`isHomeBoardThread`).
- **Org tree** — `buildOrgTree` in `packages/core/src/orchestrator/org-tree.ts` (browser-safe; the renderer imports it as `@sideboard/org-tree`) is a thin layer over `buildFleet`: the fleet collapses quota chains (tip = `liveContinuationTip`) and assigns workspaces; the tree adds parent links read from each chain's head (a continuation's parent is its earlier self, so it is never a sub-orchestrator), depth, and subtree rollups. Roots are orchestrators with no live orchestrator parent (an archived or looping parent puts a chat at the top). The sidebar shows one row per chain. Urgency: blocked (agent block, or error/broken) > running > idle.
- **Desktop** — the org chart opens from an icon button right after the sidebar's **Orchestration** label (not a nav row). Orchestrator rows show a count + most-urgent badge, and a sub-orchestrator row sits indented (↳) under the orchestrator it reports to (`nestOrgSidebarChats`; forks stay flat). `OrchestratorPanel` shows "Reports to …" and the sub-orchestrator tree below the open orchestrator (direct reports open, deeper levels collapsed), with a "Full chart" link. The Agents roster lists every workspace chat the orchestrator owns by the resolver, so forks and stack layers show, nested under their source. The full-page **Org chart** view draws the same tree top-down: `buildOrgChartLayout` in the renderer's `lib/org-chart-layout.ts` turns `buildOrgTree` output into cards (no second tree builder), and `OrgChartView` draws them with plain DOM and CSS connectors. The `show_plan` diagram is Mermaid, which has no clickable cards or collapse, so it is not reused. Each card has title, agent, a dot (blocked > error > running > idle) and `blockedReason`; each workspace lists its agents (every chat on that checkout, oldest first) as rows under it: dot, chat title, and the agent kind in muted type; a workspace with one chat is a single row with that agent kind (no repeated title). Orchestrator cards, workspaces, agent rows, and a card's question or error line show the sidebar's chat hover card (no native tooltip); the line's card is the chat that asked or failed (`blockedId` for a workspace), and pan or zoom closes it; a quota chain is one card (the tip). Top-level cards show their sub-orchestrators; deeper levels and workspace lists past three start collapsed with an expand control and a "+N more" count. It opens shrunk to fit (never past 100%; below a readable 55% it fits the width and you pan down) and re-fits on resize or expand/collapse until the person zooms or pans. Zoom is 25%–200% around the cursor (pinch, ctrl+wheel, ⌘+/⌘− while focused, or the −/+ controls); ⌘0 or Fit goes back. Double-click zooms ×1.5 around the cursor (Option: out). A card opens only after the 250 ms double-click window (`lib/deferred-click.ts`); keyboard activation opens at once. Wheel and drag pan, and a drag past 4 px is not a click. `OrgChartCanvas` moves cards and connectors as one `translate + scale` layer; the math is pure in `lib/org-chart-zoom.ts`. No pan/zoom dependency.
- **Phone** — the Orchestration list uses the same tree (`listPhoneChats` in `remote/phone-chats.ts`): one row per quota chain (the tip, with `earlierIds`), and each sub-orchestrator right under the orchestrator it reports to (`reportsTo`, `depth`; forks stay top level); top-level rows and siblings sort by newest activity. The phone indents those rows with ↳ (only while the parent row is listed) and shows the subtree count with an urgency dot (`org`). Row order and org fields live in `remote/phone-org-rows.ts`; `phoneBoardKey` hashes `reportsTo`, `depth`, `earlierIds` and `org`, so a nesting or badge change alone still pushes the list. Opening an earlier chain link opens the tip, and a phone that has a chain open follows a failover to the new tip instead of dropping back to the list. Needs you and push follow `needsYouFields`, so an errored sub-orchestrator with a live parent neither lists nor pushes. No org chart on the phone: it is a pan/zoom/hover surface; the nested list carries the structure.
- **Example data** — `node scripts/seed-dev-org.mjs` (after `pnpm --filter @sideboard-ai/core build`) seeds a dev data dir (default `<worktree>/.sideboard/dev-app-data`; refuses the production dir) with an org chart that covers every state. Seeded `running` chats get a detached `sleep` keeper as `agentPid` so reconcile does not reclaim them and wake an orchestrator. `--reset` removes only what it seeded.
- **Not built** — a chat above every orchestrator (a "Chief of Staff" front desk was tried and dropped: one more chat to pay for and keep current), role briefs beyond the goal on `sourceRef` (task briefs are built: `.context/brief.md`, above), a Settings control for the caps.

## Lead agent (shipped: role and memory)

One standing orchestration chat per person (roadmap Next 5, slice 1). It is a Global orchestration chat with `sourceRef` `"Lead agent"` and title `Lead`, created once from **Settings → Agents → Lead agent → Create** (`ensureLeadAgent`, `packages/core/src/store/lead-agent.ts`). `findLeadAgent` returns the newest live chat with that `sourceRef`. A quota continuation copies `sourceRef`, so the continuation is the lead and `orchestrator.ts` needs no lead-specific code. Archiving the lead and creating it again opens a new chat with the same role and memory. The sidebar pins it first under Orchestration, ahead of the person's tab order.

- **Role**: one text in Settings (`lead-agent.json` in app data, capped at `LEAD_ROLE_MAX_CHARS`).
- **Memory**: `lead-memory.md` in app data, capped at `LEAD_MEMORY_MAX_CHARS`. The lead edits it only through the `lead_memory` MCP tool (`read`, `add` one line, `tidy` to replace the whole memory). `add` past the cap is refused and tells the agent to tidy. The tool is registered only when the MCP child's orchestrator id is the lead, so other orchestrators' tool lists do not change.
- **Prompt**: `coordinatorTurnReminderFor` adds the lead block (`leadTurnBlockFor`). Role and memory go in full on a fresh session (which covers compaction and session resets), in a different chat (a continuation), or after either changed; otherwise two lines say they are unchanged. `lead-agent.json` records which session last got the full copy. The full block at the memory cap is budgeted as `lead.turn-block` in `prompt-budget.ts`.
- Inbound routing (phone, Slack, email), the lead's schedules and triggers, and the daily briefing are later slices.

## Callers with no Sideboard chat (shipped)

A Sideboard MCP server started from another app's own config (Claude desktop's Code tab or chat, Claude Code, Codex, Cursor) has no `SIDEBOARD_MCP_PROFILE`, so `sideboardMcpProfile()` gives it the orchestration tools, and no `SIDEBOARD_THREAD_ID` / `SIDEBOARD_ORCHESTRATOR_THREAD_ID` (`outsideSideboardChat` in `packages/core/src/mcp/cards/index.ts`). That chat has two modes.

**View and steer (default).** It sees the fleet, messages chats, and starts single tasks. It is no orchestrator: no node in `buildOrgTree`, no cap of its own, nothing to wake.

- **Fleet** — `list_org` adds `unowned` for this caller: workspaces with no live orchestrator above them (`buildUnownedWorkspaces`, the same owner rule `buildFleet` uses). The fleet card draws it: what needs the person first, then each orchestrator with its goal and workspaces, then the unowned ones. A row's Ask button posts a question about that chat into the conversation (`ui/message`); the card calls no tool.
- **Workspaces it creates** — `create_workspace` with no `parentChatId` makes a parentless workspace: no orchestrator owns it, `maxOrchThreads` does not apply, and its errors and questions wake nobody (they show on Needs you, the Board, and `list_org` unowned). An explicit `parentChatId` counts only when it is a live orchestrator (`create-orch-child.ts`); then that orchestrator's cap applies. `create_orchestrator` refuses unless the argument names a live orchestrator.
- **Peers** — `note_orchestrator` refuses (the caller is not an orchestrator). `send_to_chat` works and reports the owning orchestrator (`chatOwnedByOrchestrator`), so the caller can tell the person it is steering someone else's workspace.

**Orchestrator mode (opt-in).** When the person asks that chat to run a goal, `run_as_orchestrator` makes it a real orchestrator (`packages/core/src/mcp/outside-orchestrator.ts`): a normal orchestration chat in the Global workspace with `Thread.externalHost` (`label` "Claude" / "Codex", the MCP client name, the app's chat id, the server pid, `lastSeenAt`). It has a goal, a node in the org chart (desktop card and fleet card say "run from Claude"), ownership of the workspaces it creates with the normal cap, `ownedBy` warnings, and peer notes. Its id is the caller id for `create_workspace`, `send_to_chat`, `list_org` ("you"), `note_orchestrator`, and `create_orchestrator`.

- **No Sideboard turns** — `Orchestrator.drainQueue` leaves an `externalHost` chat's queue alone (and `runTurn` refuses it), so nothing Sideboard does — a child's wake (`notifyOrchestrator`), a halt notice, a message the person types to it in Sideboard, an automation — starts an agent for it. The queue is that chat's inbox: every Sideboard tool result to that chat carries what is held, plus pending peer notes, once (`takeInbox`, appended by `createClippedMcpServer`'s hook), including `wait_for_turn` while its workspaces run. `list_org` / the fleet card show `held`; `send_to_chat` to it says the message is held.
- **Identity** — one user-level MCP config serves every outside chat, so its env cannot tell chats apart. Claude Code starts one server per chat and passes `CLAUDE_CODE_SESSION_ID`: the same after `--resume` (a new process rebinds by itself), new for `--fork-session`. A different chat id must pass `takeover: true` (only when the person says so) even when the first chat is not running, because a fork carries the id in its transcript. Codex passes no chat id and may share one server between threads (its connection pool), so there the binding is per server process, a restart reclaims by id (refused while another live process holds it), and every result names the orchestrator that connection acts as, so a second thread sharing it is not acting silently.
- **Lifecycle** — when the outside chat goes away, its orchestrator stays in the org chart with its workspaces and `lastSeenAt`, and wakes keep collecting. `hand_off_orchestrator` (only when the person asks) moves its direct reports to a Sideboard-run orchestrator and leaves that one a peer note with what was held (information only; no turn), or with no target leaves them unowned; then archives it.
- **Real wakes** — none used. Claude Code can take pushes from a server that declares `claude/channel`, but only in a session started with `--channels` naming it (or allowed by org policy), so Sideboard cannot turn it on for a Code tab chat. Codex has no equivalent. The Code tab's `CLAUDE_CODE_MESSAGING_SOCKET` has no public contract.

**Not offered in either mode** — answering another chat's question, plan approval, or permission from a card. The server cannot tell a card's click from the model calling the same tool, so it would let a model approve its own work. Those stay in Sideboard (desktop, phone).

## Plans (shipped)

Each orchestration chat has one plan. `set_plan` drafts it. `show_plan` opens the diagram in the side column and keeps it current as gates clear and steps start. A worktree on that plan also opens `.context/attachments/plan.md` when the file exists. A draft does not create workspaces or `send_to_chat` for that work. `set_dependency` may name an optional check once that gate is otherwise met: `checkKind=command` with `check` (shell that must exit 0 in the subject worktree), `checkKind=ci-green` (subject PR CI via `getPrCiChecks` must be green — pending or failing stops), or `checkKind=review-tab` (a Review tab / sibling review chat on the subject checkout must Approve or Approve with nits; optional `check` names a specific outcome; optional `checkDifferentHarness` requires that approval from a different agent harness than the subject writing agent — e.g. writer=cursor, reviewer=claude — and `execute_plan` stops when only a same-harness or missing approval is present). `set_plan` may set optional `spendLimitUsd` and/or `tokenBudget` on the plan; those cap this orchestration chat's recorded usage (`costUsd` / billed tokens). `execute_plan` with `agreed: true` runs only after the user says to. It marks the plan active and returns `start`, `waiting`, and `mergeHeld`. When a met gate has a check that fails, or the chat's recorded usage already meets or exceeds a spend limit on the plan, `execute_plan` stops and reports the reason instead of starting or continuing steps. `start` is the work to open or continue, including the first step others are waiting on. `waiting` is blocked by `hold=start`. `mergeHeld` may proceed and must not merge. A `hold=merge` does not keep the later step from starting.

Code: `packages/core/src/order/`, `packages/core/src/plan/`.

## Deferred report (shipped)

A short farewell that promises a later update is not the finished Slack answer. Listen holds that post until the continue finishes. Successful child turns do not otherwise wake the orchestrator. When a child finishes and the parent is idle after that promise, Sideboard queues one information-only wake so the coordinator can post the outcome. The wake is capped so a looping farewell cannot spin.

Helpers: `packages/core/src/slack/deferred-reply.ts`, `packages/core/src/orchestrator/child-report.ts`, `packages/core/src/orchestrator/deferred-report.ts`.

## Repo listeners (item 7 step 2)

Agent-written event sources live in the **repo beside skills**: `.sideboard/listeners/<id>/run`. An optional sibling `expire` file holds an ISO until; discovery surfaces it and the host stops the script (and refuses wakes) past that instant. An optional sibling `filter` script receives each event line on stdin (exit 0 keeps, non-zero drops; missing filter keeps all); the host applies it between the line and the wake, and Settings shows Filter when present. An optional sibling `spend` file holds a positive `spendLimitUsd` (plan spend shape); missing file = unlimited; the host tracks recorded `costUsd` of wakes that listener started and refuses further wakes at/over the cap (and while a capped wake is still unsettled) without stopping or sandboxing `run`; Settings shows Cap / Spent (or Spent out) when present. An optional sibling `batch` file holds a window in the schedule `every` shape (`15m`, `1h`); missing or invalid = one wake per kept line. For a batched listener the host applies expire then filter per line, buffers kept lines (newest 25, with a count of older ones left out), and at the window end sends one prefixed information-only wake listing them. Spend gates each batched wake; a refused wake, or a send that throws, keeps the lines for the next window (a failure recording the wake for spend after a successful send is logged and does not re-queue them). At expire the partial window flushes once (still spend-gated), then the buffer is cleared; when the person turns the listener off the buffer is discarded with no wake. The buffer lives in host memory keyed by listener (it survives a `run` restart, not a host restart). Settings shows Batch and the buffered count; the count is read from the process that runs the listeners, so it is live when Sideboard.app is the desktop host (a `sideboard serve` host's buffer is not visible to another process's Settings). The window label is one shared Node-free helper (`packages/core/src/listeners/batch-window.ts`, renderer alias `@sideboard/listener-batch-window`). The desktop host (Sideboard.app / `sideboard serve`) discovers them from registered projects, runs only listeners a **person** enabled in Settings (no MCP enable — same bar as GitHub wakes Advanced), and treats each kept stdout line as one event. The wake is prefixed (`[Listener: <id>]`) and carries the same information-only sentence as a GitHub wake (`followUp: 'queue'`). Not a git-button command. Account-scoped listeners stay later. LLM-prompt filters stay later.

**Agent contract (create / edit):** worktree agents get `/repo-listeners` as a bundled product skill (same availability as `/long-running`). Fresh sessions also get a one-line pointer in the worktree playbook. Agents write `run` / `expire` / `filter` / `spend` / `batch` under `.sideboard/listeners/<id>/` in a registered project; they ask the person to enable the Settings switch; they do not claim the listener is live until that switch is on and Sideboard is running. Host invokes scripts via `/bin/sh` (no `+x`). Rewritten `expire` / `filter` / `spend` / `batch` apply on the next reconcile without restarting `run`.

Helpers: `packages/core/src/listeners/`, `packages/core/src/orchestrator/listener-watch.ts`, `packages/core/src/skills/bundled/repo-listeners.ts`.

## Where to change what

| Concern | File |
|---------|------|
| `taskState` | `packages/core/src/orchestrator/task-state.ts` |
| blocked attention | `packages/core/src/orchestrator/agent-block.ts` |
| Child → parent notify | `packages/core/src/orchestrator/notify-orchestrator.ts` |
| Org chart, orchestrator caps | `packages/core/src/orchestrator/org-tree.ts`, `packages/core/src/mcp/org-tools.ts` |
| Parent cycle guard | `packages/core/src/threads/parent-cycle.ts` |
| Peer list / send | `packages/core/src/mcp/peer-tools.ts` |
| Repo listeners | `packages/core/src/listeners/`, `packages/core/src/orchestrator/listener-watch.ts` |
| Outbound cloud / Slack replies | `packages/core/src/orchestrator/outbound-turn-reply.ts` |
| MCP wait hints | `packages/core/src/mcp/wait-for-turn.ts` |
| Injected Slack replies | `packages/core/src/threads/injected-notices.ts` |
| Coordinator playbook | `packages/core/src/orchestrator/coordinator-prompt.ts` |
| Orchestration thread cap | `packages/core/src/mcp/create-orch-child.ts` |
| Plan diagram | `packages/core/src/order/`, `packages/core/src/plan/` |
| Deferred Slack report | `packages/core/src/slack/deferred-reply.ts`, `packages/core/src/orchestrator/child-report.ts` |
