---
name: self-improvement
description: >-
  Daily self-improvement loop for Sideboard: judge the next slices from the
  roadmap, the code and UI, peers, supported agents and CLIs, X, blogs, and
  local history signals; queue a batch, ask once, open one workspace per
  approved slice. Use when the automation fires or someone asks for the
  daily loop.
---

# Self-improvement

## Goal

Make Sideboard as good as it can be for its user, one batch of parallel slices a day.

`docs/ROADMAP.md` is the default order; its "What Sideboard should be" (clean slate, 2026-12-11) is the target, and the code and UI today are where Sideboard is. Each run closes part of that gap with one undone slice per unfinished Now or Next item, in parallel workspaces (Sideboard exists to run features in parallel). Inside an item, slices stay serial, since a slice often needs the one before it.

When an item's next slice is the wrong path given how the code and UI work today, the entry is a change to that roadmap line; a UI or coding convention in the way changes the same way. Peers, agent and CLI releases, X, blogs, and local history inform that judgment. Incorporate a dated advance only when it is the best next step.

Being unique is not a goal (owner, 2026-12-11). Judge a change only by whether it makes Sideboard better for its user. "A peer already does that" is never a reason to skip, and "only Sideboard does it" is never a reason to keep a line, a call, or a Not building entry.

**Done** for a run: a report in the chat and the log, one queue row per entry, one `ask_user`, then one workspace per approved row with a draft PR URL back from each. A quiet day ends at the report.

A quiet day means no open slice is the best path and no roadmap, convention, marketing, or prior-call change is better. It is never quiet because no peer, agent, or CLI shipped, because a source could not be read, or because an open item was already first on Now.

## Boundaries

- **X is read-only.** Never post, reply, like, repost, bookmark, or follow from this loop; posting lives in announce-on-x after a merge. Never print the X keys, pass them on a command line, or write them to a file or the repo.
- **History excerpts stay private.** Excerpts, chat titles, and repo names from local history stay in this chat and `~/.sideboard/self-improvement.md`. Never put one in a web search, an X query, a queue `url`, an issue, or a PR. A row or PR may name a signal's label and count.
- **Screenshots** are of the app window only and stay on the Mac.
- **Ask before any workspace.** No `create_workspace` before the person answers.
- **This chat changes no repo file.** It does not edit the roadmap, compare notes, README, homepage, conventions, or this skill, and opens no PR. Approved workspaces do the work. Leave the main checkout unedited.
- **PRs go to origin** (`-R mattlevine/sideboard`), never upstream, as drafts. Merge only when a person asks.
- **No release while looping:** no version bump, Release commit, GitHub Release, or npm publish unless the person asks.
- Create no schedule and leave `~/Library/Application Support/sideboard/schedules.json` alone; the local automation owns the schedule. This Global chat is the only orchestrator.

## Files

The queue `~/.sideboard/self-improvement-queue.json` is where the loop left off. The log `~/.sideboard/self-improvement.md` holds prior calls at the top and each day's report below. Neither is committed.

When either is missing, first rename its old name into place: `~/.sideboard/competition-scan-queue.json` → `self-improvement-queue.json`, `~/.sideboard/competition-scan.md` → `self-improvement.md`. Never keep two logs or create a new file while the old name exists. Otherwise create the queue as `{ "items": [] }` and the log with an empty Prior calls block.

Prior calls are log lines, one per call, made on or after 2026-12-11; nothing older binds. A log line is the last answer, not a ban, and overrides a same-dated line in this skill. It changes only after Approve: until then the day's report shows the old and proposed wording, and Skip or Defer restores any provisional wording.

## What to read

Read these from `origin/main` (`git fetch origin`, `git show origin/main:<path>`), not from whatever worktree holds this skill:

- `README.md` through "Why it exists", and `site/index.html`.
- The compare notes: `docs/COMPARE.md`, `site/docs/_src/compare.md`, `site/docs/compare/index.html`. The two markdown files carry the same facts with different links; report when any of the three disagree. If `site/docs/_src/compare.md` is missing, say so.
- `docs/ROADMAP.md`: Now, Next, Later, Not building, Decided, Open decisions.
- Implementation: the package table and "Data flow (short)" in `docs/system/architecture.md`, `docs/system/conventions.md`, the board (`apps/desktop/src/renderer/src/App.tsx`), the phone (`apps/mobile/App.tsx`), and whatever surfaces the next slice would touch.
- `docs/brand/content-brand-guide.md` §5 (Claims ledger). A pitch or compare sentence making a No-go claim (a VPN-only API, a corporate VPN as the edge) is false even if the product still does it; that is a marketing recommendation.

`list_schedules` finds this automation and the previous run's chat (`get_chat` is a preview; the log is the record). `list_projects` names the Sideboard repo for `create_workspace`.

### Peers

Start from the compare notes' peers: Conductor, Orca (ADE with an embedded editor, an orchestration CLI, Orca Bots), Paradev (formerly Superset), the Codex app remote, Claude Code Remote Control, Multica, and local worktree-board clones. Look for anything new since the last log entry doing the same job: a fleet of coding agents on git worktrees with a board, a phone, or a way for another agent to drive it. Use dated primary sources (changelogs, release notes, docs, founder posts), never undated roundups.

### Agents and CLIs

Survey only what Sideboard runs, per `origin/main`: `docs/agent-adapters.md` and **Agent CLIs** in `README.md` (Claude Code, Codex, OpenCode, Cursor via `@cursor/sdk`, hosted Brightsy, and Gemini CLI, Copilot CLI, Antigravity CLI over ACP), plus `vercel` and `supabase` in `packages/core/src/integrations/optional-services.ts`. Services in `packages/core/src/store/mcp-servers.ts` (PostHog, Sentry, …) matter only when a dated change breaks the stdio / header-token setup.

An advance matters when Sideboard should incorporate it (an adapter flag or session change, a breaking CLI change, a command the connector path should grow), not because it shipped. Note what, the date, the URL, and whether `origin/main` already covers it.

### X

Read posts and Articles since the last log entry about agent harnesses, orchestrators, and ADEs, from practitioners, founders, and the teams behind the agents and peers.

Use the X API v2 first: `X_API_KEY`, `X_API_KEY_SECRET`, `X_ACCESS_TOKEN`, `X_ACCESS_TOKEN_SECRET` from the environment, OAuth 1.0a user context (HMAC-SHA1), signed in a script, GET only. `GET https://api.x.com/2/tweets/search/recent` with `query`, `start_time`, `sort_order=relevancy`, `tweet.fields=created_at,public_metrics,author_id,article,note_tweet`, `expansions=author_id`; rank by likes and reposts. Base query (a run may add a peer or harness name, 512 characters max):

`("agent harness" OR "agent orchestrator" OR "agent orchestration" OR "agentic development environment" OR "coding agents" OR "parallel agents") -is:retweet -is:reply lang:en`

Recent search only covers 7 days; an earlier `start_time` returns 400, so clamp to 7 days ago plus a minute and say so when clamped. Full Article text: `GET https://api.x.com/2/tweets?ids=<id>&tweet.fields=article`, read `article.plain_text`.

When the API fails, fall back to WebSearch (`site:x.com`, `x.com/i/article`), then X search (Latest) in Claude in Chrome if signed in. Report the path used.

Keep a post only with an author, date, URL, and an insight bearing on a roadmap line, a convention, or the pitch. A post is a dated peer fact only when the author ships that product. An opinion alone does not override an open slice that is still the best path.

### Blogs

https://claude.dev/blog/ (no RSS: WebFetch the index, then each post since the last log entry). Keep a post with a date, URL, and a bearing insight. A post about a Claude Code release is an agent advance; anything else weighs like an X opinion.

### Local history

This Mac's chats are the most direct evidence of what is broken or slow. Read the bundled CLI's digest, not transcripts:

```bash
mkdir -p .context/cli
"/Applications/Sideboard.app/Contents/Resources/node/bin/node" \
  "/Applications/Sideboard.app/Contents/Resources/sideboard-mcp/cli-dist/index.js" \
  history signals --since <last log date, or 7d> > .context/cli/history-signals.txt
```

Add `--json` only when you need every sample. If the app has no `history` command, report that history could not be read.

Signal owners: `sideboard` (tool errors, recovered early-ended turns, failed chats: Sideboard can fix these), `person` (pushback right after a turn; a repeated rule belongs as a sentence in the skill or convention that owns it), `repo` (failed checks, Dev script errors), `agent` (the model's own mistakes, Sideboard's only when a Sideboard prompt, skill, or tool description causes them).

A signal counts when it recurs: two or more chats in the window, or the same label in the previous report. Check `origin/main` (`git show`, `git log --since`) before calling it open, and name the fixing commit when there is one.

## Judge

Walk unfinished Now items, then Next, in roadmap order. Each may add one undone slice a child can finish in one workspace, named by item and slice: for "Now item 1: Put the phone app in people's hands," a slice is "EAS TestFlight build + install links on `site/index.html` and Settings → Remote," not "ship iOS and Android forever." An item with no landable slice and real paths adds nothing today. A Decided item under Now or Next can still add a slice.

An item waits for a later run when:

- it has a `pending` or `approved` row (its next slice comes after that one closes);
- its slice shares a path in `files` with an earlier entry in the batch (a directory covers the files under it);
- its slice depends on another unfinished item;
- the batch already fills Settings → Advanced "Max orchestration threads" (default 5), less workspaces this chat already opened.

A `skipped` or `deferred` slice stays out until a new dated fact makes that outcome the wrong product. The item then takes its next open slice, a roadmap change if that slice is the wrong path, or a convention change if a convention is in the way.

Entry kinds:

- **product** — one slice with its repo paths, anywhere in the repo. Name the surface (board, orchestrator, phone, Slack, or skills), and the dated fact and URL when there is one; a missing fact does not block the slice.
- **roadmap change** — queued as `product` with `docs/ROADMAP.md` in `files`, when the slice is the wrong path: the old line, the new line, why. Lines under Decided, Later, Open decisions, or Not building change the same way when keeping them is not the best path.
- **convention** — a UI convention (board, phone) or coding convention (`docs/system/conventions.md`) in the way: current behavior, better behavior, paths.
- **marketing** — a sentence in `README.md`, `site/index.html`, or the compare notes that is false, or true but telling a stale story. Quote it, write the replacement, give the prompting fact. Compare copy names all three compare paths; a public category claim also names `docs/brand/content-brand-guide.md` (Category, required terms, claim 10). Prefer "ADE" or "agent development environment" for the category, and never write that the file editor, terminal, or URL preview is absent.
- **prior-call** — a call in the log that the peer, product, pitch, roadmap, or a supported agent has moved past: the old call and why it should move.

At most one roadmap, convention, marketing, or prior-call change per run, since each rewrites shared guidance the person weighs on its own; it joins when its paths overlap no slice. A dated fact can point a slice at a different item, make an advance a slice, or make that run's change.

A recurring `sideboard` or `person` signal is a dated fact as strong as a peer fact. A fix that costs people time daily can take a slot ahead of roadmap slices: a product row on the tool, adapter, or host paths that cause it, or a convention row when a person keeps restating a rule. A signal already fixed on `origin/main`, or an `agent` signal alone, is not an entry.

## Report

In the chat, in this order:

- **Last outcome.** Open queue rows, then the newest closed row: status, summary, whether it may be recommended again.
- **Changed.** Peer releases: product, what, date, URL. Leave out anything undated or unsourced.
- **Agents and CLIs.** Each advance, date, URL, and whether `origin/main` covers it.
- **Read on X.** Handle, date, URL, one-line insight, the line it bears on; the path used; whether the window was clamped or X was unreadable.
- **Read on blogs.** Date, title, URL, insight, the line it bears on; any blog that was unreadable.
- **Local history.** The window, then each recurring signal: owner, label, count, chats, whether it was in the previous report, whether `origin/main` fixes it. Or that history was unreadable.
- **New name.** A product missing from the compare notes, its shape, and whether the notes should name it.
- **Recommendations.** The batch in roadmap order, each with its item, slice, and paths (or the quote and replacement for a non-product entry). Then one line per unfinished item left out and why: open row, shared path (named), dependency, or thread cap. On a quiet day, say so.
- **Compare notes.** Only when the batch has product slices and a compare sentence is also false or stale: quote, replacement, all three paths.

Append the same report under today's date in the log, including **Local history**: it is each signal's durable record once History retention strips transcripts.

## Queue

Upsert one row per recommendation; never one that would open an empty worktree.

```json
{
  "items": [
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
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `id` | `YYYY-MM-DD-<kind>-<slug>`, slug a few kebab words from the summary; the same entry on the same day keeps its id. |
| `kind` | `product`, `marketing`, `convention`, or `prior-call`. |
| `files` | Paths the child may edit. Product and convention rows never have empty `files`; convention rows include `docs/system/conventions.md` when a coding convention changes. Compare copy includes all three compare paths. `docs/ROADMAP.md` only when the line itself changes. `[]` only for a prior call that names no file. |
| `quote` | Product: the roadmap line from `origin/main`. Marketing: the sentence to replace. Convention: the current behavior. Prior call: the old call. |
| `replacement` | Product: the slice, Done-when if the roadmap states one, and the dated fact, so the child builds only that slice. Otherwise the new wording, behavior, or call. A signal row gives label and count, never an excerpt. |
| `url` | The dated source, or `""` (always `""` for a history signal). |
| `status` | `pending`, `approved`, `skipped`, `deferred`, or `shipped`. |

Upsert by `id`: refresh a `pending` row's fields and keep its status; leave an `approved`, `skipped`, `deferred`, or `shipped` row alone. A different slice is a new row.

## Ask

When this run added or refreshed `pending` rows, explain each briefly, then call `ask_user` once: one multi-select question, an option per pending row labeled by item and slice ("Now 1 — TestFlight install links"), plus **Skip all** and **Defer all**. Then stop until the person answers. With no pending rows, don't ask.

Each selected row is approved. Unselected rows stay `pending` unless the person says otherwise. **Skip all** / **Defer all** apply to every row this run asked about.

**Approve:**

- A prior-call row: rewrite that line in the log now, keeping the old wording under today's report. With empty `files`, set it `shipped`.
- A product, marketing, or convention row with empty `files` should not exist; set it `deferred` and open nothing.
- Otherwise set the row `approved` and `create_workspace` on the Sideboard repo from `main` (`sourceType: branch`, `sourceRef: main`, `repoPath` from `list_projects`, `title` from the summary, the same `tags` such as `self-improvement` on every workspace this run opens). Then `send_to_chat` a brief from the row's fields plus **Test** below. The child implements only what `replacement` names, only on `files`, and opens a draft PR (`gh pr create --draft --assignee @me -R mattlevine/sideboard`) without merging. When `site/docs/compare/index.html` is in `files`, the child edits that HTML by hand to match the markdown; `scripts/render-site-docs.py` strips the live chrome.
- Loop `wait_for_turn` on every child until none is running. A row is `shipped` when its draft PR URL is back; a child that fails or returns no URL puts its row back to `pending`.

**Skip** sets `skipped`, **Defer** sets `deferred`; both leave prior-call lines as they were.

## Test (for the child's brief)

A docs-only or copy-only slice starts no Dev app and says so in the PR.

Otherwise the child starts its own worktree's Dev app with `run_dev_script` (or reuses one `list_run_scripts` shows active) and exercises the slice before the PR. Use the returned `url`/`port` (`SIDEBOARD_PORT`), never a guessed `:3000`, and don't detach or shell-spawn the same command. `get_run_log` shows boot failures; fix them first. With no run scripts, say so rather than inventing a port.

`preview=url`: open it and exercise the slice, including the empty and error states it touches; a screenshot is not the test. `preview=window`: the Electron window is the app and `url` is only the renderer. The phone is Expo on its own port.

Judge visual design too: hierarchy, alignment, spacing, type, contrast, fit with the surface. With Computer use on (Settings → Advanced), `computer_use` screenshots the app window (divide PNG pixels by the returned scale for points); with it off, the PR says the visual pass was not seen. The PR says what was exercised and what could not be verified.

## After merge

A person merges, or this chat does when asked, one PR at a time in batch order: before each, the child rebases on the new `main` and waits for green CI, since two PRs merged together land on a `main` neither one's checks saw.

When a merged PR changed `site/`, deploy the marketing site first (`fly deploy --config apps/relay/fly.toml --dockerfile apps/relay/Dockerfile .` from the repo root; see [release](../release/SKILL.md) and [docs/system/deploy.md](../../../docs/system/deploy.md)). Then follow [announce-on-x](../announce-on-x/SKILL.md) for each merged PR: one post or a recorded skip, no later job. A visible homepage or compare change can merit a positioning note; otherwise announce-on-x's skip criteria decide.
