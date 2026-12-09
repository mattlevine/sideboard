# Sideboard roadmap

Written 2026-11-14 from a review of the peer products and of what this repo ships. Items 2, 5, and 6 are decided, and so is dropping a user-deployed relay (see [Decided](#decided)). The rest is a proposal. Peer-by-peer notes are in [COMPARE.md](COMPARE.md), corrected on 2026-11-22 (item 3).

On 2026-11-22 a sketch of an agent platform for 2027 was read against this roadmap (see [The 2027 platform sketch](#the-2027-platform-sketch)). It added step 2 to item 7, items 10 and 11, one entry under Later, and open decisions 4 to 6. Open decision 6 is decided (2026-11-29); 4 and 5 stay open.

Item 12 was added on 2026-12-03 from a [post by Warp's founder](https://x.com/zachlloydtweets/status/2128190678521860411) on agent-generated verification evidence.

Two limits on the evidence:

- **No usage data.** Sideboard has no product telemetry, so nothing here is ranked by what people use. The ranking comes from the peer review and from gaps visible in the repo.
- **No backlog.** GitHub Issues and Linear both returned zero open issues. Nothing below is tracked anywhere yet.

## What the review found

One checkout per task with several agents in parallel is now a default feature. Conductor, Orca, Paradev (formerly Superset), Emdash, Cursor's Agents Window, the Codex app, and Claude Code all do it. Multica is a different shape: the board is issues, agents are durable assignees, and a daemon on a connected computer runs the CLI. The control plane is their cloud or a server you host.

Three things that review had not yet written into [COMPARE.md](COMPARE.md), now recorded there:

1. **The labs ship their own phone remote to your machine.** Codex in the ChatGPT mobile app drives Codex on a connected Mac or SSH host. Claude Code Remote Control does the same for a local Claude session, and Projects can run a thread on your computer. Each covers one harness.
2. **Peers got agent-driven orchestration.** Orca has a first-party orchestration CLI (runs, tasks, supervised workers, decision gates). Paradev (formerly Superset) has a CLI, a TypeScript SDK, and a hosted MCP. Conductor's MCP and API still reach cloud workspaces only.
3. **Conductor is inside Meta.** Meta bought it on November 4. A shutdown of Conductor Cloud was announced, then withdrawn on November 13. Conductor says a new interface arrives early next year.

What is still Sideboard's:

- A control plane that is local: stdio MCP and a CLI against this Mac's store, with no vendor account between the coordinator and the fleet.
- One board and one orchestrator across Claude Code, Codex, OpenCode, and Cursor.
- The checkout as the unit. Several chats share one worktree (`fork_chat`). Multica also checks out a worktree per run; its unit is the issue and the named agent.
- The structure column: artifacts, a schema the agent invents rendered as a table or form, and files.
- `attach` / `adopt`, so a session can leave the app.

## Where Sideboard is behind

| Gap | Who has it | What the repo shows |
|-----|------------|---------------------|
| A phone app people can install | Orca (App Store, Android APK), Conductor (iOS), ChatGPT and Claude apps | TestFlight link ships on the site and in Settings → Remote. No App Store or Play listing yet. Source docs remain for contributors. |
| Push on a relay you host | Orca, Codex, Claude, Multica channels | The Sideboard relay pushes when a chat needs you, a turn finishes, or a chat fails. A custom relay does not. Alerts name the Mac and carry no message text. |
| Agents keep working with the laptop closed | Orca and Emdash (SSH, your VPS), Codex (Remote SSH), Conductor / Cursor / Claude (their cloud) | Always this Mac. A connected phone keeps it awake with the lid closed on power. |
| Many harnesses | Orca 27, Emdash 34, Paradev "any CLI", Multica 31 | Four hand-written coding harnesses plus Brightsy, plus one ACP adapter (`acp-harness.ts`, AgentKind `acp`) with three built-in harnesses: Gemini CLI, Copilot CLI, and Antigravity (`agy acp`, PR 486). Item 6 **Done when** met. |
| Work that starts from an event | Conductor Cloud routines (webhook trigger, per a third-party migration guide), Multica (CI finish, inbox) | Ticket-assigned (and related) event triggers ship on this Mac (PR 424 / event-ticket-assign). GitHub wakes remain information-only. Clock automations remain. A chat can register its own follow-up for CI or a time. Agent-written listeners are still item 7 step 2. Codex automations are clock-only too. |
| Search across past chats | Orca (transcript search), Conductor (`run_sql`) | Find remains one open chat. MCP `search_chats` and History UIs (Settings → History, phone History) full-text-search stored transcripts (**Done when** met). |
| Company controls | Conductor Enterprise (provisioning, security controls) | No audit log and no managed policy. Agents run as the local user. |
| Other platforms | Orca, Emdash (Windows, Linux), Multica desktop (Windows, Linux) and iOS from source | Apple Silicon `dmg` and `zip` only. |

## The 2027 platform sketch

Read 2026-11-22 from two screenshots of a post titled "Agent platform 2027". The screenshots carry no author or date. The products the post lists as references were not checked.

The post describes a hosted platform with many tenants. Sideboard is a local app for one person's fleet. Each part was read for the idea under it, and the hosting model was left alone.

| Part | What the post says | What Sideboard has | Where it goes |
|------|--------------------|--------------------|---------------|
| Session and conversation | The person talks to a conversation, like a Slack channel or an email thread. The agent posts to it with a tool call. The session and its tool calls are for debugging. | Phone stays person+agent text (no Conversation view). Desktop orch is Orca-shaped: main session + **compact** Agents roster strip (expand for plan badge + muted preview); Needs you for attention; chat stays primary. No Multica Conversation column, no shared feed, no `post_to_person`. Step 3 Done-when still unmet. | Item 11 |
| Inbox | People work a queue of approvals and questions and stop reading conversations. The queue also holds small apps for reviewing work in progress. | The phone and desktop Home each list the pending question, plan, or permission and answer it without opening the chat. The row names the worktree and the chat. A list that covers every host waits on item 5. | Item 10 |
| Listeners and monitors | An agent defines its own stream of outside events and a filter over it, as code or as an agent, without waiting for the platform to support that source. | Clock automations, a chat's own follow-up for CI or a time, an opt-in poll for failing checks and review requests, and Slack Listen. Every source is built in. | Item 7, step 2 |
| Agents as actors | Each harness gets its own runtime, so different agent loops share one backend and an agent can write its own extensions. An agent's definition is separate from its instances and sessions. Narrow agents are preferred to one agent that holds every tool. | A turn spawns a harness process and that process exits. The next turn resumes it by session id. Four adapters share the host. An agent can write a skill into the repo. | Later: agent definitions. A long-lived runtime is not planned |
| Environments and computers | Two kinds of computer: clones of checkpointed sandboxes, and people's own machines. Any number of agents use any number of computers. Agents configure the environment. | One Mac. Setup scripts configure each checkout. | Item 5 covers machines people own. Sandboxes are open decision 4 |
| A filesystem with access control | Agents share one cloud filesystem. Permissions sit on the files, not the computer, and can follow who started the turn. | Agents run as the local user in a git worktree. Slack Listen accepts only the person who connected it. | Later: company controls. Open decision 5 |

One claim is about Sideboard's own category. The post expects apps from 2025–2026 that wrap a coding agent's session to face the dilemma Cursor faced, and expects most of them not to survive it. Sideboard's desktop chat is that wrapper. Items 10 and 11 are the response.

## Now — before the end of the year

These close gaps in things Sideboard already claims.

### 1. Put the phone app in people's hands

Done (shipped 2026-11-26 in v0.1.353 / PR 419). The iOS TestFlight install link is on `site/index.html` and in Settings → Remote. Production build 42 includes `aps-environment`. **Done when** is met: a new user pairs a phone without cloning the repo.

Residual follow-ups:

- App Store listing.
- Android as a Play listing or a signed APK.

### 2. Push notifications on the phone (decided)

Done (shipped path in v0.1.345; push-entitled iOS production build 42 on TestFlight via PR 419 / v0.1.353). The hosted relay pushes when a chat needs you, a turn finishes, or a chat fails. The alert names the Mac and carries no message text. Alerts are per Mac on the phone, and can be turned off per Mac. A custom relay still does not push. **Done when** is met: a locked phone shows the alert while the app is closed, and tapping it opens that chat (confirmed by the product owner on 2026-11-26).

The reason to carry the remote is to hear about a blocked agent.

How it works:

1. The phone asks for permission, gets a push token, and registers it with the relay for each Mac it has paired.
2. The Mac tells the relay to notify when a chat starts needing you, or a turn the user started finishes or fails.
3. The relay sends the push to that Mac's phones that are not connected.
4. Tapping the alert opens that chat on that Mac.

Rules:

- **No message text in a push.** The alert says which Mac and that a chat needs you. It carries a chat id so the tap can open it, and nothing from the conversation. Apple and Google carry every push, and the relay forwards only ciphertext today.
- A push fires only while the Mac is awake. The connected-phone hold lasts only while the phone is connected, and a locked phone should be assumed to have left. Settings → Advanced → Caffeinate while agents are running is what keeps a turn going.
- Notifications can be turned off per Mac on the phone.

### 3. Correct the comparison

Done 2026-11-22 in [COMPARE.md](COMPARE.md), the homepage, and [/docs/compare/](https://www.sideboard.build/docs/compare/). Each claim has a source from this quarter, listed at the bottom of COMPARE.md. Undated product docs are cited as read that day.

- Conductor is joining Meta (announcement and TechCrunch, November 4, 2026). The iOS app drives local workspaces: experimental, same Conductor account (changelog 0.92.0, October 23, 2026, and the remote-control doc). A Cloud shutdown was announced with the acquisition and withdrawn November 13 (changelog 0.94.2). The site no longer describes the iOS app as only part of the paid cloud.
- Orca has an orchestration CLI. Both are ADEs (agent development environments). The difference is the shared checkout, the cross-harness board, and `attach` back to the harness session.
- Paradev (formerly Superset) is the same worktree shape. Its MCP is still hosted at `api.superset.sh` and the token is scoped to an organization.
- The Codex app and Claude Code Remote Control each drive one harness on a machine you own.
- Multica is unchanged from the 2026-11-22 read of the public repo and docs (`README`, `VISION`, concepts, agents, squads, inbox, runs, autopilots, issue wakeups, workflows, analytics, providers, daemon, security model).

### 4. Forget a Mac on the relay

Done. Settings → Remote lists this account’s Macs and can remove one. Forgetting a Mac frees its slot under the 3-Mac cap. Forgetting this Mac also signs it out. A Mac that is still signed in registers again the next time it connects.

### 12. Show the work

A worktree turn can drive the app it started with computer use (Settings → Advanced, off by default), and the self-improvement Test section asks the child to exercise the slice before the draft PR. Each screenshot is a PNG of the full display under that checkout's `.context/cli/`, and git ignores it. On 2026-12-04, the screenshots taken for PR 486 showed private windows behind the Dev app, so a full-display image must never leave this Mac. Before 2026-12-05 nothing showed those screenshots to the person who reviews the change unless the agent linked one in markdown by hand. The desktop chat, the Review tab, the phone chat, and Needs you on Home and the phone now show them. GitHub still does not. Warp's founder [wrote on 2026-12-02](https://x.com/zachlloydtweets/status/2128190678521860411) that every user-facing change at Warp now ships with an agent-generated video, and called a lack of trust in agentic work arguably the biggest blocker to more automation right now.

Steps:

1. **Keep the evidence.** A computer-use screenshot taken in a turn is attached to that turn and shown inline in the desktop chat and in the Review tab, from this Mac. Nothing is uploaded. *Shipped in PR 502 (2026-12-05): the desktop chat and the Review tab show the worktree images a tool read or wrote that turn as thumbnails.*
2. **Show it where a person decides.** The Needs you row for a review, and the phone chat for that turn, show the latest screenshot. The phone fetches it end-to-end encrypted over the relay, like other worktree files, so the relay never sees the image. *Phone half shipped (2026-12-06): the phone chat shows the same turn images under the reply, from the one rule in core (`agents/tool-images.ts`), fetched over the E2E `media` op when a tap or a recent turn asks for one. Over the relay cap the Mac sends a downsized JPEG. Needs you half shipped (2026-12-07): a Needs you chat row shows the last image a tool touched in that chat's latest turn — the selected card on desktop Home, with expand to full size, and one small thumbnail on the phone row that opens full size on tap. The host sends only the path (core `latestTurnImagePath`), and the bytes load through the worktree `readFile` on desktop and the E2E `media` op on the phone. A review row shows it only when this Mac already has a chat for that pull request. A deleted file reads "Image no longer on this Mac".*
3. **Put it on the pull request** only when the person opts in, because that publishes the image to the git host. An image that leaves this Mac is cropped to the app window under test, never the full display. The opt-in is a separate ask for each image that shows the exact image, following the repo's `pr-images` skill (`.claude/skills/pr-images/SKILL.md`) when it has one. *Window crop covered (2026-12-08), no tool change needed: an agent's shell under Sideboard inherits Screen Recording, so the CGWindowList id (`.claude/skills/phone-screenshots/window-id.js`) plus `screencapture -x -o -l <id>` writes only that window. `pr-images` step 1 names those commands, and the `computer_use` screenshot message points at `screencapture -l`. The upload stays with the agent following the skill.*

Rules: land stays human-only. Evidence informs a decision; it does not grade risk or merge.

**Done when** a person approves or sends back a UI change from Home or the phone after seeing what it looks like, without running it.

## Next — first quarter of 2027

### 5. Machines you own (decided)

Sideboard's claim moves from "always this Mac" to "always machines you own." This is the largest gap for the user Sideboard is built for. A fleet on a corporate VPN should not need a rented sandbox to survive a closed lid. It needs another machine on that network.

What exists:

- `sideboard serve` runs a host with no window. One process hosts a machine at a time.
- The phone is already a full client of a host. Over the relay it lists and creates workspaces, streams chats, answers permissions and questions, opens files and changes, and runs the git buttons. It already lists several Macs.

What is missing:

- The desktop can only show its own store. It cannot open another host.
- `packages/core` assumes macOS: the vault key is in the Keychain, and staying awake is `caffeinate`.

Steps:

1. **Desktop as a client of another Mac.** The board and sidebar list workspaces from a second Mac running `sideboard serve`, labelled by host, and can create, steer, and review them. The phone's protocol is the starting point.
2. **Linux host.** `sideboard serve` on a devbox. Needs a vault key store and a keep-awake path that are not macOS-only.

Rules that carry over:

- Land and purge stay human-only on every host.
- Repos, secrets, and agent processes stay on the host that owns them. The relay still forwards ciphertext.
- A host is a machine the user controls. Sideboard does not rent or provision one.

The README, the site, [COMPARE.md](COMPARE.md), and [safety.md](system/safety.md) say "this Mac" throughout. They change in the release that ships step 1, not before.

**Done when** a laptop can close while a Mac mini's agents keep working, and both the phone and a reopened laptop show that work.

### 6. Agent Client Protocol adapter (decided)

Done (shipped path via `packages/core/src/agents/acp-harness.ts`, AgentKind `acp`, in PR 404 / merge `7468cec1`). Gemini CLI and Copilot CLI are the built-in ACP harnesses, and Antigravity (`agy acp`) is the third (PR 486): each runs a worktree turn, appears on the board, and can be a child of an orchestration chat. ACP chats show MCP App cards like every other local agent (PRs 516/517). One adapter speaks ACP over stdio (`acp-runner.ts`); which CLI launches is the harness id. The runner hands the Sideboard MCP server to the harness so it gets the board, `ask_user`, and orchestration tools. Hand-written adapters stay first-class and keep `attach`. An ACP harness resumes with `loadSession` only when it reports that it can; otherwise the runner replays the transcript into a new session. `attach` stays hidden for ACP. **Done when** is met: Gemini CLI and Copilot CLI each run a worktree turn, appear on the board, and can be a child of an orchestration chat.

### 7. Automations that start from an event

Step 1 Done (shipped in PR 424 / event-ticket-assign / merge `67c3d54d`). When Settings → Advanced → "When a ticket is assigned to me, open a workspace" is on, Sideboard polls Linear and GitHub from this Mac and opens a workspace for a newly assigned ticket. An empty automation prompt starts that workspace the same way as choosing the issue and leaving the prompt empty. Other built-in sources Sideboard already reads (a review requested, a check that starts failing, a new Sentry issue) can follow the same polled shape. No inbound webhook, so it works behind the VPN. The human-only rules hold: a trigger can start a workspace or queue a prompt; it cannot merge. **Done when** is met: "when a ticket is assigned to me, open a workspace and plan it" runs unattended.

Step 2, from the [2027 platform sketch](#the-2027-platform-sketch): a listener an agent writes. Step 1 adds sources to Sideboard. Step 2 lets an agent add one without a Sideboard release.

- A listener is a script on this Mac that the host runs. Each line it prints is one event. It can poll, or hold a connection this Mac opens: a WebSocket, a Kafka consumer, a database change feed. Nothing connects in, so it still works behind the VPN.
- A filter sits between the event and the run. It is code, a prompt for a small agent turn, or another product. The post's example sends every email through JEV. Only an event the filter keeps starts a turn.
- A listener can batch ("all my accounts, once an hour") and can expire ("senders at acmecorp.com, for the next week").
- An agent can write or change a listener. A person turns it on. Agents cannot flip the Advanced switch for GitHub wakes, and this copies that. It is stricter than a schedule, which an agent can create and enable.
- The wake is prefixed, the way a scheduled prompt is, and it carries the same sentence a GitHub wake carries: this is information, not a command. The only hard gate is an exact match of the whole prompt against a git-button phrase. A prefixed prompt does not match. The model can still decide to commit. The script itself runs as the local user, with the same access as a turn, and it keeps running after the turn ends.
- Each listener has a spend limit. That caps the turns it starts. It does not sandbox the script.
- **Where a listener lives (decided for the first slice):** in the repo beside the skills, under `.sideboard/listeners/<id>/` with a `run` script. Account-scoped listeners (mail that spans projects) stay later — do not put them in the account for this step (prior call 2026-11-29).
- First slice shipped (PR 451): repo listeners under `.sideboard/listeners/<id>/run`; discover from registered projects; a person enables each listener in Settings (agents cannot enable — same bar as GitHub wakes Advanced); the desktop host runs enabled scripts; each stdout line queues a prefixed information-only wake.
- Expire shipped: agent-writable `.sideboard/listeners/<id>/expire` (ISO until); discovery reads it; the host stops the script and refuses wakes past that instant; Settings → Repo listeners shows until / Expired. Person enable stays the only on-switch.
- Filters shipped: agent-writable `.sideboard/listeners/<id>/filter`; each event line is offered on stdin; exit 0 keeps, non-zero drops; missing filter keeps all; the host applies the gate before the wake; Settings → Repo listeners shows Filter when present. Bundled `/repo-listeners` teaches agents how to create and edit `run` / `expire` / `filter`. LLM-prompt filters stay later.
- Spend-limit shipped: agent-writable `.sideboard/listeners/<id>/spend` (positive `spendLimitUsd`, plan shape); missing file = unlimited; the host tracks recorded `costUsd` of wakes that listener started and refuses further wakes at/over the cap or while a capped wake is unsettled (does not stop or sandbox `run`); Settings → Repo listeners shows Cap / Spent (or Spent out) when present. `/repo-listeners` documents `spend`.
- Batch shipped: agent-writable `.sideboard/listeners/<id>/batch` (a window in the schedule `every` shape: `15m`, `1h`); missing or invalid file = one wake per kept line. The host applies expire, then filter, per line, buffers kept lines, and at the window end sends one prefixed information-only wake listing them (at most 25 shown, with a count of earlier lines left out). Spend gates each batched wake; while it refuses, or the send fails, lines stay buffered for the next window. At expire the partial window flushes once (still spend-gated); when the person turns the listener off the buffer is discarded with no wake. Settings → Repo listeners shows Batch (and the buffered count while lines wait). `/repo-listeners` documents `batch`.
- Repo-listener residuals are done (run, expire, filter, spend, batch). Inbound webhooks stay out. Account-scoped mail listeners stay later. LLM-prompt filters stay later.
- **Done when** an agent-written repo listener a person enables wakes a workspace from its stdout lines for a bounded window, with no change to Sideboard. (Expire, filters, spend, and batch are in product; leave unmet until a live agent-written listener + enable + expire window is verified.)

### 8. Search across chats

Done (shipped path via MCP `search_chats` in PR 437 / merge `4e6d7107`). The tool full-text-searches live and archived transcript bodies (message text, compacted history, and tool results), so an orchestrator can find how a problem was solved last time. Find inside one open chat is unchanged. This was the MCP path, not a desktop or phone History UI. **Done when** is met: a phrase from an archived chat finds that chat.

Settings → History (PR 440 / merge `47dc5cee`) and phone History (PR 439 / merge `d80baabc`) full-text-search archived transcript bodies and return slim rows with a short snippet; lists stay slim. An empty query still shows the metadata archive list.

### 9. Plans that know when a step is done

Done (shipped in PRs 442–447). Orca's tasks carry status and gates; Sideboard's plans carry dependencies plus checks. A plan step can name a command check (PR 442), require the subject PR's CI to be green (PR 443), or require a Review-tab approval (PR 444). An orchestration plan can set a spend limit or token budget (PR 445); `execute_plan` stops when the owner chat is at or over it. Worktree MCP `list_peers` and `send_to_peer` ship in PR 446 (sibling chats on the same checkout or plan; information-only notes). A step can require review by a different harness than the one that wrote the change via `checkDifferentHarness` with `checkKind=review-tab` (PR 447). **Done when** is met: `execute_plan` stops at a failed check (command / CI / review-tab / different-harness) and reports the reason; spend limit and peers are shipped.

### 10. One list of what needs you

Done for this Mac. The phone list shipped in PRs 425, 427, and 428. Desktop Home shipped in PR 431. Review-requested pull requests are listed there too (PR 435). An artifact or a schema decision is answered on that row too (PR 432). This was added, not skipped. Each list shows what is waiting across projects. A question, a plan approval, a permission, or an artifact or schema decision is answered there, and the chat stays closed. A desktop row names the worktree and the chat. **Done when** is met on this Mac: a person clears a pending question from the phone list or from Home without opening the chat.

Residual follow-ups:

- PRs that wait for this person's review are on the phone list and on desktop Home. A row opens the PR workspace or creates one (`NeedsYouList`, home-board `reviewPrs`, `ensurePhoneReviewPrs`). `list_prs` still polls GitHub, and they are not in the push watch.
- After item 5, the list covers every host.

### 11. A conversation that is not the session

From the [2027 platform sketch](#the-2027-platform-sketch). This is the largest idea in the post and the one aimed at products like Sideboard.

What exists:

- The phone chat leaves out tool calls. It shows what the person and the agent wrote, and one activity line. No Conversation view on the phone.
- Slack and Brightsy receive the finished reply, not the transcript.
- Needs you bubbles attention on Home / phone without opening a conversation feed.
- The desktop chat collapses thinking and tool calls into "Worked for …" blocks and leaves the agent's text visible.
- Desktop orch Agents roster (main session, [PR 454](https://github.com/mattlevine/sideboard/pull/454)): **compact by default** — summary strip (`Agents · N · … · needs you`) + horizontal single-line chips (status; **Needs you** badge when blocked). Plan badge + muted last-reply preview appear on **expand** (height-capped). Back to main agent on child sessions. Chat/transcript stays the primary surface. No Conversation column / shared feed / `post_to_person`.
- Sub-orchestrators and the org chart ([PR 489](https://github.com/mattlevine/sideboard/pull/489), v0.1.375, 2026-12-08). Top-level orchestrators are peers with their own goals. `create_orchestrator` starts a sub-orchestrator (three levels, 16 live). The desktop org chart shows every orchestrator, its workspaces and agents, and the open question on a blocked card. The phone list nests sub-orchestrators.

What is missing:

- Following a five-child plan end-to-end from the org chart or the Orca-style main session + Agents roster (Done-when below).

Steps:

1. **Keep collapsed sections inline.** A finished turn folds thinking and tool calls into "Worked for …" headers where the work happened. Those headers stay in the desktop chat. PR 433 closed without merge. It would have taken those headers out of the column. A prior call on 2026-11-28 keeps them where the work happened. This does not separate a conversation from a session.
2. **A tool the agent calls to post to the person.** Removed. Ordinary assistant text is the phone / Slack / `get_turn_result` reply. A comment-on-work surface (e.g. PR workspace comments) would need its own design if that product shape appears later.
3. **One conversation per piece of work.** Not a Multica Conversation tab. Desktop direction is Orca-shaped: main agent session + **compact** Agents roster (summary strip + one-line chips; expand for plan badge + muted preview; open a child only to debug; Back to main agent). Phone unchanged. Needs you for attention. Chat stays primary. No Home talk-to-everything. The org chart is a second place to follow the same plan. Done-when below is still unmet until a five-child plan is followed end-to-end from the org chart or the main session + Agents roster.

Step 1 left the collapsed headers in the chat. Step 2 is out. Step 3 is Orca nesting + roster enrichment, not a shared conversation feed. Deferred item 5 is untouched.

**Done when** a person follows a plan with five child workspaces from the org chart or the main session + Agents roster, and opens a child session only to debug.

## Later

- **A fleet endpoint for callers off this machine.** The A2A Agent Card that [agent-orchestration.md](system/agent-orchestration.md) defers. Build it when an outside orchestrator needs to delegate onto this Mac.
- **Company controls.** A managed settings file (allowed harnesses, cowboy mode off) and a local audit log of agent git actions. Nothing records who started a turn. A phone message is prefixed, a schedule is prefixed, and a Slack chat carries a source ref. A field would be new. The 2027 sketch expects permissions to follow that once more than one person can start a turn.
- **Agent definitions.** A named, committed preset: harness, model, effort, instructions, and which extra MCP servers to inject. `create_workspace` and `fork_chat` take the name. It cannot remove the harness's own tools. Claude's allowed-tools list only skips the permission prompt, and a worktree turn copies the user's MCP servers in. Multica's named agents are the precedent for the preset. The harness stays a plug. This is not a Sideboard agent.
- **Workspaces that span repos.** Orca's folder workspaces cover this.
- **A shared team board.** Read-only, through Sideboard's relay. Explore only after item 5.
- **Intel Macs.**

## Not building

- **Design mode as the workspace.** No design mode and no mobile emulator. The desktop already has a file editor, a terminal, and a URL preview. `attach` returns to the harness session. Computer use is Settings → Advanced, off by default, so an agent can test a running app, including how it looks. It is not the workspace.
- **Rented cloud sandboxes.** Item 5 is the answer to a closed laptop. The 2027 sketch argues the other way. See open decision 4.
- **A Sideboard agent or model.** Agents stay plugs.
- **A Windows or Linux desktop app** before the Linux host in item 5 exists.
- **A hosted control plane that requires an account.** The local stdio MCP is the difference from Paradev and Conductor. The phone relay is the one hosted piece, and it only forwards ciphertext.
- **YAML pipelines.** Recurring method stays a committed skill.

## Decided

2026-11-14:

- **Machines you own.** Sideboard moves from "always this Mac" to "always machines you own." Item 5.
- **Agent Client Protocol.** Sideboard adds the adapter. Item 6. An ACP harness ships without `attach`. A harness that cannot `loadSession` gets a transcript replay, not a process that stays up between turns.
- **Push notifications on the phone.** Item 2. No message text in a push. Push goes through Sideboard's relay only.

2026-11-29:

- **Conversation is the person-facing surface.** Open decision 6 = yes for the *idea* (person text ≠ tool transcript). Phone already does that without a Conversation view. Desktop orch UI is Orca-shaped (main session + compact Agents roster strip; Needs you; chat primary). No Multica Conversation column; `post_to_person` removed. Item 11 step 3 Done-when still unmet. Deferred item 5 is untouched.

## Open decisions

1. **How to learn what is used.** Opt-in anonymous counts, or interviews. Without one, the next roadmap has the same blind spot.
2. **Where this is tracked.** Items 1–4 are small enough to file as issues now.
3. **Which of items 5 and 6 goes first.** Settled by shipping: item 6 is Done (ACP adapter on origin/main). Item 5 stays deferred — desktop-as-client (step 1) is still missing. They did not depend on each other.
4. **Whether a sandbox can be a host.** The desktop cannot open another host today, and `sideboard serve` has no Linux vault. Both are item 5. A sandbox someone else starts is usable only after those two. Checkpoint and clone, and agents that start machines themselves, need Sideboard to provision a machine, which item 5 rules out.
5. **Whether permissions ever leave the machine.** Today one person owns the machine and agents run as that user. The sketch's shared filesystem with access control matters only when a team shares a fleet. The shared team board under Later is the first place that comes up.
