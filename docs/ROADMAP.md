# Sideboard roadmap

Reset on 2026-12-11. The owner asked for a fresh review of Sideboard as a cutting-edge agent development environment (ADE), ignoring earlier decisions. The test for every line is one question: does it make Sideboard better for the person using it? Being unique is not a goal. "A peer already does that" is never a reason to skip a change, and "only Sideboard does it" is never a reason to keep one.

The review read the code, 30 days of this Mac's chat history (`sideboard history signals`), and peer releases dated through 2026-12-11: Orca, Conductor, T3 Code, Claude Duet, GitKraken Kepler, Impeccable Loop, Emdash, Paradev, and Grok Build. Peer-by-peer notes are in [COMPARE.md](COMPARE.md).

Item numbers continue from the old roadmap (1–12) so queue rows and logs that name them stay readable. The old items are listed under [Shipped](#shipped). Old item numbers are retired.

Limits on the evidence:

- **No usage data.** Sideboard has no product telemetry. Item 13 is the first fix: measure turns before ranking more work by guesswork.
- **One person's history.** The chat-history signals come from this Mac only.

## Where Sideboard stands

| Feature | Best in class today | Sideboard |
|-|-|-|
| An agent that runs other agents | Sideboard. Orca orchestration CLI (experimental), Grok Build Projects API (beta), Kepler Orchestrator Sessions | Leads: plans with CI / review / spend gates, sub-orchestrators, org chart, one board across harnesses |
| MCP App cards | Sideboard, for every local agent on desktop and phone | Leads |
| Process memory | Sideboard repo skills every harness loads. Orca bot memory with scheduled tidy-up | Leads on shared skills; no per-agent memory |
| Worktrees, setup scripts | Conductor | Parity (imports Conductor config) |
| Diff review and PRs | Conductor live PR status, Orca Git graph, Kepler per-agent diffs | Parity |
| Search past chats | Orca, Conductor `run_sql` | Parity (`search_chats`, History) |
| Usage limits | Orca account switching, mid-chat agent switch | Parity (account or agent failover) |
| Needs you | Impeccable Loop: cards, draw on a screenshot, Touch ID approve. Orca Activity inbox | Partial: screenshots on the row; no markup, no batch approve |
| Phone | Orca: App Store + Android, multi-computer, files, connectors. T3 Code: voice. Claude Duet: proactive | Partial: iOS TestFlight, E2E, push, several Macs, dictation |
| Event triggers | Orca Bots: Slack, GitHub, Linear, Gmail, Calendar, webhooks, cloud-held while asleep | Partial: schedules, tickets, GitHub wakes, Slack, repo listeners |
| Visual feedback on the app | Orca embedded browser, grab-mode and image annotations | Partial: URL preview, computer use, screenshots |
| Laptop closed | T3 Code linked environments, Orca SSH / VPS / WSL, Codex / Claude / Conductor clouds | Missing: this Mac only |
| Multi-repo workspaces | Conductor, Orca, Kepler | Missing |
| Platforms | Orca, Emdash, Jackalope (macOS, Windows, Linux) | Apple Silicon only |
| Company controls | Conductor Enterprise, Kepler | Missing |

Friction on this Mac (2026-11-11 → 2026-12-11, 206 chats):

- Two of three pushbacks on an agent were about actions that leave the Mac: "don't merge it" and "don't post on X about this".
- `wait_for_job` timed out at 180 s twice, though the hold is meant to cap at 120 s.
- Cursor turns ended early four times (premature close, stall, stopped after a tool call).
- `wait_for_turn: Connection closed` (22×) is mostly a person interrupting a waiting orchestrator. The digest counts it as a tool error.
- Agents tripped on tool rules: blocked `sleep` (3×), Monitor input errors (4×).

## Now — through January 2027

### 13. Measure every agent turn

Anthropic cut over 80% of Claude Code's system prompt with no measurable coding-eval loss ([Unhobbling agent harnesses](https://claude.dev/blog/unhobbling-agent-harnesses/), 2026-12-08). Sideboard injects several thousand words into a worktree turn, and repeats some rules three times. Nothing measures whether a rule helps.

Steps:

1. **A replay suite.** A small set of real tasks from this repo's history (a bug fix, a UI slice, a docs change, an orchestration plan), each with a check that decides pass or fail. A command runs the suite against a chosen harness and records pass, cost, turns, and wall time.
2. **An instruction budget.** A test that fails when the injected worktree or orchestrator prompt grows past a word budget. Cut duplicated rules first (long jobs, Dev scripts, git auth).
3. **Lessons that prove themselves.** A lesson written from a pushback or a review stays in a skill only when the suite or the history signal shows the miss went down.

**Done when** a prompt or skill change shows its effect on pass rate and cost before it merges.

### 14. Ask before anything leaves the Mac

A merge, a post on X, a PR or issue comment, and an uploaded image publish something. Today the X post is automatic in the turn that merges.

- Each outward action becomes a Needs you row with the exact text or diff and Post / Skip (or Merge / Hold). It works from desktop Home and the phone.
- A person can allow a kind of action per project (for example "post ship notes without asking"). The default is to ask.
- Land and purge stay human-only.

**Done when** no merge, post, or comment happens without either an answer on a Needs you row or a standing allow for that kind.

### 15. Fix the reliability the history shows

- `wait_for_job` returns within its hold every time (`packages/core/src/agent-rpc/handlers.ts`, `protocol.ts`).
- Cursor turns that end early resume on their own, once, before they reach the person.
- `history signals` does not count a person's interrupt as a tool error (`packages/core/src/store/history-signals.ts`).

**Done when** none of these appears in `history signals` for two weeks.

### 16. Pull requests that carry proof

Old item 12 put screenshots on the chat, the Review tab, Needs you, and the phone, and documented window-only capture. Finish it:

- A UI change arrives with before and after images, or a short screen recording, of the window under test.
- A change is reviewed by a different harness than the one that wrote it by default (`checkDifferentHarness` already exists as a plan gate).
- The evidence goes on the PR only after the person opts in for each image (item 14).

**Done when** a person approves or sends back a UI change from the phone after seeing it, without running it.

## Next — first quarter of 2027

### 17. Agents keep working with the laptop closed

The largest gap against every peer. A host is any machine the person chooses: a Mac mini, a Linux devbox, or a cloud VM they rent.

Steps:

1. **Desktop as a client of another host.** The board and sidebar list workspaces from a second machine running `sideboard serve`, labelled by host, and can create, steer, and review them. The phone protocol is the starting point.
2. **Linux host.** A vault key store and a keep-awake path that are not macOS-only.
3. **Events wait for a sleeping host.** The relay queues inbound events (item 19) until the host wakes, and drops them after a set time.
4. **A host in one step.** A script or image that turns a fresh VM into a host paired to this account.

**Done when** a laptop closes while another host's agents keep working, and the phone and the reopened laptop show that work.

### 18. The phone everywhere

- App Store and Play listings.
- Voice as a first-class way to steer an orchestrator, not only dictation into a field.
- Decision cards: draw on a screenshot to answer, approve similar items together, and a morning briefing of what needs a decision.

**Done when** a new user installs from a store, pairs, and clears a day's decisions by voice and taps.

### 19. Triggers from anywhere

Schedules, follow-ups, ticket triggers, GitHub wakes, Slack, and repo listeners are six systems with their own settings.

- One Triggers list and one Settings page for all of them.
- New sources: email, calendar, and inbound webhooks (received by the relay, held for a sleeping host per item 17).
- Listeners that span projects (a mailbox, a calendar), with the repo listener rules: a person enables each, plus filter, batch, expire, and a spend limit.
- A wake from outside stays information, not a command.

**Done when** "when an email from a customer arrives, open a workspace and draft the fix" runs unattended.

### 20. Send each task to the agent that does it best

Sideboard records cost per turn per harness and sees every harness on the same repos. Add outcomes: merged, reverted, sent back, pushback, item 13 pass rate. Then suggest, and later choose, the harness and model for a task type. A research paper shared on X this week found the same model can cost about five times as much in one harness as another for similar accuracy.

Depends on item 13.

**Done when** an orchestrator picks a harness from this person's own outcome data and says why.

### 21. Point at the running app

- Mark up the URL preview or a screenshot (pins, boxes, a note) and send it to the agent as feedback tied to the element.
- Decide whether an embedded browser with sign-in import is needed for agents to test authenticated pages, or whether computer use covers it.

**Done when** a person fixes a UI detail by drawing on the preview, without typing where it is.

### 22. Workspaces that span repos

One task, one workspace, a worktree per repo, one PR per repo linked together.

**Done when** a change across two repos is planned, built, and reviewed in one workspace.

### 23. Follow a plan without opening the children

From the 2027 platform sketch (old item 11). The org chart and the main session + Agents roster exist.

**Done when** a person follows a plan with five child workspaces from the org chart or the roster, and opens a child session only to debug.

## Later

- **Windows and Linux desktop apps.** After the Linux host (item 17 step 2).
- **Company controls and a shared team board.** A managed settings file, an audit log of agent git actions, who started each turn, and a read-only board for a team.
- **A fleet endpoint for callers off the host.** The A2A Agent Card that [agent-orchestration.md](system/agent-orchestration.md) defers.
- **Agent definitions.** A named, committed preset (harness, model, effort, instructions, extra MCP servers) that `create_workspace` and `fork_chat` take by name.
- **Per-agent memory.** A memory file an orchestrator keeps and tidies on a schedule, beside the repo skills.
- **Intel Macs.**

## Not building

- **A Sideboard model or harness.** Harnesses improve weekly. Sideboard gets better by running and routing them (item 20).
- **YAML pipelines.** Recurring method stays a committed skill.

## Decided

2026-12-11:

- **Best, not unique.** The test for any line is whether it makes Sideboard better for the person using it.
- **Reset.** Earlier prior calls bind only where this roadmap repeats them. This lifts the earlier limits on rented machines, cloud-held events, inbound webhooks, account-scoped listeners, an embedded browser, and Windows / Linux.
- **Still in force:** no message text in a push; land and purge stay human-only; a wake from outside is information, not a command; agents cannot turn on a listener or GitHub wakes.

## Shipped

From the roadmap written 2026-11-14 (old item numbers):

- **1. Phone app in people's hands** — TestFlight install on the site and in Settings → Remote (PR 419). Store listings move to item 18.
- **2. Push notifications** — hosted relay pushes when a chat needs you, a turn finishes, or fails; no message text.
- **3. Correct the comparison** — [COMPARE.md](COMPARE.md), the homepage, and /docs/compare/.
- **4. Forget a Mac on the relay.**
- **5. Machines you own** — not shipped; rewritten as item 17.
- **6. Agent Client Protocol adapter** — Gemini CLI, Copilot CLI, Antigravity (PRs 404, 486).
- **7. Automations that start from an event** — ticket-assigned trigger (PR 424); repo listeners with expire, filter, spend, and batch (PR 451 and follow-ups). The rest moves to item 19.
- **8. Search across chats** — `search_chats`, Settings → History, phone History (PRs 437, 439, 440).
- **9. Plans that know when a step is done** — command, CI, review-tab, and different-harness gates; spend limits; peers (PRs 442–447).
- **10. One list of what needs you** — phone and desktop Home, review-requested PRs, artifact and schema answers (PRs 425–435).
- **11. A conversation that is not the session** — phone text-only chat, collapsed "Worked for" sections, Agents roster (PR 454), sub-orchestrators and the org chart (PR 489). The Done-when moves to item 23.
- **12. Show the work** — turn screenshots in chat, Review, Needs you, and the phone (PRs 502 and follow-ups); window-only capture documented. The rest moves to item 16.

## Open decisions

1. **How to learn what is used beyond this Mac.** Item 13 measures quality. Opt-in anonymous counts or interviews would measure use.
2. **Whether Sideboard provisions hosts.** Item 17 starts with machines the person sets up. Starting a VM from Sideboard, or checkpoint-and-clone sandboxes, would come after.
3. **Whether permissions leave the machine.** It matters once a team shares a fleet (Later).
