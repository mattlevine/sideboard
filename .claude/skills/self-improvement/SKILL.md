---
name: self-improvement
description: >-
  Daily self-improvement loop for Sideboard. docs/ROADMAP.md is the default
  order. Change a line when it is not the best path, given how the code and
  the UI are implemented today. UI conventions and coding conventions can
  change the same way. The competition scan, a survey of the supported
  agents and connector CLIs, X posts and Articles on agent harnesses,
  orchestrators, and ADEs, and posts on developer blogs (claude.dev/blog)
  inform that judgment. So does recurring friction in
  this Mac's chat archive (`sideboard history signals`). Incorporate a dated advance
  only when that is the best next step. Each run starts from the queue and
  builds a batch: one undone slice per unfinished Now or Next item, in
  roadmap order, skipping items with a pending or approved row, slices that
  share a path with an earlier slice, and slices that depend on another
  unfinished item, up to Settings → Advanced "Max orchestration threads".
  An item's entry is a roadmap change when its slice is the wrong path. One
  roadmap, convention, marketing, or prior-call change per run can join the
  batch. A missing peer fact is not a quiet day while an open slice remains
  the best path. A skipped or deferred slice stays out until a new fact
  makes that outcome the wrong product. A product row names the slice and
  the repo paths it edits. A convention row (`kind: convention`) names the
  current behavior, the better behavior, and the paths. Queue the batch, ask
  once with a multi-select, and open one workspace per approved slice. Use
  when the self-improvement automation fires, or when someone asks for the
  daily loop. The report stays in the chat. Do not open a pull request from
  this chat.
---

# Self-improvement

The main thing is the self-improvement loop. `docs/ROADMAP.md` is the default order. Change it when that order is not the best path to make Sideboard as successful as it can be. Judge that from how the code and the UI are implemented today, from the competition scan, from a survey of the supported agents and connector CLIs, from X posts and X Articles about agent harnesses, orchestrators, and ADEs, from posts on developer blogs listed under **Blogs**, and from recurring friction in this Mac's own chat archive. Incorporate a dated advance only when that is the best next step. A UI convention or a coding convention can change when keeping it is not the best path.

Each run starts from the queue, reads Now then Next on the default branch, and reads how the code and the UI are implemented. It builds a batch of independent slices, one per unfinished item, and runs them in parallel workspaces. Sideboard exists to run features in parallel, so its own loop does too. Inside an item the slices stay serial, because a slice often needs the one before it. **Judge** has the batch rules. When an item's slice is not the best path, that item's entry is a change to the roadmap line: what to rewrite, reorder, or drop, and the better next step. A dated peer fact, or a dated release of a supported agent or CLI, can point a slice at a different item, make incorporating that advance an item's slice, or add a marketing or prior-call change. A day with no new peer fact still recommends the open slices that are the best path. A skipped or deferred slice stays out until a new fact makes that outcome the wrong product. The item then takes its next open slice, a roadmap change when that slice is the wrong path, or a change to a UI or coding convention when that convention is in the way.

Name the item and the slice. For "Now item 1: Put the phone app in people's hands," a slice might be "EAS TestFlight build + install links on `site/index.html` and Settings → Remote," not "ship iOS and Android forever."

A quiet day is when no open slice is the best path and no roadmap, marketing, prior-call, or convention change is the better next step. Do not call the day quiet because no peer, agent, or CLI shipped anything. Do not call it quiet because an open item was already first on Now. Do not end the report with "the set is unchanged" when an open roadmap slice remains the best path, or when the roadmap line itself should change.

## When

The local automation fires this in a new Global chat, or a person asks for the daily loop. Do the loop in that turn. Do not create another schedule.

## Read first

1. `~/.sideboard/self-improvement-queue.json`, then `~/.sideboard/self-improvement.md`. Before creating either file, rename each missing pair: `~/.sideboard/competition-scan-queue.json` to `~/.sideboard/self-improvement-queue.json`, and `~/.sideboard/competition-scan.md` to `~/.sideboard/self-improvement.md`. Do not keep two logs. Do not create a new file while its old name still exists. The queue is where the loop left off. A `pending` row is still open: refresh it rather than add a duplicate. A `pending` or `approved` row holds its item (see **Judge**). A `shipped`, `skipped`, or `deferred` row is closed. Do not recommend that slice again. A skipped or deferred slice stays out until a new dated fact makes that outcome the wrong product. The loop then takes the next open slice when that slice is still the best path, a roadmap change when that slice is the wrong path, or a change to a UI or coding convention when that convention is in the way. The log holds prior calls and past reports. A line in the log is the last answer, not a ban. When the log has a line for a call, that line replaces the same dated line in this skill. Create the log if it is missing, with an empty Prior calls block at the top. Create the queue if it is missing, as `{ "items": [] }`.
2. The pitch and the compare notes on the default branch the Approve child will edit (`origin/main`, or that project's default branch). `git fetch origin`, then read each file with `git show origin/main:<path>`:
   - `README.md` through "Why it exists"
   - `site/index.html` (the homepage)
   - `docs/COMPARE.md`, `site/docs/_src/compare.md`, and `site/docs/compare/index.html`. The two markdown files carry the same facts and different links. When they disagree with each other or with the published HTML, say so in the report.
   - `docs/ROADMAP.md`. Read Now, Next, Later, Not building, Decided, and Open decisions.
   - How Sideboard is implemented today, in the code and in the UI. Code: the package table and "Data flow (short)" in `docs/system/architecture.md`, and the coding conventions in `docs/system/conventions.md`. UI: `apps/desktop/src/renderer/src/App.tsx` (the board) and `apps/mobile/App.tsx` (the phone), including the conventions those screens follow. Read the surfaces the next slice would touch. The roadmap is the plan. These files are the implementation.
   - `docs/brand/content-brand-guide.md` section 5 (Claims ledger). A pitch or compare sentence that makes a No-go claim, such as a VPN-only API or a corporate VPN as the edge, is false today even when the product still does it. Report it as a marketing recommendation.
   Quote that tree. Do not quote a worktree that is not that branch, including the checkout that holds this skill. Leave the main repo checkout unedited. When `site/docs/_src/compare.md` is missing on that branch, say so. Do not invent the file.
3. `list_schedules`. Find this automation and the previous run's chat id. `get_chat` on that id is a preview. The log file is the record.
4. Local history. Follow **Local history** below.

`list_projects` names the Sideboard repo for a later `create_workspace`. Do not read the pitch from whichever worktree happens to contain this skill.

## Who

Start from the peers named in the compare notes: Conductor, Orca (an ADE with an embedded editor, the orchestration CLI, and Orca Bots), Paradev (formerly Superset), the Codex app remote, Claude Code Remote Control, Multica, and local worktree-board clones.

Also look for a product that appeared since the last log entry and does the same job: a fleet of Claude Code, Codex, Cursor, or OpenCode, on git worktrees, with a board, a phone, or a way for another agent to drive the fleet.

Search the open web. Prefer a primary source with a date: changelog, release notes, docs, or a founder post. Skip undated roundups and pages that only restate a homepage.

## Agents and CLIs

Survey the harnesses Sideboard already runs, and the connector CLIs it already tells agents to use. This sits beside the competition scan. A dated advance matters when Sideboard should incorporate it: a flag or session change in an adapter, a breaking CLI change, or a command the connector path should grow. Do not adopt an advance only because it shipped. Do not survey a product Sideboard does not run.

Read the list on `origin/main`. Agents are the support matrix in `docs/agent-adapters.md` and **Agent CLIs** in `README.md`: Claude Code (`claude`), Codex (`codex`), OpenCode (`opencode`), Cursor (`@cursor/sdk`, not a CLI spawn), Brightsy (hosted chat, no local CLI), and Gemini CLI, Copilot CLI, and Antigravity CLI (ACP: `gemini`, `copilot`, `agy`). Connector CLIs are `vercel` and `supabase` in `packages/core/src/integrations/optional-services.ts`. PostHog, Sentry, and other services are registered MCP servers (`packages/core/src/store/mcp-servers.ts`), so a dated change to their MCP server matters only when it breaks the stdio / header-token setup slice 1 supports.

Search a primary source with a date: changelog, release notes, or docs. Skip undated roundups. Name the advance, the date, the URL, and whether the adapter or connector path on `origin/main` already covers it. Read that code with `git show`. Quote that tree. Leave it unedited.

A dated advance can support the roadmap slice, point the slice at a different Now or Next item, or be an item's slice when incorporating it is the best next step. That slice is a product row with real paths. A missing agent or CLI fact is not a quiet day while an open slice remains the best path.

## X

Read X posts and X Articles published since the last log entry about agent harnesses, agent orchestrators, and ADEs. Read practitioners, founders, and the teams behind Claude Code, Codex, Cursor, OpenCode, Gemini CLI, Copilot CLI, Antigravity CLI, and the peers under **Who**.

Read through the X API v2 first. Use the account keys `X_API_KEY`, `X_API_KEY_SECRET`, `X_ACCESS_TOKEN`, and `X_ACCESS_TOKEN_SECRET`, which are already in the environment for announce-on-x. Auth is OAuth 1.0a user context, signed with HMAC-SHA1. Call `GET https://api.x.com/2/tweets/search/recent` with `query`, `start_time`, `sort_order=relevancy`, `tweet.fields=created_at,public_metrics,author_id,article,note_tweet`, and `expansions=author_id`. Rank by likes and reposts.

The base query is `("agent harness" OR "agent orchestrator" OR "agent orchestration" OR "agentic development environment" OR "coding agents" OR "parallel agents") -is:retweet -is:reply lang:en`. A run may add a peer or harness name. The whole query must stay within 512 characters.

Recent search covers only the last 7 days. An earlier `start_time` returns 400. Set `start_time` to the later of the last log entry and 7 days ago plus a minute. When the window was clamped, say so in the report.

To read an X Article in full, call `GET https://api.x.com/2/tweets?ids=<id>&tweet.fields=article` and read `article.plain_text`. That lookup worked from orchestration on 2026-12-03.

Sign each request in a script that reads the keys from the environment. Do not print the keys, pass them on a command line, or write them to a file or the repo. Use GET only. Never call a write endpoint from this loop.

When the API errors (tier, rate limit, or missing keys), fall back to WebSearch with `site:x.com`, and `x.com/i/article` for Articles. Then, when Claude in Chrome is connected and the person is signed in to X, read X search (Latest) there. Say in the report which path was used. When X cannot be read, say so in the report. That is not a quiet day.

Read only. Never post, reply, like, repost, bookmark, or follow from this loop. Posting stays in announce-on-x.

Keep a post only when it has an author, a date, a URL, and an insight that bears on a roadmap line, a convention, or the pitch. Skip engagement bait, threads that restate a homepage, and undated reposts.

An X insight informs the same judgment as the scan. It can support a roadmap-line change, reorder Now or Next, or support a marketing change. It is a dated peer fact only when the author ships that product: a founder or team post about their own release. An opinion alone does not override an open slice that is still the best path.

## Blogs

Read posts dated after the last log entry on each blog:

- https://claude.dev/blog/ — Anthropic's developer blog (Agents, Engineering, Playbooks, Skills, Tutorials). No RSS feed. WebFetch the index, then each new post.

Keep a post only when it has an author (or the team), a date, a URL, and an insight that bears on a roadmap line, a convention, or the pitch.

A post about a Claude Code release or change is a dated advance under **Agents and CLIs**. Any other post informs the same judgment as **X**: an opinion alone does not override an open slice that is still the best path.

When a blog cannot be read, say so in the report. That is not a quiet day.

## Local history

The chats on this Mac are the most direct evidence of what is broken or slow in Sideboard today. Read them as a digest, not as transcripts.

Run the CLI bundled in Sideboard.app, so a stale npm `sideboard` does not matter, and write the output to `.context/cli/`:

```bash
mkdir -p .context/cli
"/Applications/Sideboard.app/Contents/Resources/node/bin/node" \
  "/Applications/Sideboard.app/Contents/Resources/sideboard-mcp/cli-dist/index.js" \
  history signals --since <window> > .context/cli/history-signals.txt
```

`<window>` is the date of the last log entry (an ISO date), or `7d` when the log is new. Read that file. Add `--json` only when you need the full sample list. When the bundled CLI has no `history` command (an app older than this skill), say in the report that local history could not be read. That is not a quiet day.

Each signal has an owner, a label, a count, the number of distinct chats, and up to three samples (chat title, repo, short excerpt):

- `sideboard` — a Sideboard MCP tool error, an agent turn that ended early and was recovered, or a failed chat. Sideboard can fix these: a tool that rejects the input agents keep sending, a required argument agents keep omitting, an adapter that keeps stalling.
- `person` — a person pushed back right after an agent turn. Read the excerpts together. When they repeat one rule, the fix is a sentence in the skill or convention that owns it.
- `repo` — failed pull request checks or a Dev script that exited with an error.
- `agent` — the model's own mistakes (an edit string not found). These are not Sideboard's to fix unless a Sideboard prompt, skill, or tool description causes them.

A signal counts when it recurs: two or more chats in this window, or the same label in the previous report's **Local history**. One occurrence is noise. Before you call a signal open, check `origin/main` with `git show` and `git log --since`. A fix may already have landed. Name the commit when it has.

The excerpts are this Mac's private chats. They stay in this chat and in `~/.sideboard/self-improvement.md`. Do not put an excerpt, a chat title, or a repo name into a web search, an X query, the queue `url`, an issue, or a pull request body. A queue row and a pull request may name the signal label and its count.

## Judge

What Sideboard should be is "What Sideboard should be" in `docs/ROADMAP.md` (clean slate, 2026-12-11). How it works today is the code and the UI. A recommendation closes the gap between the two. Prefer ADE or agent development environment when naming the category. Do not write that the file editor, the terminal, or the URL preview is absent.

Being unique is not a goal (owner, 2026-12-11). Judge a change only by whether it makes Sideboard better for the person using it. "A peer already does that" is never a reason to skip it, and "only Sideboard does it" is never a reason to keep a line, a call, or a Not building entry.

Build a batch of independent changes to Sideboard. Walk the unfinished Now items, then Next, in roadmap order. Each item may add one undone slice the child can finish in one workspace, when that slice is the best next step given how the code and the UI are implemented today. Name the item, for example "Now item 1: Put the phone app in people's hands," and the slice. The slice is the change, not the whole item. An item waits for a later run when:

- It has a `pending` or `approved` row. Order inside an item matters (the replay runner needed the word budget first, and prompt cuts are judged with the replay runner), so its next slice comes after that row is shipped, skipped, or deferred.
- Its slice shares a path in `files` with an earlier entry in the batch. A directory covers the files under it. Parallel workspaces on one path collide at merge.
- Its slice depends on another unfinished item. For example, Now item 4 needs item 2's autonomy dial to decide what goes on the PR.
- The batch already fills Settings → Advanced "Max orchestration threads" (default 5), less any workspace this chat already opened. That is the person's limit on how many agents one chat starts, and `create_workspace` refuses past it. Count every entry that would open a workspace.

When an item's slice is not the best path to make Sideboard as successful as it can be, that item's entry is a change to the roadmap line: what to rewrite, reorder, or drop, and the better next step. When a UI convention or a coding convention stands in the way, the entry is `kind: convention`: the current behavior, the better behavior, and the paths. `docs/system/conventions.md` holds the coding conventions. The desktop board and the phone hold the UI conventions. A run adds at most one roadmap, convention, marketing, or prior-call change, because each rewrites shared guidance the person weighs on its own. It joins the batch when its `files` overlap no slice. A dated peer fact, or a dated release of a supported agent or CLI, can support any entry, point a slice at a different unfinished item, make incorporating that advance a slice, or make a marketing or prior-call change that run's change. A slice already `skipped` or `deferred` is not an entry again until a new dated fact makes that outcome the wrong product. Do not call the day quiet because no peer, agent, or CLI shipped today, or because an open item was already first on Now.

A recurring `sideboard` or `person` signal from **Local history** is a dated fact from this Mac, as strong as a peer fact. A fix can take a batch slot ahead of the roadmap slices when it costs people time every day: a `kind: product` slice whose `files` are the tool, adapter, or host paths that cause it, or a `kind: convention` row when a person keeps restating one rule. Name the label, the count, and the chats in the report. In the queue row, `url` is `""` and `replacement` names the label and the count, not an excerpt. A signal already fixed on `origin/main` is not an entry. An `agent` signal alone is not an entry.

A Decided item under Now or Next can still add a slice. Leave a Decided, Later, Open, or Not building line in place when it is still the best path. Change it when keeping it is not the best path, given how the code and the UI are implemented and how successful Sideboard can be. That run's change is then to that roadmap line: the old line, the new line, and why.

Leave a prior call in place when nothing new makes it the right change. Change it when the peer, the product, the pitch, the roadmap, or a supported agent or CLI has moved, or when the old answer is now the wrong product. Name the old call and why it should move.

When an open item has a slice with paths and that slice is the best path, it is in the batch even if today's scan found nothing new.

A product entry (`kind: product`) names one undone slice of an unfinished Now or Next item the child can finish in that worktree, not the whole multi-step item. Name the parent item, for example "Now item 1: Put the phone app in people's hands." For that item, a slice might be "EAS TestFlight build + install links on `site/index.html` and Settings → Remote," not "ship iOS and Android forever." Name the surface (board, orchestrator, phone, Slack, or skills). Name the dated peer fact, or the dated agent or CLI release, and the URL when the scan supplied them. A missing peer fact does not block the slice. When the slice is not the best path, the entry is the roadmap-line change instead, and `files` includes `docs/ROADMAP.md`. `files` lists the concrete repo paths that slice may edit, for example `apps/mobile`, `site/index.html`, and `apps/desktop/src/renderer/src/components/RemoteSettings.tsx`. Do not restrict `files` to marketing or roadmap docs. Include `docs/ROADMAP.md` only when the roadmap line itself changes. `replacement` states that slice, Done-when when the roadmap states one, and the dated peer fact when the scan supplied one. An item with no landable slice and real paths adds nothing today. When no item has one, a marketing or prior-call change a dated fact makes right may be the only entry. Otherwise the day is quiet.

A convention entry (`kind: convention`) names one UI convention or coding convention that is in the way. `quote` is the current behavior. `replacement` is the better behavior. `files` lists the paths that hold it.

A marketing entry names the file (`README.md`, `site/index.html`, `docs/COMPARE.md`, `site/docs/_src/compare.md`, or `site/docs/compare/index.html`), quotes the sentence from the default branch, and writes the replacement. When compare copy changes, name all three compare paths, including the published HTML. When the sentence is a public category claim, also name `docs/brand/content-brand-guide.md` (Category, required terms, and claim 10). It qualifies when that sentence is false, or when it is still true and the positioning is stale — the sentence tells the wrong story about this shape. Include the fact that prompted it and the URL when there is one.

Prior calls are the lines in the log made on or after 2026-12-11. Nothing older binds.

## Report

Write the report in the chat, in this order:

- **Last outcome.** Every open queue row, then the newest closed row: status, summary, and whether this run may recommend it again. `pending` and `approved` stay the open loop. `shipped` is done. `skipped` and `deferred` stay out unless a new fact makes that outcome wrong. No rows yet means the loop is starting.
- **Changed.** Product, what shipped, date, and URL. Leave out anything you cannot date or source. These inform which slices the loop picks. The recommendations are the changes to Sideboard.
- **Agents and CLIs.** Each dated advance from the survey: harness or CLI, what shipped, date, URL, and whether `origin/main` already covers it. Leave out anything you cannot date or source. These inform the same judgment as **Changed**. A missing row is not a quiet day.
- **Read on X.** Each kept post: author handle, date, URL, one-line insight, and the roadmap line or convention it bears on. Name the path used: the X API, WebSearch, or Chrome. Say when the API window was clamped to 7 days. Say when X could not be read. A missing row is not a quiet day.
- **Read on blogs.** Each kept post: date, title, URL, one-line insight, and the roadmap line or convention it bears on. Say when a blog could not be read. A missing row is not a quiet day.
- **Local history.** The window, then each recurring signal from the digest: owner, label, count, chats, whether it was in the previous report, and whether `origin/main` already fixes it. Leave out one-off signals and `agent` signals that no Sideboard prompt or tool causes. Say when local history could not be read. A missing row is not a quiet day.
- **New name.** A product missing from the compare notes. One sentence on its shape, and whether the notes should name it.
- **Recommendations.** The batch from **Judge**, in roadmap order, or none. For each slice: the item, the slice (for example, Now item 1 as "EAS TestFlight build + install links on `site/index.html` and Settings → Remote," not the whole item), and the repo paths. For a roadmap change: quote the old line, write the new one, and why. For a convention: the convention, the current behavior, the better behavior, and the paths. For marketing (`README.md`, `site/index.html`, `docs/COMPARE.md`, `site/docs/_src/compare.md`, `site/docs/compare/index.html`): the file, the quoted sentence, and the replacement. A stale true sentence qualifies. For a prior call: the old call and why it should move. Then one line for each unfinished item left out and why: an open row, a shared path (name it), a dependency, or the thread cap. On a quiet day, write that no open slice is the best path and no roadmap, marketing, prior-call, or convention change is better. Do not describe a slice without paths, or a skipped or deferred slice, as today's.
- **Compare notes.** Use this only when the batch has product slices and a compare sentence is also false or stale. Quote it and write the replacement. Name `docs/COMPARE.md`, `site/docs/_src/compare.md`, and `site/docs/compare/index.html`. When the run's marketing change is itself that wording change, it belongs under Recommendations.

Append the same report under today's date in `~/.sideboard/self-improvement.md`, including **Local history**. That section is the durable record of each signal after History retention strips the old transcripts, and the next run compares against it. Keep prior calls at the top. A recommendation that would change a prior call describes the old line and the proposed line in that day's report only. Do not rewrite the prior-call line until Approve. On Skip or Defer, leave that line as it was. If this run already wrote a provisional line, restore the previous wording before you stop. The rewritten line, once Approve has written it, replaces the seed in this skill on the next run. Do not edit this skill to move a call. Do not commit the log.

Do not edit the compare notes, the README, the homepage, the roadmap, the conventions, or this skill in this turn. Implementation happens in the Approve workspaces. Do not open a pull request from this chat.

## Queue

After the chat report and the log append, upsert one row per entry under Recommendations in `~/.sideboard/self-improvement-queue.json`. Create the file when it is missing, as `{ "items": [] }`. Each slice keeps its own row, id, and status, so the person can approve one and leave another. Do not add a row that would open an empty worktree. A quiet day adds no row and does not ask. Do not upsert a new row for a slice that matches a `skipped` or `deferred` row unless this run's new fact makes that outcome the wrong product.

```json
{
  "items": [
    {
      "id": "2026-11-24-marketing-stop-denying-ide",
      "date": "2026-11-24",
      "kind": "marketing",
      "summary": "Stop denying IDE in the compare notes and homepage.",
      "files": ["docs/COMPARE.md", "site/docs/_src/compare.md", "site/docs/compare/index.html", "site/index.html"],
      "quote": "The sentence to replace.",
      "replacement": "The sentence to ship.",
      "url": "https://example.com/source",
      "status": "pending"
    },
    {
      "id": "2026-11-24-product-testflight-install-links",
      "date": "2026-11-24",
      "kind": "product",
      "summary": "Now item 1: EAS TestFlight build and install links.",
      "files": ["apps/mobile", "site/index.html", "apps/desktop/src/renderer/src/components/RemoteSettings.tsx"],
      "quote": "Put the phone app in people's hands.",
      "replacement": "Slice: EAS TestFlight build plus install links on the site phone section and Settings → Remote. Peer fact: the dated source. Done when: a new user pairs a phone without cloning the repo. Do not ship the App Store, Play, or the rest of item 1.",
      "url": "https://example.com/source",
      "status": "pending"
    },
    {
      "id": "2026-11-24-convention-board-density",
      "date": "2026-11-24",
      "kind": "convention",
      "summary": "Change the board density convention.",
      "files": ["apps/desktop/src/renderer/src/App.tsx"],
      "quote": "The current behavior on the board.",
      "replacement": "The better behavior, and why keeping the current one is not the best path.",
      "url": "",
      "status": "pending"
    }
  ]
}
```

`kind` is `product`, `marketing`, `convention`, or `prior-call`. An unfinished Now or Next item is `product` only when the row names one undone slice the child can finish in that worktree. `summary` for a product row names the item and that slice. `quote` for a product row is that roadmap line, taken from the default branch. `files` for a product row lists the concrete repo paths that slice may edit, anywhere in the repo (`apps/mobile`, `site/index.html`, `apps/desktop/src/renderer/src/components/RemoteSettings.tsx`, and whatever else the slice touches). Do not restrict a product row's `files` to marketing or roadmap docs. `docs/ROADMAP.md` is in `files` only when the roadmap line itself changes. Marketing `files` are the copy paths the recommendation named (`README.md`, `site/index.html`, `docs/COMPARE.md`, `site/docs/_src/compare.md`, `site/docs/compare/index.html`, `docs/brand/content-brand-guide.md`, and `docs/ROADMAP.md` when that line changes). When compare copy changes, include `site/docs/compare/index.html` with the two markdown files. `files` is `[]` only when a prior call names none. Do not queue a product row with empty `files`. `quote` for marketing is the sentence to replace; for a prior call, the old call. `replacement` for marketing is the new wording; for a prior call, the new call. For a product row, `replacement` states the slice, Done-when when the roadmap states one, and the dated peer fact when the scan supplied one, so `send_to_chat` tells that child to implement only that slice. For a convention row, `quote` is the current behavior, `replacement` is the better behavior, and `files` lists the paths that hold it, including `docs/system/conventions.md` when a coding convention changes. Do not queue a convention row with empty `files`. The child implements that behavior only on those paths. `url` is the dated source, or `""` when there is none. `status` is `pending`, `approved`, `skipped`, `deferred`, or `shipped`.

`id` is `YYYY-MM-DD-<kind>-<slug>`. The slug is a few kebab-case words from the summary, and the same entry on the same day keeps the same id. Upsert that id. When the row is `pending`, refresh the fields and leave the status. When the row is already `approved`, `skipped`, `deferred`, or `shipped`, leave it. A different slice is a new row. Do not commit the queue.

## Ask

When this run appended or refreshed `pending` rows, explain each in a sentence or two in the chat, then call `ask_user` once: one multi-select question (`multiSelect: true`) with one option per pending row, labeled by item and slice (for example "Now 1 — TestFlight install links"), plus **Skip all** and **Defer all**. One question keeps the decision in one place while each row keeps its own status.

Then stop. Do not `create_workspace` before the person answers. A quiet day, including a defer-quality day with no slice, does not call `ask_user`. A row that was already decided does not call `ask_user` again.

This Global chat is the orchestrator. There is no named bot and no second orchestrator. The schedule text lives in the local automation, not in this repo. The next run follows this skill. Do not edit `~/Library/Application Support/sideboard/schedules.json` from a worktree.

When the person answers, each selected row is Approve. An unselected row stays `pending` for a later run unless the person says to skip or defer it. **Skip all** or **Defer all** applies to every row this run asked about.

- **Approve.** Do the following for each approved row, then wait on all of them. When the row is a prior call, this is the first moment that line may change. Rewrite it in `~/.sideboard/self-improvement.md` to the proposed wording, and keep the old wording under today's report. When the row is a prior call and `files` is empty, set the row to `shipped`. There is no pull request. When `kind` is `product`, `marketing`, or `convention` and `files` is empty, do not `create_workspace`. Set the row to `deferred`. A product or convention row in that state should not have been queued. When `files` is not empty, set the row to `approved`. `list_projects`, then `create_workspace` on the Sideboard repo from `main` (`sourceType` `branch`, `sourceRef` `main`, `repoPath` from that project, `title` from the summary, and the same `tags` on every workspace this run opens, such as `self-improvement`, so the batch stays together in the sidebar). `create_workspace` takes no prompt. `send_to_chat` on each new chat with its own tight prompt from its row: kind, summary, files, quote, replacement, and url. The child implements only what `replacement` names, and only the paths in `files`. For `kind: product`, that is the one slice, not the rest of the Now or Next item. For `kind: convention`, that is the current behavior and the better behavior, only on the paths in `files`. The prompt includes the Test section. The child follows it before the draft pull request. When `site/docs/compare/index.html` is in `files`, edit that HTML by hand so it matches the markdown. Do not run `scripts/render-site-docs.py`. It strips the live chrome. The child opens a draft PR (`gh pr create --draft --assignee @me -R mattlevine/sideboard`) and does not merge. Once every approved workspace has its brief, loop `wait_for_turn` on each child until every `stillRunning` is false. Set a row to `shipped` only when its draft PR URL is back. When a child fails or returns no PR URL, set that row back to `pending` so a later run can ask again.
- **Skip.** Set the row to `skipped`. Leave every prior-call line unchanged. If a provisional line was written, restore the previous wording.
- **Defer.** Set the row to `deferred`. Leave every prior-call line unchanged. If a provisional line was written, restore the previous wording.

Never merge a PR unless a person asks; **After merge** says how. This chat does not open the PRs. Do not post to X from this turn, and do not post before the pull request is merged.

## Test

When the slice changes a surface a person can run, each child starts its own worktree's Dev app and exercises its slice before the draft pull request. Parallel workspaces each get their own port from `run_dev_script`, so they do not collide. `list_run_scripts` first. If that script is already running, use `active[].url` and its preview. Otherwise `run_dev_script` with `name` (the same path as the Dev button). The call returns `{url, port, preview}` (`SIDEBOARD_PORT`). Never guess `:3000`. Do not detached-job or shell-spawn that same command. `get_run_log` is that script's Run-tab tail when boot fails. Fix the boot error before the pull request.

`preview=url` means open that URL and exercise the slice: click, type, submit, and the empty or error state the slice touches. A screenshot is not the test. `preview=window` means the Electron window is the app and `url` is renderer/HMR only. Do not treat a browser tab as the desktop app. The desktop app is electron-vite (`pnpm --filter @sideboard-ai/desktop dev`), so a board change is a window. The phone is Expo (`pnpm --filter @sideboard-ai/mobile start`) on its own port. When `list_run_scripts` is empty, say so in the pull request and do not invent a port. A docs-only or copy-only slice starts no Dev app. The pull request says what was exercised and what could not be verified.

Also judge visual design, not only behavior: hierarchy, alignment, spacing, type, contrast, and fit with the surrounding surface. When Settings → Advanced → Computer use is on, `computer_use` screenshots the running app and the child reads that PNG, then clicks and types through the slice. x and y are points in the window screenshot (`full: true` for screen points): divide a PNG pixel by the returned scale. When it is off, the pull request says the visual pass was not seen. Do not treat a browser tab as the Electron window.

## After merge

Approve, then each child implements and opens a draft PR. A person merges, or this chat does when a person asks.

When the person asks to merge several, merge them one at a time in batch order. Before each next merge, have that child rebase on the new `main` and push, and wait for its CI to go green. Two PRs merged together land on a `main` neither one's checks saw. Do not cut a release while the loop is merging slices: no version bump, Release commit, GitHub Release, or npm publish. Release only when the person asks.

When a merged pull request changed `site/`, deploy the marketing site from the repo root before the post. Follow [`.claude/skills/release/SKILL.md`](../release/SKILL.md): `fly deploy --config apps/relay/fly.toml --dockerfile apps/relay/Dockerfile .`. Details are in [docs/system/deploy.md](../../../docs/system/deploy.md). Skip the deploy when `site/` did not change.

After the merge, and after that deploy when `site/` changed, follow [`.claude/skills/announce-on-x/SKILL.md`](../announce-on-x/SKILL.md) for each merged pull request. The account is `@sideboard_build`. The poster dedupes in `~/.sideboard/x-announced.json`. One post or a recorded skip. Do not schedule a later job.

A change to the public homepage or compare story is something a reader can see, so a short positioning note qualifies. announce-on-x skips a merge a reader would not notice: dependency bumps, CI, formatting, review nits, or a release whose notes were already posted. When those skip criteria apply, skip and record the reason. Do not override that skip. "Wording-only" is not itself a reason to skip when the public homepage or compare story changed, and it is not a reason to post when announce-on-x would skip.

## Prior calls

No call from before 2026-12-11 carries over. The owner reset Sideboard to a clean-slate plan in `docs/ROADMAP.md`. Keep new calls at the top of `~/.sideboard/self-improvement.md`, one per line, as they are made.
