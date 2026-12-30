# Sideboard content brand guide for rewriting sideboard.build

**Audience of this guide:** an AI agent that rewrites the whole site. **Audience of the site:** developers and engineering leads who run several coding agents at once and have become the bottleneck: reading the output, checking the claims, deciding what ships. The security lead is a second reader on the Boundary page.

**Repositioned 2026-12-12 by the owner.** The pitch is oversight, not location. Sideboard is "my tool that I use to allow my brain to have the most cognitive oversight of what's going on as possible, without overwhelming me." Amended the same day: orchestration has to be in the message, in the subhead and the body, not the headline. Your agents orchestrate the work, and Sideboard gives you cognitive oversight of that orchestration: a clear picture of the whole orchestrated effort, not only a check on each change. Section 2's positioning, line, and category, and the rules in "Positioning rules" below, replace the earlier local-first pitch. Where an older line in this guide still sells "local", the Positioning rules win.

## 1. Read this first
- The reader is the hero on every page. Sideboard is the guide and enters as the mentor from the board section onward.
- Treat the site as one arc across six pages, not six separate pages.
- Never print AND, BUT or THEREFORE as labels. Write them as natural prose.
- Where a rule below clashes with your instinct, follow the rule.
- Every claim must appear in the Claims ledger (section 5) as allowed. If it is not there, leave it out and list it in your Missing note.

## Positioning rules (2026-12-12)
1. **Lead with orchestration you can keep oversight of.** Your agents orchestrate the work; the person keeps a clear picture of the whole effort without being overwhelmed. Orchestration lives in the subhead and the body, never in the headline. Pair every orchestration capability with how it keeps that picture clear, and never name one without the other:

   | The agents orchestrate | The person keeps the picture |
   |-|-|
   | The lead agent plans, assigns across every harness, follows up, and checks every result (the diff, a worker's "done" against CI and the code) | Needs you: only the decisions, each with its reason |
   | Sub-orchestrators split a large goal | The board and the org chart: the map of the orchestration |
   | Workspaces, one per task in its own git worktree | The board's states, New to Merged |
   | Plans with gates, run only after the person agrees | The plan diagram, current as gates clear |
   | Reviews by a different agent | Verified review findings: the lead checks each one against the code |
   | UI changes | Proof: before and after captures, desktop and phone |
   | Schedules and triggers | The phone: Needs you, Proof, and the diff |

   Oversight here is not only checking each change. It is keeping the whole orchestrated effort in view.
2. **"Local" is a descriptor, never a benefit.** "Your code stays on your Mac", "compute stays here", "always this Mac", "without leaving your machine" and similar lines are not selling points: every local tool (Conductor, Orca, Cursor, Claude Code, the Codex app) can say them. Keep "on your Mac" only where it says what the product is ("for the coding agents on your Mac"). Put where-it-runs facts in setup, privacy, the Boundary page, and a plain "Where it runs" line in comparisons, never in a headline, a lede, or a comparison row of their own.
3. **"One board for every agent" is a feature, not the pitch.** GitHub Agent HQ calls its view "mission control", Antigravity 2.0 calls its desktop app a "command center", and Cursor has an Agents window. Mention the board as a feature after the lead agent.
4. **Cognitive ergonomics is the design principle, not a headline.** Use it only in the category line ("An agent development environment designed for cognitive ergonomics.") and in prose that explains a design choice. Never put it in an `<h1>`, a page title, or a social card title.
5. **No invented numbers.** A figure such as how many agents one person can oversee before overload appears only once it comes from real use. Until then, leave a marked `TODO(person): number from real use` in the draft, never a guess.
6. **The origin is history.** Conductor moving orchestration into a paid cloud is why Sideboard started. It goes below the hero (README "Why it exists", the Home origin section), not in the hero or the lede.

## 2. Story
**Theme:** Oversight of orchestrated agents, with less of your attention. Set by the owner on 2026-12-12 (it replaces Control).

**Master ABT, held word for word. Do not reword it.** (Rewritten 2026-12-12 for the oversight positioning. 2026-12-14: the autonomy dial clause came out with the dial.)
> You run several coding agents at once (Claude Code, Codex, OpenCode, Grok Build, and the Copilot and Antigravity CLIs) and want them to orchestrate more of the work themselves, and if you could keep a clear picture of that whole effort and see only the decisions, with the evidence, then you could hand over more without losing track.
>
> But orchestration multiplies what there is to follow, because plans, sub-orchestrators, workspaces, diffs, CI runs, and review comments pile up across separate chats, and each "done" is one more thing you have to check yourself, so your attention runs out before the agents do.
>
> Imagine overseeing more coding agents with less of your attention, because Sideboard's lead agent plans, assigns, and checks every result, the board and org chart map the whole effort, and only the decisions reach you, with proof attached.

**Positioning (quote exactly):** "For developers and engineering leads who run several coding agents at once, Sideboard is an agent development environment built for orchestration and designed for cognitive ergonomics: your agents orchestrate the work across every harness, a lead agent plans, assigns, and checks every result, and you keep a clear picture of the whole effort and see only the decisions, with proof attached."

**Category:** Sideboard is an ADE (agent development environment) built for orchestration and designed for cognitive ergonomics. The category line, word for word, is "An agent development environment designed for cognitive ergonomics." ADE stays the established term. Orchestration is not repeated in the category line because the subhead already leads with it ("A lead agent orchestrates…"); body prose may say "an ADE built for orchestration". Its parts: the orchestration (a lead agent, sub-orchestrators, workspaces, plans, schedules) paired with the oversight (Needs you, Proof, verified review findings, the board and org chart as the map, the phone), over a file editor, a terminal, and a URL preview on the desktop, a board of the fleet, an orchestrator MCP, and remotes (phone, CLI, MCP). Prefer ADE or agent development environment when naming what Sideboard is; do not use "agent IDE" as the primary category name. Do not write that Sideboard is not an ADE, and do not say it has no editor, terminal, or browser. The desktop has a file editor, a terminal, and a URL preview. The category line sits lower on the first screen, under the lede and the call to action, never in the headline. Other uses of ADE follow Plain words first in section 4.

**Line (the headline):** "Oversee more coding agents with less of your attention." It never mentions orchestration (owner, 2026-12-12: a longer orchestration headline read clunky).

**Subhead:** "A lead agent orchestrates the coding agents on your Mac (Claude Code, Codex, OpenCode, Grok Build, and the Copilot and Antigravity CLIs) and checks every result, so you see only the decisions, with proof attached." Orchestration lives here and in the body.

**Purpose:** Sideboard exists to let coding agents orchestrate the work while giving a developer the most oversight of that orchestration that one mind can hold, without overwhelming it.

**Emotional promise:** Composed. Supporting feelings are Sheltered and Unhurried.

**The ten steps and where they land**

| Step | What it says | Lands on |
|---|---|---|
| 1 Backstory | The Cloud Move: the board that began to order the fleet started moving into a paid cloud. Sideboard began as the open, local answer, then became a way to oversee the fleet. History, not the pitch. | Home origin section, below the hero (claim 11). README "Why it exists". Why local (opening). |
| 2 Heroes | You run several coding agents at once and you are the one who decides what ships. | Home hero. "You" voice on every page. |
| 3 Stakes | You want calm. You fear a "done" that was not done, a stuck agent going unnoticed, and a day spent reading output instead of deciding. | Home. Boundary (what leaves the machine). |
| 4 Disruption | Agents started orchestrating each other, and the work multiplied faster than one person can follow it. | Home (one beat). |
| 5 Antagonist | On Home: every agent's output landing on you, unread and unchecked. Describe it plainly; do not name it. The Rented Control Plane stays the named enemy only on Why local, and the upload wall only on Boundary. | Home (one beat). Why local (named). Boundary (upload wall). |
| 6 Mentor | Sideboard's lead agent plans, assigns, and checks for you, maps the effort on the board, shows its evidence, and brings you only the decisions. | Home. How it works. |
| 7 Journey | From reading every chat to agreeing a plan, watching the map, and answering Needs you: the lead checks, Proof shows the change, and you approve or send back. | How it works. Get started. |
| 8 Victory | Your agents orchestrate more of the work, you keep the whole picture, and you spend your attention only on decisions. Write it as the reader's outcome, not a feature list. | Home (close). Boundary (close). |
| 9 Moral | Closing line of each page, one per page: "Spend your attention on the decisions." (Home) "A boundary anyone can read is a boundary you can trust." "The control room should live where the work does." | Last line of Home or How it works, Boundary, and Why local. |
| 10 Ritual | Open the Board, review the diff, approve, merge. Run the fit test, then install. | Fit test. Get started call to action on every page. |

## 3. Voice
**Dial:** humor 1, respect 5, formality 3, enthusiasm 2, technical depth 4. The reader is technical. Do not gloss worktree, VPN or CLI.

| Trait | Means | Shows up as | Never |
|---|---|---|---|
| Orderly (Ruler/Manager) | State, status and next action first | Short declaratives. Headings that follow the board's states. | Bureaucratic |
| Candid (Ruler/Manager) | Says when Sideboard is the wrong fit | "Use something else if..." Limits beside claims. | Dismissive |
| Grounded (Caregiver/Guardian) | Stays where the work is | Named facts (a routing token and ciphertext) before any adjective | Cold |
| Protective (Caregiver/Guardian) | Protection is a checkable fact | "With no cloud host, Sideboard uploads no repo or secret", with the boundary named | Reassuring |
| Defiant (Outlaw/Revolutionary) | Refuses to rent out the control room, calmly | One named enemy, The Rented Control Plane | Ranting |

**Mechanics**
- Address the reader as "you". Refer to Sideboard in the third person. Use "we" only for origin and stance lines on the site. The README origin line is the founder speaking and uses "I".
- Headings are in sentence case. Board states (New, Draft, Review, Approved, Merged) are capitalised as on the board.
- Use short to medium sentences with one idea each.
- Use numerals. Show a figure only once a real number exists.
- Avoid contractions on the Boundary page and any security-facing copy.
- No exclamation marks and no emoji.
- Use neutral "developers and engineering leads". Assume no team size or seniority.

**Tone by page lead**
- Ruler/Manager leads Home, How it works, Fit test and Get started.
- Caregiver/Guardian leads Boundary. No defiance there.
- Outlaw/Revolutionary leads Why local. Aim defiance only at The Cloud Move and The Rented Control Plane, then close as a Ruler on what the reader controls.

## 4. Terms
**Required**
- **Sideboard:** always capitalised. Never "the Sideboard app".
- **Board:** capitalised when it names the Sideboard board.
- **Grok Build:** the agent formerly called Cursor (renamed 2026-11-30). Use Grok Build in copy. Add "(formerly Cursor)" once per page where a reader may still know the old name, such as a meta description or an FAQ. Code identifiers (`@cursor/sdk`, `CURSOR_API_KEY`, the `cursor` agent kind) keep their names, and Cursor stays the name of the sign-in and git host (Origin).
- **The Rented Control Plane:** always capitalised. Name it once per page.
- **ADE** (agent development environment; also agentic development environment): the category. Sideboard is one, designed for cognitive ergonomics. Prefer ADE or agent development environment when naming what Sideboard is. Do not use "agent IDE" as the primary category name.
- **cognitive ergonomics:** the design principle: as much oversight of the fleet as one mind can hold, without overwhelming it. It appears in the category line and in prose that explains a design choice, never in a headline (Positioning rules, rule 4).
- **lead agent** (or "the lead"): the one standing agent per person that plans, assigns, checks, triages, and reports. Lowercase, as in the app's docs. Name it before any other feature, paired with Needs you.
- **orchestration, orchestrate:** plain words now, fine on the first screen. The agents orchestrate; Sideboard gives the person oversight of that orchestration. Do not write that the person orchestrates.
- **sub-orchestrator, org chart:** as in the app. The board and the org chart together are "the map of the orchestration".
- **Needs you, Proof:** capitalised as in the app. Needs you is the list of decisions waiting on the person. Proof is the before and after captures of the window under test, on the desktop and the phone, with Approve and Send back.
- **orchestration wedge:** the older name for the shape inside the category. Use it only in docs that already carry it. A file editor, a terminal, and a URL preview on the desktop, a board of the fleet, an orchestrator MCP, and remotes (phone, CLI, MCP). Each task gets its own git worktree, and several agents can share it. Agents run on this Mac, and in the optional cloud preview while it is offline (a descriptor, not a benefit; claim 3). `attach` drops you back into the same agent session in your terminal.

**Plain words first.** These terms are accurate but insider. Keep them out of the headline, the lede, page titles, and social card titles. The one exception is the category line, word for word, lower on the first screen and at the top of the README. Use the rest in comparisons, the FAQ, and docs.

| Insider | Plain |
|---|---|
| ADE, agent development environment | only in the category line on the first screen; name it freely lower down |
| orchestration tier | your agents orchestrate the work |
| orchestration tier, orchestration wedge | an agent that manages your other agents |
| harness | name the tools: Claude Code, Codex, OpenCode, Grok Build, and the Copilot and Antigravity CLIs |
| the checkout is the unit | each task gets its own git worktree |
| `attach` returns to the harness session | jump back into the same Claude Code session in your terminal |
| fleet orchestrator | a lead agent that plans, assigns, and checks the rest (one board for every agent is a feature, not the pitch) |

**Prohibited**
- Reassurance language: "rest easy", "totally safe", "don't worry".
- Attacks on the reader's own governance, review gates or corporate rules. Show how Sideboard works inside them.
- A category phrase that puts Sideboard outside an ADE or an agent development environment, or that calls it a cloud sandbox, a CMS, or an embedded editor.
- Using "agent IDE" as the standing category name for Sideboard (ADE is primary).
- A sentence that says Sideboard has no editor, terminal, or browser. The desktop has a file editor, a terminal, and a URL preview.
- Hype words, exclamation marks and emoji.
- "Local" as a selling point: "your code stays on your Mac", "compute stays here", "always this Mac", "without leaving your machine" in a headline, lede, call to action, or comparison row (Positioning rules, rule 2).
- "Cognitive ergonomics" in a headline or title.

## 5. Claims ledger

**Allowed. Carry as written and add nothing.**
1. The positioning statement, the headline, the subhead, and the category line in section 2.
2. "Without a cloud host, agents, worktrees, repos, and secrets stay on the Mac, and the phone reaches it through a relay that carries a routing token and ciphertext." Never drop "Without a cloud host". No independent attestation is behind it, so state the boundary beside it. Do not write that nothing else leaves the machine: the agents call their vendors, and push alerts carry the Mac's name.
3. Where it runs, the plain line: "Sideboard runs on your Mac. An optional cloud preview in your own Fly account can run Claude and Codex chats while the Mac is offline." A where-it-runs fact: setup, privacy, Boundary, and "Where it runs" lines only (Positioning rules, rule 2). With no cloud host, Sideboard uploads no repo or secret.
4. Each agent gets its own git worktree.
5. The Board runs New, Draft, Review, Approved, Merged.
6. The CLI handles mechanical control at no token cost. The phone, MCP and Slack reach the same Mac.
7. Sideboard is open source (Apache-2.0).
8. Apple Silicon Macs only. State this wherever platform fit matters.
9. What Sideboard leads with: agents orchestrate the work, and the person keeps oversight of it. A lead agent plans the work, assigns it across Claude Code, Codex, OpenCode, Grok Build, and the Copilot and Antigravity CLIs, and checks every result (a worker's diff and its claims against CI and the code), and the person sees only the decisions, with proof. Do not call it the only one.
10. Sideboard is an ADE (agent development environment) built for orchestration and designed for cognitive ergonomics: the orchestration (lead agent, sub-orchestrators, workspaces, plans, schedules) paired with the oversight (Needs you, Proof, verified review findings, the board and org chart, the phone), over a board of every agent, an orchestrator MCP, a phone app, and a CLI, with a file editor, a terminal, and a URL preview on the desktop. Agents run on this Mac, and in the optional cloud preview (claims 3 and 19; a descriptor).
11. Origin: when Conductor started moving agent orchestration into a paid cloud, we built a local one. Use "started moving", not "moved": the Conductor Mac app still runs on local worktrees, and a Cloud shutdown was announced and withdrawn in November 2026. History, not the pitch: put it below the Home hero and in the README's "Why it exists", not in a headline or a lede.
12. Sideboard uses the agent subscriptions you already pay for (bring your own subscription). Never the lead (see No-go below).
13. Needs you shows the decisions waiting on the person across every agent, with the reason, on the desktop and the phone.
14. Proof shows before and after captures of the window under test, on the desktop and the phone, with Approve and Send back. Approve is a note to that chat, not a merge.
15. Checked review findings: a different agent reviews, the lead checks each blocking finding against the code, and only the findings that hold up go back to the worker.
16. Sub-orchestrators: an orchestrator can start sub-orchestrators that report to it. The org chart shows every orchestrator, its sub-orchestrators, and each workspace and agent under them.
17. Plans: an orchestration drafts a plan with gates (a check command, CI green, an approving review, optionally from a different harness), runs it only after the person agrees, and the plan diagram stays current as gates clear and steps start.
18. Schedules and triggers: automations, follow-ups, GitHub wakes, Slack, and repo listeners can start work while the person is away.
19. The optional cloud preview, in the person's own Fly account, lets the phone start and continue Claude and Codex chats while the Mac is offline, after they tap Add this phone once with the Mac on. Say what is copied and when, from [cloud-preview.md](../cloud-preview.md): remote MCP servers once the host is approved; open chats, changed files, unpushed commits, env files with their secrets, and the git name and email after Start copying (copying turned on by an orchestrator, or before the button covered idle workspaces, sends an idle workspace's changed files and unpushed commits only after one more yes; its env files, secrets included, are copied without it). The Mac's Claude and ChatGPT sign-ins are not copied; the person signs the cloud in separately. Call it a preview. It is a fact for setup, privacy, and Boundary pages, not a selling point.

**Needs proof that does not exist yet. Leave out until it does.**
- Who uses Sideboard, usage numbers, customer outcomes or testimonials.
- Any security certification, audit or review.
- Time saved, speed or cost figures.
- How many agents one person can oversee before overload. Leave `TODO(person): number from real use` until a real figure exists.
- "Safe to trust because open source."
- Independent confirmation of "the only" or of what leaves the machine.
- That the cloud preview takes over work that was running when the Mac went offline.

**No-go**
- Implying rivals lack an orchestrator an agent can see.
- Comparative claims beyond what only Sideboard does.
- Guarantees or offers.
- Support for any platform other than Apple Silicon Macs.
- Table-stakes features as the lead: parallel worktrees, bring-your-own-subscription, a mobile companion, bots, one board for every agent, and running locally.
- Running against a VPN-only API. Every rival already does that.

## 6. Page-by-page beat sheet
Each page carries one ABT beat, one Moral line and one next action. None repeats another page's Backstory, and the call to action always follows the resolution.

**Home** (Ruler/Manager). Steps 1 (one line) to 7 and 9.
1. Open on the headline and the subhead in section 2, then the call to action, then the category line.
2. Write one factual "But": orchestration multiplies what there is to follow, with its cause.
3. Show the orchestration and the oversight as pairs (Positioning rules, rule 1): the lead agent with Needs you first, then sub-orchestrators with the board and org chart as the map, plans with the plan diagram, reviews with verified findings, and changes with Proof.
4. The "Why it exists" section carries the origin (claim 11). Leave the full Cloud Move and The Rented Control Plane to Why local.
5. Close on the reader's attention ("Spend your attention on the decisions."), then the Get started call to action.

**How it works** (Ruler/Manager). Step 6.
- Walk the journey: worktree per agent, the Board states, the CLI, then phone, MCP and Slack reaching the same Mac.
- Sections follow the Board states.

**Boundary: what stays on your machine** (Guardian). Steps 3, 5, 7 and 8.
1. One recognising line.
2. Lead the "But" on the upload wall and on not being able to say what leaves the machine.
3. State the checkable facts: with no cloud host, Sideboard uploads no repo or secret and the relay carries a routing token and ciphertext (claim 2). For the cloud preview, name what is copied and when (claim 19).
4. Close on the reader's outcome: you can tell your security lead exactly what leaves.
5. Moral: "A boundary anyone can read is a boundary you can trust."

**Why local** (Outlaw hook, Ruler close). Steps 1, 4, 5 and 8.
1. Open with a one-line hook.
2. Tell The Cloud Move. Name The Rented Control Plane once. Show calm defiance.
3. Close on what the reader controls: "The control room should live where the work does."

**Fit test, "Use something else if..."** (Candid). Step 9.
- A plain list of when Sideboard is the wrong choice.
- It must include Apple Silicon Macs only.
- Add other cases only if the records state them. Never invent them.

**Get started / docs** (Ruler/Manager). Step 9.
- Setup steps.
- End on the ritual: open the Board, review the diff, approve, merge.
- Take commands and steps only from real product material. If none is supplied, flag it and do not invent any.

## 7. On-brand and off-brand examples
Illustrations, not approved copy. Never reuse their wording as a claim you have not checked.

| Where | On-brand | Off-brand | Why |
|---|---|---|---|
| Home hero | Oversee more coding agents with less of your attention. | Take control of your AI chaos and supercharge your whole team! | The reader's situation first, no hype. |
| Home hero | A lead agent plans and assigns the work, and checks each worker's "done" against CI before it reaches you. | Your code never leaves your Mac. | Every local tool can say the second. Lead with orchestration paired with oversight. |
| Feature list | Sub-orchestrators split the goal; the board and org chart map it. | Sub-orchestrators, plans, and schedules. | Every orchestration capability comes with how the person keeps the picture. |
| Comparison | Where it runs: Sideboard runs on your Mac. An optional cloud preview in your own Fly account can run Claude and Codex chats while the Mac is offline. | Compute: Always this Mac | Where it runs is a plain fact line, not a selling row. |
| Boundary | Without a cloud host, your repos and secrets stay on your Mac. The relay carries a routing token and ciphertext. | Don't worry, your code is totally safe with us. | Protective, not reassuring. |
| Why local | Your control room shouldn't come with a subscription and an upload wall. | Cloud agent tools are a scam and their users are being fleeced. | Defiant, not ranting. |
| Launch note | Each agent now gets its own git worktree. Open the Board to see them. | Huge news! Sideboard just changed everything! | Candid and Grounded. |

## 8. Instructions for the rewriting agent
1. **Inputs you need.** The current sideboard.build page list and copy, the real setup steps and commands, and the licence text. If any is missing, write around it and list it under Missing. Never invent commands, URLs, numbers or contact routes.
2. **Order of work.** Home. Then How it works and Get started. Then Boundary, Why local and the Fit test. Then a consistency pass across all pages.
3. **Page rules.**
   - The headline on the first screen of every page shows the reader's situation before any Sideboard claim. On Home, the subhead in section 2 follows it in the lede, and the origin (claim 11) sits below the hero.
   - The first screen of every page, and the top of the README, must read cleanly to someone who has never heard "ADE" or "harness". Apply the Plain words first table in section 4.
   - Each page has one ABT beat, one Moral line and one call to action, placed after the resolution.
   - The Rented Control Plane appears at most once per page.
   - Keep every limit (Apple Silicon only, the fit test) beside the claim it limits.
4. **Claims.** Use only section 5's allowed list. Add no testimonials, "who else uses it", numbers or certifications.
5. **Language.** Apply sections 3 and 4 on every page. Use one name (Sideboard), one enemy name, and plain words on the first screen. Name the category (ADE / agent development environment) below the first screen, in comparisons, and in the FAQ.
6. **Answer-ready writing.** Give each key claim a one or two sentence answer that stands alone with its limit attached. A named fact beats an adjective.
7. **Final check before returning.** No exclamation marks, emoji or reassurance language. No [bracketed] fill-ins. "Sideboard" spelled consistently. Master ABT clauses whole where used. Every claim traces to section 5. Every call to action follows its resolution.
8. **Return** each page's copy, then a Missing note listing every fact you could not source.
