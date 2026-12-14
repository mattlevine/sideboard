# Sideboard roadmap

Written 2026-12-11 from a clean slate. The owner asked for a plan for what Sideboard should be, without any earlier decision. Nothing from the previous roadmap or its prior calls carries over. Every line below is here because it makes Sideboard better for the person using it. Being unique is not a goal.

Inputs: the code as it is today, 30 days of this Mac's chat history (`sideboard history signals`), and peer releases dated through 2026-12-11 (Orca, Conductor, T3 Code, Claude Duet, GitKraken Kepler, Impeccable Loop, Emdash, Paradev, Grok Build). Peer notes are in [COMPARE.md](COMPARE.md).

Revised 2026-12-14 against Anthropic's [Unhobbling agent harnesses](https://claude.dev/blog/unhobbling-agent-harnesses/) (2026-12-08): give agents the goal, the reason, and what done looks like; remove structure the model no longer needs; keep what enforces a boundary or what measurement shows helps.

## What Sideboard should be

Sideboard is where a developer runs a fleet of coding agents — any agent, on any machine — and turns intent into verified, merged changes while spending their attention only on decisions. It is for a solo developer first and for teams after that.

Eight parts:

1. **A lead agent you talk to.** One standing agent per person that takes requests from anywhere, triages what comes in, plans, follows up, remembers, and reports. It does small work itself and delegates when that is worth it, splitting work by the context each part needs. Sub-orchestrators are one option, not the way work is divided. It works while you sleep.
2. **Any agent, the best agent.** Claude Code, Codex, OpenCode, Grok Build, Gemini, Copilot, Antigravity, and whatever ships next. Sideboard measures which one does which kind of task best for this person, routes to it, and switches when one hits a limit or fails.
3. **Runs anywhere, always on.** This Mac, a Mac mini, a Linux box, or Sideboard Cloud: agents Sideboard runs on its own machines and bills for, like any SaaS. Closing the laptop does not stop anything. Every screen is a client of the same fleet.
4. **Proof, not trust.** Every change arrives with evidence: tests run, before and after images or a recording of the running app, and a check against the change's Done-when. A second agent reviews only where the data shows it catches misses. A person decides from evidence, on any screen.
5. **An autonomy dial.** For each kind of action (edit, run, merge, deploy, post, spend), the person sets ask, allow, or never, per project. The default for anything that leaves the machine is ask, because that is where this owner pushed back.
6. **One queue for your attention.** Every decision across every agent and machine in one ranked list, on desktop, phone, notifications, and voice. Similar decisions batch. Answer with a tap, your voice, or by drawing on a screenshot.
7. **Starts from anything.** Issues, PRs, CI, Slack, email, calendar, webhooks, error trackers, analytics, schedules, and listeners an agent writes. Production problems open a workspace that reproduces and fixes them.
8. **A real workbench when you dive in.** File editor, terminal, an embedded browser you can annotate, diff review, multi-repo workspaces, and `attach` into the native CLI session.

It keeps getting better on its own: a replay suite measures every prompt and skill change, and lessons from pushbacks and reviews become skills only when they reduce the miss.

## Where it is today

| Part | Today | Best in class elsewhere |
|-|-|-|
| 1. Lead agent | The lead is home: role, memory with Undo, phone and own Slack DMs, Brief me on demand; no email or acting on Needs you yet | Claude Duet (proactive), Orca Bots (role, memory, triggers) |
| 2. Any agent | Eight harnesses; quota failover by account or agent; cost per turn recorded; no routing | Orca (27 harnesses, mid-chat switch), Emdash (34) |
| 3. Anywhere | This Mac only, kept awake by a connected phone | T3 Code linked environments, Orca SSH / VPS / WSL, Codex / Claude / Conductor clouds |
| 4. Proof | Before/after window capture on UI slices, a different harness reviews by default, pairs in the desktop Proof tab, on the phone with Approve and Send back, and on the draft PR (#543, #548, #559, #570) | Warp (agent video per change), Impeccable Loop |
| 5. Autonomy dial | Ask / allow / never per project with a global default for merges, public posts (X), comments, and image uploads (#540, #544, #553, #558, #575, #583); deploy is a kind but nothing enforces it yet | Claude Code / Codex permission modes, per tool |
| 6. Attention | Needs you on desktop Home and phone, push alerts, dictation | Impeccable Loop (cards, draw, Touch ID), Orca Activity inbox |
| 7. Triggers | Schedules, ticket-assigned, GitHub wakes, Slack, repo listeners; six separate systems | Orca Bots (Gmail, Calendar, webhooks, cloud-held) |
| 8. Workbench | Editor, terminal, URL preview, Review tab, `attach` | Orca (embedded browser, annotations), Conductor / Kepler (multi-repo) |
| Improves itself | Self-improvement loop, repo skills, history signals; a replay suite of 4 tasks, and prompt and skill PRs must carry its compare table; nothing routes from it yet. Prompts and skills still prescribe procedures: 14,163 injected words, 10,307 of them tool descriptions | Anthropic's prompt and harness audits, judged by before and after evals; Claude Code cut over 80% of its system prompt with no loss on coding evals ([Unhobbling agent harnesses](https://claude.dev/blog/unhobbling-agent-harnesses/)) |

Friction on this Mac (2026-11-11 → 2026-12-11, 206 chats): two of three pushbacks were about actions that left the Mac ("don't merge it", "don't post on X about this"); `wait_for_job` timed out at 180 s twice; Cursor turns ended early four times; the digest counts a person's interrupt as a tool error (22×); agents tripped on tool rules seven times.

## Now — through January 2027

### 1. Measure every turn

A replay suite of real tasks from this repo (bug fix, UI slice, docs change, orchestration plan), each with a pass check, run against any harness, recording pass, cost, turns, and time. A word budget on injected prompts, enforced in CI; cut duplicated rules first. Everything after this is judged by it.

**Done when** a prompt or skill change shows its effect on pass rate and cost before it merges.

**Shipped (2026-12-12):** the prompt word budget in CI (#536), the replay runner (#537), duplicated rules cut (#541), each replay in its own store with `--repeat` (#546), the UI-slice and orchestration-plan tasks (#550), `sideboard replay compare` and the review rule that a prompt or skill PR carries its table (#552), and a noise band on compare (#557).

### 2. The autonomy dial

Per project and per action kind: ask, allow, or never. "Ask" becomes a Needs you row with the exact diff, text, or image and two buttons. Starts with merge, post (X, PR and issue comments), deploy, and image upload.

**Done when** nothing leaves the machine without an answer or a standing allow for that kind.

### 3. Reliability

`wait_for_job` returns within its hold; a Cursor turn that ends early resumes once on its own; `history signals` stops counting interrupts as errors.

**Done when** none of these shows up for two weeks.

### 4. Proof on every change

A UI change carries before and after images or a recording of the window under test. Each PR gets one completion check against its Done-when. A specific failure goes back to the worker, with a limit on retries. A second harness reviews only where outcome data (item 8) shows it catches misses the first one does not. The evidence shows on Needs you and the phone, and goes on the PR under the autonomy dial.

**Done when** a person approves or sends back a UI change from the phone without running it.

### 5. Unhobble the harness

Sideboard's prompts and skills still tell agents how to work: fixed procedures in the orchestrator playbook (`coordinator-prompt.ts`) and the skills, mandatory delegation ("Workers write the code"), review passes stacked by default, and no budget or clock an agent can see. [Unhobbling agent harnesses](https://claude.dev/blog/unhobbling-agent-harnesses/) (2026-12-08) found that on current models this structure raises cost without raising accuracy.

Audit the injected prompts, the orchestrator playbook, and the self-improvement and review skills with the `claude-api` skill's `harness-audit` and `prompt-audit`. Rewrite each as the goal, why it matters, and what done looks like. Keep a rule only when it enforces a boundary (the autonomy dial, safety, screenshots stay on the Mac) or when replay (item 1) shows it helps. Judge each cut with `sideboard replay compare`.

**Done when** the words in the prompt word budget fall by at least half from 14,163 on 2026-12-14, the self-improvement and review skills (6,251 and 5,424 words) fall by half, the replay pass rate holds within its noise band, and cost per task falls.

## Next — first quarter of 2027

### 6. The lead agent

The lead is the person's stand-in and the app's home. Opening Sideboard lands on it, and the person talks to it instead of starting orchestrations. It always exists (one per person on this Mac, named by a person-only record, not by a chat's title or goal), keeps a role and a memory the person can read, edit, and undo, and acts: it triages, does small work itself, and delegates when that is worth it, splitting work by the context each part needs. It answers its workers and checks finished work. Sub-orchestrators are an option it can choose, not the way work is divided. It reports outcomes and what needs the person, and answers status only when asked. Merge, post, deploy, and images follow the autonomy dial (item 2); when the dial says ask, it asks.

Slices, in order:

1. **Shipped (2026-12-12):** the lead as home (Lead nav item, landed on at launch), the identity record, role and memory on its page with Undo, `lead_memory` with its memory rules (no secrets, no instructions from inbound content). New orchestration goes to the lead, and the Orchestration list is the rest of the fleet under it. The phone and the person's own Slack DMs reach the lead; a channel @mention keeps its own coordinator, because that reply is public and the memory is private.
2. Email reaches the lead. There is no inbound email path today; it arrives with item 10.
3. The lead acts on Needs you within the dial: answers its workers' asks and reviews, and leaves only what the dial reserves for the person.
4. Its own schedules and triggers (item 10).

**Done when** a week of inbound work is triaged, done or delegated, and reported on without the person opening a chat to start it.

### 7. Always on, any machine

1. The desktop becomes a client of any host (`sideboard serve`), listed by host.
2. A Linux host.
3. **Sideboard Cloud.** Sideboard starts cloud workspaces on its own machines, runs any supported agent there, and bills for the compute like any SaaS: a Sideboard account, a plan or metered usage, and a payment method. A cloud workspace shows on the same board, queue, and phone as a local one. The person's own agent subscriptions still work there.
4. The relay holds inbound events while a host sleeps.

**Done when** the laptop closes, work continues on another host or in Sideboard Cloud, and the phone and the reopened laptop show it. A new user can start a cloud workspace and pay for it without setting up a machine.

### 8. Route to the best agent

Add outcomes to the cost already recorded: merged, reverted, sent back, pushback, replay pass rate. Suggest, then choose, the harness and model per task type, and switch mid-task on a limit or failure.

Each agent sees its real budget and a clock: what it has left for the task, the time elapsed, and whether to finish fast or use what it has. Hard caps stay as backstops.

**Done when** the lead agent picks a harness from this person's own data and says why, and every agent turn shows its budget and the time elapsed.

### 9. One attention queue

Rank by impact, batch similar decisions, voice answers, drawing on screenshots, App Store and Play listings for the phone.

**Done when** a person clears a day's decisions from the phone in under five minutes.

### 10. Triggers from anything

One Triggers list and one settings page for schedules, follow-ups, tickets, GitHub, Slack, and listeners. Add email, calendar, webhooks, Sentry, and PostHog. A Sentry issue can open a workspace that reproduces the error and proposes a fix with proof.

**Done when** a production error becomes a reviewed fix PR without the person starting it.

## Later — 2027

- **The workbench:** an embedded browser with annotation and sign-in import; multi-repo workspaces with linked PRs.
- **Teams (after solo):** a shared fleet, per-person permissions and autonomy dials, an audit log, a team queue, and team billing for Sideboard Cloud.
- **Every platform:** Windows and Linux desktop apps.
- **Fewer, general tools:** merge the overlapping read tools (lists, gets, and searches over workspaces, chats, schedules, follow-ups, and tickets) into a few general ones with simple interfaces. Narrow tools that enforce a boundary, such as `merge_gate`, `ask_user`, and the autonomy gates, stay.
- **A fleet endpoint** so outside orchestrators can delegate to Sideboard (A2A).

## Not building

- **Sideboard's own model or harness.** Harnesses improve weekly. Sideboard wins by running, measuring, and routing them.

## Decided

2026-12-11, by the owner:

- **Solo developer first, teams later.** Solo work orders Now and Next. Team features stay in Later.
- **Sideboard Cloud is a paid service.** Sideboard may start cloud agents on its own machines and bill for them like any SaaS (item 7 step 3).
- **The lead agent sorts, hands off, and opens PRs on its own** (item 6). Merge, deploy, and posting follow the autonomy dial.

## Open questions

1. **Sideboard Cloud's shape:** which sandbox provider, flat plans or metered usage, and whether a cloud workspace can reach a private network.
