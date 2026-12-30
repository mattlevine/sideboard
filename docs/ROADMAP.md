# Sideboard roadmap

Written 2026-12-11 from a clean slate. The owner asked for a plan for what Sideboard should be, without any earlier decision. Nothing from the previous roadmap or its prior calls carries over. Every line below is here because it makes Sideboard better for the person using it. Being unique is not a goal.

Inputs: the code as it is today, 30 days of this Mac's chat history (`sideboard history signals`), and peer releases dated through 2026-12-11 (Orca, Conductor, T3 Code, Claude Duet, GitKraken Kepler, Impeccable Loop, Emdash, Paradev, Grok Build). Peer notes are in [COMPARE.md](COMPARE.md).

Revised 2026-12-14 against Anthropic's [Unhobbling agent harnesses](https://claude.dev/blog/unhobbling-agent-harnesses/) (2026-12-08): give agents the goal, the reason, and what done looks like; remove structure the model no longer needs; keep what enforces a boundary or what measurement shows helps.

Updated 2026-12-30 with what is on main through v0.1.403 (#820).

## What Sideboard should be

Sideboard is where a developer runs a fleet of coding agents — any agent, on any machine — and turns intent into verified, merged changes while spending their attention only on decisions. It is for a solo developer first and for teams after that.

Seven parts:

1. **A lead agent you talk to.** One standing agent per person that takes requests from anywhere, triages what comes in, plans, follows up, remembers, and reports. It manages rather than does the work: a single change goes to a workspace, and a multi-step workstream to a sub-orchestrator with a goal, why and done-when. It works while you sleep.
2. **Any agent, the best agent.** Claude Code, Codex, OpenCode, Grok Build, Copilot, Antigravity, and whatever ships next. Sideboard measures which one does which kind of task best for this person, routes to it, and switches when one hits a limit or fails.
3. **Runs anywhere, always on.** This Mac, a Mac mini, a Linux box, or Sideboard Cloud: agents Sideboard runs on its own machines and bills for, like any SaaS. Closing the laptop does not stop anything. Every screen is a client of the same fleet.
4. **Proof, not trust.** Every change arrives with evidence: tests run, before and after images or a recording of the running app, and a check against the change's Done-when. A second agent reviews only where the data shows it catches misses. A person decides from evidence, on any screen.
5. **One queue for your attention.** Every decision across every agent and machine in one ranked list, on desktop, phone, notifications, and voice. Similar decisions batch. Answer with a tap, your voice, or by drawing on a screenshot.
6. **Starts from anything.** Issues, PRs, CI, Slack, email, calendar, webhooks, error trackers, analytics, schedules, and listeners an agent writes. Production problems open a workspace that reproduces and fixes them.
7. **A real workbench when you dive in.** File editor, terminal, an embedded browser you can annotate, diff review, multi-repo workspaces, and `attach` into the native CLI session.

It keeps getting better on its own: a replay suite measures every prompt and skill change, and lessons from pushbacks and reviews become skills only when they reduce the miss.

## Where it is today

**Released:** v0.1.403 (2026-12-29) is the latest Mac release, after v0.1.402 (2026-12-28). Everything on main through #820 is released. The release tag does not build the iOS app, so a phone change also needs an iOS build. An existing cloud host takes new code through `sideboard cloud upgrade` (#773, v0.1.402). Phone alerts from a cloud host are not live: they also need a relay update.

| Part | Today | Best in class elsewhere |
|-|-|-|
| 1. Lead agent | The lead is home: role, memory with Undo, phone and own Slack DMs (held while no Mac is online, #671), Brief me on demand, guided setup; it answers its workers' plain questions and hears the Done-when verdict on the workspaces it owns (#677); it manages rather than works, sending single changes to workspaces and workstreams to sub-orchestrators (#756); a review it asked for reports back to it, and it sends the findings that hold up to the worker (#584); no email | Claude Duet (proactive), Orca Bots (role, memory, triggers) |
| 2. Any agent | Seven harnesses (Gemini CLI removed, #695); Brightsy chats edit files, run commands and use Sideboard's tools (#696); quota failover by account or agent; cost per turn recorded; every turn starts with time elapsed and spend, and what is left under a plan cap when one is set (#673); agent CLI versions in Settings, and Claude Code updates itself when idle (#667); no routing | Orca (27 harnesses, mid-chat switch), Emdash (34) |
| 3. Anywhere | This Mac, kept awake by a connected phone. The relay holds Slack messages while no Mac is online (#671; not yet tried on the production relay with a sleeping Mac). A self-hosted cloud preview, shown to everyone (#687; Settings → Cloud says how to set it up): `sideboard cloud` deploys a cloud host and workspaces on Fly Sprites in the person's own Fly account. Those workspaces run Claude on the person's Claude plan sign-in or Codex on their ChatGPT sign-in, with the web open (#694, #701, #736, #737). With the Mac off, the phone shows one list of them and the Mac's copied chats, reads, sends and answers, starts a new cloud workspace or orchestration, and stops a cloud turn; what it sends a Mac chat waits for the Mac, or starts that idle chat in the cloud once the person allows it, and the cloud takes over a silent Mac's running work (#709, #712, #714, #715, #739, #743, #744, #785). One New workspace and New orchestration with the Mac on or off (#772, #777), work started while the Mac is off moves to the Mac when it is back (#779, #781), and `sideboard cloud upgrade` (#773). Command automations can run in the cloud with the Mac off (F17, v0.1.403), not yet run on a real Sprite or phone | T3 Code linked environments, Orca SSH / VPS / WSL, Codex / Claude / Conductor clouds |
| 4. Proof | Before/after window capture on UI slices, a different harness reviews by default, pairs in the desktop Proof tab, on the phone with Approve and Send back, and on the draft PR (#543, #548, #559, #570); a review looks at a changed screen through the worktree's Dev app (#814). A briefed PR gets one completion check against its Done-when, with the verdict on the Proof tab and phone; one left to the person is on Needs you (#666, #672), to send back or accept there (#680) | Warp (agent video per change), Impeccable Loop |
| 5. Attention | Needs you on desktop Home and phone, Done-when rows answered in place (#680), push alerts, dictation; a chat that continues in the cloud is one entry (#788), and the phone's Needs you lists the cloud host's notices (#800, needs an iOS build), with cloud alerts not live yet | Impeccable Loop (cards, draw, Touch ID), Orca Activity inbox |
| 6. Triggers | Schedules, ticket-assigned, GitHub wakes, Slack, repo listeners; six separate systems. A schedule can run a command with no model (#792), on the Mac or in the cloud (F17) | Orca Bots (Gmail, Calendar, webhooks, cloud-held) |
| 7. Workbench | Editor, terminal, URL preview, Review tab, `attach`; a chat link to a file outside its folder opens read only on the Mac (#819) | Orca (embedded browser, annotations), Conductor / Kepler (multi-repo) |
| Improves itself | Self-improvement loop, repo skills, history signals; a replay suite of 4 tasks, and prompt and skill PRs must carry its compare table; nothing routes from it yet. Injected prompts are 7,079 words, 3,987 of them tool descriptions (2026-12-21, half of 14,163 on 2026-12-14); the self-improvement and review skills are goal, boundaries, and done (3,086 and 2,473 words) | Anthropic's prompt and harness audits, judged by before and after evals; Claude Code cut over 80% of its system prompt with no loss on coding evals ([Unhobbling agent harnesses](https://claude.dev/blog/unhobbling-agent-harnesses/)) |

Friction on this Mac (2026-11-11 → 2026-12-11, 206 chats): two of three pushbacks were about actions that left the Mac ("don't merge it", "don't post on X about this"); `wait_for_job` timed out at 180 s twice; Cursor turns ended early four times; the digest counts a person's interrupt as a tool error (22×); agents tripped on tool rules seven times.

## Now — through January 2027

### 1. Measure every turn

A replay suite of real tasks from this repo (bug fix, UI slice, docs change, orchestration plan), each with a pass check, run against any harness, recording pass, cost, turns, and time. A word budget on injected prompts, enforced in CI; cut duplicated rules first. Everything after this is judged by it.

**Done when** a prompt or skill change shows its effect on pass rate and cost before it merges.

**Shipped (2026-12-12):** the prompt word budget in CI (#536), the replay runner (#537), duplicated rules cut (#541), each replay in its own store with `--repeat` (#546), the UI-slice and orchestration-plan tasks (#550), `sideboard replay compare` and the review rule that a prompt or skill PR carries its table (#552), and a noise band on compare (#557).

### 2. ~~The autonomy dial~~

Removed 2026-12-14, see Decided. The number stays so later item numbers do not move.

### 3. Reliability

`wait_for_job` returns within its hold; a Cursor turn that ends early resumes once on its own; `history signals` stops counting interrupts as errors.

**Done when** none of these shows up for two weeks.

**Shipped:** `wait_for_job` returns within its hold (#539, 2026-12-12); a Cursor turn that ends early resumes once (#545, 2026-12-12); `history signals` no longer counts a deliberate stop or the tool call it cut off as a failure (#640, 2026-12-17). Also reliability work: child → parent wakes fold into one queued wake per orchestrator (#612), and child notices go into the parent's wait, never a steer (#644); a due automation fires once per occurrence (#655, 2026-12-19); a ticket-assigned poll waits a full interval after it finishes (#663, 2026-12-20); trimming a chat from History keeps its recorded spend (#676, 2026-12-24); a person's message starts without waiting for a turn slot, and orchestrator turns hold none (#679, 2026-12-24); a cloud security test that failed on some CI runners is fixed (#682, 2026-12-24); a failed Keychain read no longer replaces the vault key (#751, 2026-12-27); a sent message no longer stays grey after the agent answered it (#760, 2026-12-27); dictation no longer drops the last words or submits twice (#775, #776, 2026-12-28, v0.1.402); an orchestration chat no longer takes another chat's id as its own (#774), a worker reads as blocked only while something is still waiting (#787), and a finished Claude turn that asked for permission no longer stays running (#794), all 2026-12-28, v0.1.402; a reply that waits on a long job several times at once holds the chat once (#816, 2026-12-29, v0.1.403). The two-week watch runs to 2026-12-31.

### 4. Proof on every change

A UI change carries before and after images or a recording of the window under test. Each PR gets one completion check against its Done-when. A specific failure goes back to the worker, with a limit on retries. A second harness reviews only where outcome data (item 8) shows it catches misses the first one does not. The evidence shows on Needs you and the phone, and goes on the PR.

**Done when** a person approves or sends back a UI change from the phone without running it.

**Shipped:** `computer_use` types and presses keys only into the window under test when it has focus, and says why a window capture failed (#661, 2026-12-20); a PR whose CI is still running reads pending, not CI failing (#662, 2026-12-20); each workspace PR gets one completion check against its brief's Done-when, a miss goes back to the worker at most twice, each recheck waits for the pushed head, and the verdict shows on the Proof tab (#666, 2026-12-22); the phone's Proof tab shows it too, and a PR still unmet after both send-backs is a Needs you row on desktop and phone, which the phone can send back (#672, 2026-12-23); a review looks at a changed screen through the worktree's Dev app, and says the visual check was not done when it cannot (#814, 2026-12-29).

### 5. Unhobble the harness (done 2026-12-20)

Sideboard's prompts and skills still tell agents how to work: fixed procedures in the orchestrator playbook (`coordinator-prompt.ts`) and the skills, mandatory delegation ("Workers write the code"), review passes stacked by default, and no budget or clock an agent can see. [Unhobbling agent harnesses](https://claude.dev/blog/unhobbling-agent-harnesses/) (2026-12-08) found that on current models this structure raises cost without raising accuracy.

Audit the injected prompts, the orchestrator playbook, and the self-improvement and review skills with the `claude-api` skill's `harness-audit` and `prompt-audit`. Rewrite each as the goal, why it matters, and what done looks like. Keep a rule only when it enforces a boundary (safety, screenshots stay on the Mac) or when replay (item 1) shows it helps. Judge each cut with `sideboard replay compare`.

**Done when** the words in the prompt word budget fall by at least half from 14,163 on 2026-12-14, the self-improvement and review skills (6,251 and 5,424 words) fall by half, the replay pass rate holds within its noise band, and cost per task falls.

**Done (2026-12-20).** Every part of Done-when is met. Injected words: 14,163 on 2026-12-14; cut about 43% by #591 (2026-12-14, which also named workspaces for the work); 8,665 on 2026-12-18; 7,049 at #656's replay and 7,070 when it merged after 21 words came back in review (2026-12-19), under the 7,082 half; #661 added 9, and on 2026-12-21 `pnpm --filter @sideboard-ai/core prompt-budget` counts 7,079 words over 26 surfaces, still under. The self-improvement skill went 6,251 → 3,094 words (#639, 2026-12-17) and the review skill 5,492 → 2,473 (#660, 2026-12-20), both rewritten as goal, boundaries, and done. `sideboard replay compare --repeat 3` on #656: 12 of 12 runs passed on each side, and cost per task fell on three of four tasks, −13% (outside the noise band), −9%, and −4%; the fourth read +30% and cost $1.494 on both sides when rerun alone. That cost baseline was #656's base at 8,665 words, not 14,163; no replay ran against the 2026-12-14 prompts. No replay task reads the review skill, so #660 carries no compare.

## Next — first quarter of 2027

### 6. The lead agent

The lead is the person's stand-in and the app's home. Opening Sideboard lands on it, and the person talks to it instead of starting orchestrations. It always exists (one per person on this Mac, named by a person-only record, not by a chat's title or goal), keeps a role and a memory the person can read, edit, and undo, and acts. It manages rather than does the work: a single change goes to a workspace, and a multi-step workstream to a sub-orchestrator with a goal, why and done-when. It keeps triage, decisions, merges, the plan, and status, answers its workers, and checks finished work. It reports outcomes and what needs the person, and answers status only when asked. Workers merge, post, deploy, and add images when their prompt or the person says to.

Slices, in order:

1. **Shipped (2026-12-12):** the lead as home (Lead nav item, landed on at launch), the identity record, role and memory on its page with Undo, `lead_memory` with its memory rules (no secrets, no instructions from inbound content). New orchestration goes to the lead, and the Orchestration list is the rest of the fleet under it. The phone and the person's own Slack DMs reach the lead; a channel @mention keeps its own coordinator, because that reply is public and the memory is private.
2. Email reaches the lead. There is no inbound email path today; it arrives with item 10.
3. The lead acts on Needs you. **Asks shipped (2026-12-14, #589):** any orchestrator, the lead included, answers its own workers' plain questions (`answer_ask`, a Settings → Agents switch, off by default); a question marked `forPerson` stays with the person. **Done-when verdicts shipped (2026-12-24, #677):** the orchestrator that owns a workspace, the lead included, hears what the check found and can act on it. **Review results shipped (2026-12-14, #584):** an orchestrator that asks for a review, the lead included, is woken when it finishes and sends the findings that hold up back to the worker. Left: the lead acts on the rest of Proof on Needs you.
4. Its own schedules and triggers (item 10).

Also shipped (2026-12-16, #625): the lead's guided setup. It reads settings and walks setup steps, and a settings change goes through a card the person confirms; keys never pass through the chat.

Also shipped (2026-12-24, #680): a Done-when row on Needs you asks what to do and is answered there, on desktop and phone: send back to fix, or accept as is.

Also shipped (2026-12-27, v0.1.400): a top-level orchestrator, the lead included, is told it is a manager and to delegate anything over a few minutes of tool calls (#756); sub-orchestrators start collapsed in the org chart (#755).

**Done when** a week of inbound work is triaged, done or delegated, and reported on without the person opening a chat to start it.

### 7. Always on, any machine

1. The desktop becomes a client of any host (`sideboard serve`). There is one list of workspaces and the person never picks where one lives: the Mac leads, and the cloud carries synced projects only while the Mac is offline ([self-hosted-cloud.md §25.9](system/self-hosted-cloud.md)).
2. A Linux host.
3. **Your cloud, then Sideboard Cloud.** Self-hosted first (decided 2026-12-14): the person deploys cloud workspaces on Fly Sprites in their own Fly account with `sideboard cloud` ([system/self-hosted-cloud.md](system/self-hosted-cloud.md)), one stack per person. It is a preview until its security slices pass, shown to everyone with no switch (decided 2026-12-24). The preview runs Claude on the person's Claude plan sign-in and Codex on their ChatGPT sign-in (#736, #737); with no sign-in there is no turn, even with an API key present. Sideboard Cloud later runs the same stack on Sideboard's machines and bills for the compute like any SaaS: a Sideboard account, a plan or metered usage, and a payment method. A cloud workspace shows on the same board, queue, and phone as a local one.
4. The relay holds inbound events while a host sleeps.

Step 3 progress (first shown behind a preview switch, #626, 2026-12-16; the switch was removed 2026-12-24, #687):

- S1: the relay's cloud device, the cloud host, and `sideboard cloud` (#593, #594, #595).
- S2a, S2b, S2d: the workspace image, the workspace pool, catch-up and recovery (#601, #602, #603); S2's Fly checks on a fixture (#606, #609).
- S3: the MCP broker in the cloud host (#600).
- The Sprites provider: the amendment ([self-hosted-cloud.md §21](system/self-hosted-cloud.md), #611) and SP-a to SP-e (#614, #615, #616, #621, #630).
- S3b-a to S3b-d: assistants on the cloud host (#623, #624, #627, #628).
- The relay moved to its own app, and sideboard.cloud retired (#610).
- S4's GitHub half: a GitHub App in place of a GitHub token in the workspace, one repo per workspace, and a merge through it needs the person's signature (#688).
- Open web egress; the allowlist is gone (#694).
- The mirrored-workspace design: one workspace on the Mac and the cloud, plan sign-ins, shared MCP servers, in-app deploy and every harness ([self-hosted-cloud.md §22–§27](system/self-hosted-cloud.md), #678).
- H0: a cloud workspace can name any of the seven harnesses. Only Claude and Codex run; the others are refused with the reason (#701).
- F14: the file mirror, in core only and not yet connected to the Mac or the host (#703, #710, #713).
- F15: Claude and Codex sessions and the chat record mirror as appends and resume across folders and CLI versions (#702).
- F12: after the person presses Start copying, the Mac copies its open chats to the cloud host, and the phone reads them with the Mac off (#712). Projects the host's GitHub App does not reach, and projects kept on the Mac, are not copied.
- C8: the phone enrols with the cloud host once, then lists its workspaces with the Mac off (#709).
- C9: the phone shows one list, the same with the Mac on or off: the Mac's chats and the cloud host's workspaces (#714).
- C10: with the Mac off, the phone reads a chat, sends to it and answers its questions. A message or answer for a Mac chat is signed by the phone and waits on the cloud host until the Mac checks it; one for a cloud chat goes to its workspace. Stop works on a cloud chat only (#715).
- Design only: the Mac leading is the only behavior, with no setting, and how work behind a company network is handled ([self-hosted-cloud.md §25.9](system/self-hosted-cloud.md), #718).
- F2: a cloud chat asks its person: questions, permission prompts and plan approval wait for the person's signed answer (#719).
- C4: a workspace's env files go to its cloud copy (#720).
- C5: a cloud workspace runs the repo's setup, and run scripts that only work on the Mac are left for the Mac (#724).
- SL2: cloud Claude runs on the person's Claude plan sign-in (#736). SL3: cloud Codex runs on their ChatGPT sign-in (#737).
- M2: MCP servers connected on the Mac are shared with the cloud by default, with a This Mac only opt-out (#735).
- C12: with the Mac off, a cloud turn's questions, permission prompts and plans are cards in the phone's Needs you (#739).
- C2: a running cloud turn shows in the Mac's chat, takes sends, and can be stopped (#741).
- C11: the phone starts a new cloud chat with the Mac off (#743).
- F11: the Mac fences itself, the cloud host records who leads, the cloud takes over a silent Mac's running work, and the work comes back to the Mac when it returns (#742, #744, #745). The leftovers: a cloud worker wakes its Lead, env files a cloud workspace changed come back through Release, and the phone reads and sends on the side that leads (#746).
- Security: what a cloud turn asks, notes for the Mac, approval cards, an undelivered first message and a chat's auto title stay out of the cloud host's journal (#726, #740, #749, #752); app cards and artifacts ask before sending a message or opening a link, and the phone's card webview is locked down (#725, #730, #732, #733, #734, #738).
- The Mac reconnects again when the cloud host restarts during a reconnect (#748).
- Released in v0.1.401: the Lead walks the person through cloud setup, and Settings → Cloud leads with it (#759); `cloud deploy` on Sprites sees the host start (#758); the phone shows the cloud host inside the Mac that deployed it, once it has an iOS build (#762).
- Released in v0.1.401: fixes from the first two lid-close tests, on 2026-12-27, neither of which ran a cloud turn. Copying had never been started and nothing said so (#761); then no command could run as the agent on a Sprite (#763). A late give-back answer no longer ends the paused turn (#765).
- Released in v0.1.402: the Lead can turn copying chats to the cloud on or off, on a card the person confirms (#764); a partial session is not resumed and never shortens the Mac's (#767, with its tests in #768).
- Released in v0.1.402: New workspace on the desktop no longer asks where (#772), and the phone has one New workspace and New orchestration with the Mac on or off (#777), including an orchestration chat started in the cloud (#770). The Lead can still create a workspace directly in the cloud. A new cloud chat that has not started says why on the phone (#769).
- Released in v0.1.402: a workspace or orchestration chat the person creates while the Mac is off moves to the Mac when it is back (#779, #781).
- Released in v0.1.402: cloud commits carry the Mac's git name and email, after a takeover (#771) and in a new cloud workspace (#778).
- Released in v0.1.402: `sideboard cloud upgrade` moves an existing host to a new release (#773), and messages to the owner of an older host name it (#780).
- Released in v0.1.402: a return to the Mac that keeps failing backs off and says why, and a chat stopped in the cloud arrives stopped (#782); while the cloud works, the takeover banner has one button, Stop cloud and bring it back (#783).
- Released in v0.1.402: with the Mac offline, a phone message to an idle chat can start it in the cloud, after the person allows the copy (#785).
- Released in v0.1.402: a chat that continues in the cloud is one entry, not a second cloud row (#788); 6 cloud workspaces run at once by default (#795); a takeover that finds the cloud full waits in line (#796); work comes back when its cloud machine dies mid-turn (#790).
- Released in v0.1.403: a takeover held by the hourly create limit waits in line too (#798); the cloud's bars are icons by the composer, and a stale Paused after a restart is fixed (#799); the phone's Needs you lists the cloud host's notices, once it has an iOS build (#800).
- F17, released in v0.1.403: command automations can run in the cloud with the Mac off (#801, #802, #804–#812, #815, #818). The person approves each one under Cloud runs. A time normally runs once, on one side; if the two cannot reach each other, one marked safe to run twice may run on both, and any other may not run at all. A run that is not quiet waits in Needs you on the Mac and starts no turn there. An optional Responder, an AI with its own model key, reads the output and uses only the lookups and actions the person approved; each action waits for approval on the phone unless the person chooses Act. It needs a cloud host on Fly Sprites, upgraded, and the current phone app. It is switched on and has not yet run on a real Sprite or phone.
- Phone alerts from the cloud host: the host side is released (#791, #809), and the relay update they need is not live, so the phone gets none.

Stop reaches a running cloud turn, in a Mac chat and on the phone. A Mac chat the cloud is not running still cannot be stopped from the phone with the Mac off. The cloud takes over a silent Mac's running work and hands it back when the Mac returns (F11). No passing lid-close test is recorded, and the return of work created in the cloud (#779, #781) has not been tried on a real Fly or Sprites machine.

Step 4 shipped for Slack only (#671, 2026-12-23): the relay holds a DM or @mention while no Mac is online, in memory, up to 20 per person for 24 hours. It has not been tried on the production relay with a sleeping Mac.

**Done when** the laptop closes, work continues on another host or in Sideboard Cloud, and the phone and the reopened laptop show it. A new user can start a cloud workspace and pay for it without setting up a machine.

### 8. Route to the best agent

Add outcomes to the cost already recorded: merged, reverted, sent back, pushback, replay pass rate. Suggest, then choose, the harness and model per task type, and switch mid-task on a limit or failure.

Each agent sees its real budget and a clock: what it has left for the task, the time elapsed, and whether to finish fast or use what it has. Hard caps stay as backstops.

**Shipped (2026-12-23):** every agent turn starts with the time since the chat's first prompt and its recorded spend, and what is left under a plan cap when one is set (#673). Review skips an agent that is at its usage limit, and says why (#786, v0.1.402). Harness and model suggestion and routing are still open.

**Done when** the lead agent picks a harness from this person's own data and says why, and every agent turn shows its budget and the time elapsed.

### 9. One attention queue

Rank by impact, batch similar decisions, voice answers, drawing on screenshots, App Store and Play listings for the phone.

**Done when** a person clears a day's decisions from the phone in under five minutes.

**Shipped:** a chat that continues in the cloud is one entry, not two (#788, 2026-12-28), and the phone's Needs you lists the cloud host's notices (#800, 2026-12-29, needs an iOS build). Ranking, batching, voice answers, drawing on screenshots and the store listings are still open.

### 10. Triggers from anything

One Triggers list and one settings page for schedules, follow-ups, tickets, GitHub, Slack, and listeners. Add email, calendar, webhooks, Sentry, and PostHog. A Sentry issue can open a workspace that reproduces the error and proposes a fix with proof.

**Done when** a production error becomes a reviewed fix PR without the person starting it.

**Shipped:** command automations run a program on a schedule with no model; quiet output stays quiet and anything else is posted to the chat (#792, 2026-12-28, v0.1.402). They can also run in the cloud with the Mac off (F17, 2026-12-29, v0.1.403; see item 7). The one Triggers list and the new sources are still open.

## Later — 2027

- **The workbench:** an embedded browser with annotation and sign-in import; multi-repo workspaces with linked PRs.
- **Teams (after solo):** a shared fleet, per-person permissions, an audit log, a team queue, and team billing for Sideboard Cloud.
- **Every platform:** Windows and Linux desktop apps.
- **Fewer, general tools:** merge the overlapping read tools (lists, gets, and searches over workspaces, chats, schedules, follow-ups, and tickets) into a few general ones with simple interfaces. Narrow tools with one job, such as `ask_user`, stay.
- **A fleet endpoint** so outside orchestrators can delegate to Sideboard (A2A).

## Not building

- **Sideboard's own model or harness.** Harnesses improve weekly. Sideboard wins by running, measuring, and routing them.

## Decided

2026-12-11, by the owner:

- **Solo developer first, teams later.** Solo work orders Now and Next. Team features stay in Later.
- **Sideboard Cloud is a paid service.** Sideboard may start cloud agents on its own machines and bill for them like any SaaS (item 7 step 3).
- **The lead agent sorts, hands off, and opens PRs on its own** (item 6).

2026-12-14, by the owner:

- **No autonomy dial.** Agents merge, post, and deploy when their prompt or the person says to; the lead and orchestrators answer workers' questions.

## Open questions

1. **Sideboard Cloud's shape:** flat plans or metered usage, and whether a cloud workspace can reach a private network. (The provider is Fly Sprites first, behind a provider interface; self-hosted comes first. See [system/self-hosted-cloud.md](system/self-hosted-cloud.md).)
