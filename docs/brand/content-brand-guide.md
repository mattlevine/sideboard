# Sideboard content brand guide for rewriting sideboard.build

**Audience of this guide:** an AI agent that rewrites the whole site. **Audience of the site:** Local Fleet Developers and Engineering Leads. The security lead is a second reader on the Boundary page.

## 1. Read this first
- The reader is the hero on every page. Sideboard is the guide and enters as the mentor from the board section onward.
- Treat the site as one arc across six pages, not six separate pages.
- Never print AND, BUT or THEREFORE as labels. Write them as natural prose.
- Where a rule below clashes with your instinct, follow the rule.
- Every claim must appear in the Claims ledger (section 5) as allowed. If it is not there, leave it out and list it in your Missing note.

## 2. Story
**Theme:** Control. This is a recommendation from the saved Brand Story, and the owner may challenge it.

**Master ABT, held word for word. Do not reword it.**
> You run several coding agents on your Mac, often inside a corporate network, and want to see and steer all of them at a glance, and if your whole fleet showed up on one board that never left your network, then you could steer every task without hopping between terminals or uploading a thing.
>
> But you feel scattered and shut out, because each agent lives in its own terminal with nothing showing which ones are working, stuck or waiting on you, and cloud agent workspaces ask your code and secrets to leave your network before they will work.
>
> Imagine the calm you'll feel watching every agent move from New to Merged on one board, because Sideboard gives each its own git worktree and keeps your agents, repos and secrets on your own Mac, where you can steer the fleet from your desk, your phone or the CLI.

**Positioning (quote exactly):** "For developers and engineering leads who run coding agents on their own Mac, Sideboard is the only local-first, open-source fleet orchestrator that keeps your agents, repos and secrets on your own network, unlike cloud sandboxes that ask you to rent the control room."

**Category:** Sideboard is an ADE (agent development environment) whose wedge is the orchestration tier: a file editor, a terminal, and a URL preview on the desktop, a kanban of the fleet, an orchestrator MCP, and remotes (phone, CLI, MCP), without design mode, an embedded browser, or moving compute off this machine. Prefer ADE or agent development environment when naming what Sideboard is; do not use "agent IDE" as the primary category name. Do not write that Sideboard is not an ADE, and do not say it has no editor, terminal, or browser. The desktop has a file editor, a terminal, and a URL preview. The category is for positioning and for readers past the first screen. It is not opening copy: see Plain words first in section 4.

**Line:** "Orchestrate your coding agents without leaving your machine."

**Purpose:** Sideboard exists to help developers who work beside AI agents feel in command of their own desk.

**Emotional promise:** Composed. Supporting feelings are Sheltered and Unhurried.

**The ten steps and where they land**

| Step | What it says | Lands on |
|---|---|---|
| 1 Backstory | The Cloud Move: the board that began to order the fleet started moving into a paid cloud. Sideboard began as the open, local answer. | Home hero lede, one line (claim 11). README top. Why local (opening). |
| 2 Heroes | You run several agents on your own Mac and are accountable for where your code goes. | Home hero. "You" voice on every page. |
| 3 Stakes | You want calm. You fear a stuck agent going unnoticed, and not being able to tell your security lead what leaves the machine. | Home. Boundary. |
| 4 Disruption | Agents multiplied faster than any way to see them, then the board started moving to a paid cloud. | Home (one beat). Why local. |
| 5 Antagonist | The Rented Control Plane. Its forms are terminal sprawl and the upload wall. | Why local (named). Boundary (upload wall). Home (terminal sprawl, one beat). |
| 6 Mentor | Sideboard sets the order, keeps what is sensitive home, and names its enemy calmly. | Home. How it works. |
| 7 Journey | From hopping between terminals to a Board running New, Draft, Review, Approved, Merged. | How it works. Get started. |
| 8 Victory | You see the whole fleet and can say what leaves the machine. Write it as the reader's outcome, not a feature list. | Boundary (close). Home (close). |
| 9 Moral | Closing line of each page, one per page: "A fleet you can see is a fleet you can command." "A boundary anyone can read is a boundary you can trust." "The control room should live where the work does." | Last line of Home or How it works, Boundary, and Why local. |
| 10 Ritual | Open the Board, review the diff, approve, merge. Run the fit test, then install. | Fit test. Get started call to action on every page. |

## 3. Voice
**Dial:** humor 1, respect 5, formality 3, enthusiasm 2, technical depth 4. The reader is technical. Do not gloss worktree, VPN or CLI.

| Trait | Means | Shows up as | Never |
|---|---|---|---|
| Orderly (Ruler/Manager) | State, status and next action first | Short declaratives. Headings that follow the board's states. | Bureaucratic |
| Candid (Ruler/Manager) | Says when Sideboard is the wrong fit | "Use something else if..." Limits beside claims. | Dismissive |
| Grounded (Caregiver/Guardian) | Stays where the work is | Named facts (a routing token and ciphertext) before any adjective | Cold |
| Protective (Caregiver/Guardian) | Protection is a checkable fact | "Nothing is uploaded", with the boundary named | Reassuring |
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
- **ADE** (agent development environment; also agentic development environment): the category. Sideboard is one. Its wedge is the orchestration tier. Prefer ADE or agent development environment when naming what Sideboard is. Do not use "agent IDE" as the primary category name.
- **orchestration wedge:** the shape inside that category. A file editor, a terminal, and a URL preview on the desktop, a kanban of the fleet, an orchestrator MCP, and remotes (phone, CLI, MCP). Each task gets its own git worktree, and several agents can share it. Compute stays on this Mac. The desktop has a file editor, a terminal, and a URL preview. `attach` drops you back into the same agent session in your terminal.

**Plain words first.** These terms are accurate but insider. Keep them out of the first screen, page titles, social cards, and the top of the README. Use them in comparisons, the FAQ, and docs.

| Insider | Plain |
|---|---|
| ADE, agent development environment | leave it off the first screen; name the category lower down |
| orchestration tier, orchestration wedge | an agent that manages your other agents |
| harness | name the tools: Claude Code, Codex, OpenCode, Grok Build |
| the checkout is the unit | each task gets its own git worktree |
| `attach` returns to the harness session | jump back into the same Claude Code session in your terminal |
| fleet orchestrator | one board for every agent |

**Prohibited**
- Reassurance language: "rest easy", "totally safe", "don't worry".
- Attacks on the reader's own governance, review gates or corporate rules. Show how Sideboard works inside them.
- A category phrase that puts Sideboard outside an ADE or an agent development environment, or that calls it a cloud sandbox, a CMS, or an embedded editor.
- Using "agent IDE" as the standing category name for Sideboard (ADE is primary).
- A sentence that says Sideboard has no editor, terminal, or browser. The desktop has a file editor, a terminal, and a URL preview.
- Hype words, exclamation marks and emoji.

## 5. Claims ledger

**Allowed. Carry as written and add nothing.**
1. The positioning statement and the line in section 2.
2. "Only a routing token and ciphertext leave the machine." Carried unchanged, with no independent attestation behind it, so state the boundary beside it.
3. Agents, repos and secrets stay on your own Mac and network. Nothing is uploaded.
4. Each agent gets its own git worktree.
5. The Board runs New, Draft, Review, Approved, Merged.
6. The CLI handles mechanical control at no token cost. The phone, MCP and Slack reach the same Mac.
7. Sideboard is open source (Apache-2.0).
8. Apple Silicon Macs only. State this wherever platform fit matters.
9. What only Sideboard does: a local global board, plus an orchestrator other agents can drive over MCP.
10. Sideboard is an ADE (agent development environment) built around orchestration: one board for every agent, an agent that manages the others over MCP, a phone app, and a CLI, with a file editor, a terminal, and a URL preview on the desktop. Compute stays on this Mac. This is a positioning fact, not required wording. Say it in plain words (section 4), and name the category below the first screen.
11. Origin: when Conductor started moving agent orchestration into a paid cloud, we built a local one. Use "started moving", not "moved": the Conductor Mac app still runs on local worktrees, and a Cloud shutdown was announced and withdrawn in November 2026. This is the strongest hook. Put it on the first screen of Home and at the top of the README.
12. Sideboard uses the agent subscriptions you already pay for (bring your own subscription). Never the lead (see No-go below).

**Needs proof that does not exist yet. Leave out until it does.**
- Who uses Sideboard, usage numbers, customer outcomes or testimonials.
- Any security certification, audit or review.
- Time saved, speed or cost figures.
- "Safe to trust because open source."
- Independent confirmation of "the only" or of what leaves the machine.

**No-go**
- Implying rivals lack an orchestrator an agent can see.
- Comparative claims beyond what only Sideboard does.
- Guarantees or offers.
- Support for any platform other than Apple Silicon Macs.
- Table-stakes features as the lead: parallel worktrees, bring-your-own-subscription, a mobile companion, bots.
- Running against a VPN-only API. Every rival already does that.

## 6. Page-by-page beat sheet
Each page carries one ABT beat, one Moral line and one next action. None repeats another page's Backstory, and the call to action always follows the resolution.

**Home** (Ruler/Manager). Steps 1 (one line) to 7 and 9.
1. Open on the Board: every agent, its task, its state.
2. Follow the headline with the origin line (claim 11) in the lede, then the local-only fact as the Guardian proof.
3. Write one factual "But" on terminals, with its cause.
4. The "Why it exists" section may expand the origin. Leave the full Cloud Move and The Rented Control Plane to Why local.
5. Close on what the reader controls, then the Get started call to action.

**How it works** (Ruler/Manager). Step 6.
- Walk the journey: worktree per agent, the Board states, the CLI, then phone, MCP and Slack reaching the same Mac.
- Sections follow the Board states.

**Boundary: what stays on your machine** (Guardian). Steps 3, 5, 7 and 8.
1. One recognising line.
2. Lead the "But" on the upload wall and on not being able to say what leaves the machine.
3. State the checkable facts: nothing is uploaded, and a routing token and ciphertext are all that leave.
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
| Home hero | Every agent, its task, its state, on one board on your own Mac. | Take control of your AI chaos and supercharge your whole team! | State first, no hype. |
| Boundary | Your repos and secrets stay on your Mac. A routing token and ciphertext are the only things that leave. | Don't worry, your code is totally safe with us. | Protective, not reassuring. |
| Why local | Your control room shouldn't come with a subscription and an upload wall. | Cloud agent tools are a scam and their users are being fleeced. | Defiant, not ranting. |
| Launch note | Each agent now gets its own git worktree. Open the Board to see them. | Huge news! Sideboard just changed everything! | Candid and Grounded. |

## 8. Instructions for the rewriting agent
1. **Inputs you need.** The current sideboard.build page list and copy, the real setup steps and commands, and the licence text. If any is missing, write around it and list it under Missing. Never invent commands, URLs, numbers or contact routes.
2. **Order of work.** Home. Then How it works and Get started. Then Boundary, Why local and the Fit test. Then a consistency pass across all pages.
3. **Page rules.**
   - The headline on the first screen of every page shows the reader's situation or the Board's state before any Sideboard claim. On Home, the origin line (claim 11) follows it in the lede.
   - The first screen of every page, and the top of the README, must read cleanly to someone who has never heard "ADE" or "harness". Apply the Plain words first table in section 4.
   - Each page has one ABT beat, one Moral line and one call to action, placed after the resolution.
   - The Rented Control Plane appears at most once per page.
   - Keep every limit (Apple Silicon only, the fit test) beside the claim it limits.
4. **Claims.** Use only section 5's allowed list. Add no testimonials, "who else uses it", numbers or certifications.
5. **Language.** Apply sections 3 and 4 on every page. Use one name (Sideboard), one enemy name, and plain words on the first screen. Name the category (ADE / agent development environment) below the first screen, in comparisons, and in the FAQ.
6. **Answer-ready writing.** Give each key claim a one or two sentence answer that stands alone with its limit attached. A named fact beats an adjective.
7. **Final check before returning.** No exclamation marks, emoji or reassurance language. No [bracketed] fill-ins. "Sideboard" spelled consistently. Master ABT clauses whole where used. Every claim traces to section 5. Every call to action follows its resolution.
8. **Return** each page's copy, then a Missing note listing every fact you could not source.
