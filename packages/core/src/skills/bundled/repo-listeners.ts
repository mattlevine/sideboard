/** Sideboard product skill — available in every worktree, not only this repo. */

export const REPO_LISTENERS_SKILL_COMMAND = 'repo-listeners';
export const REPO_LISTENERS_SKILL_NAME = 'repo-listeners';
export const BUNDLED_REPO_LISTENERS_PATH = 'bundled:repo-listeners';

export const REPO_LISTENERS_SKILL_DESCRIPTION =
  'Create or edit agent-written repo listeners under `.sideboard/listeners/<id>/` (run, optional expire, optional filter, optional spend, optional batch). Use when the user wants a host-run event source that wakes the orchestrator from stdout lines.';

export const REPO_LISTENERS_SKILL_BODY = `# Repo listeners

Agent-written event sources live in the **registered project** beside skills:

\`\`\`
.sideboard/listeners/<id>/
  run          # required — host runs this; each stdout line is one event
  expire       # optional — single ISO-8601 instant; host stops past it
  filter       # optional — gate script; stdin = event line
  spend        # optional — positive USD cap (spendLimitUsd); host stops wakes at/over spent
  batch        # optional — window (15m, 1h); kept lines coalesce into one wake per window
\`\`\`

\`<id>\` is the folder name (no leading dot). The project must be a registered Sideboard project. Sideboard.app (or \`sideboard serve\`) must be running for the host to discover and run listeners.

## Create or edit

1. Write or rewrite files under \`.sideboard/listeners/<id>/\` in the project cwd (or the registered repo path the user named).
2. Tell the person to enable the row in **Settings → Advanced → Repo listeners**. Agents **cannot** enable listeners (same bar as GitHub wakes Advanced). There is no MCP enable tool.
3. After enable, the host reconciles about every 5s. Rewriting \`expire\`, \`filter\`, \`spend\`, or \`batch\` on a running listener is picked up without a restart; rewriting \`run\` needs the process to exit or the person to toggle off/on.

Do not put account-scoped mail listeners here yet — repo folder only for this slice.

## \`run\`

- Shell script. Host invokes \`/bin/sh <path-to-run>\` with cwd = repo root (no \`+x\` required).
- Each **stdout line** queues one information-only wake (or joins the batch window when \`batch\` is set) on the workspace orchestrator (\`[Listener: <id>]\`, \`followUp: 'queue'\`). Not a git-button command.
- Keep the process alive for ongoing sources (\`while true; do …; done\`), or exit when the one-shot source is done.
- Prefer one meaningful line per event. Noise without a \`filter\` burns turns (and spend).

## \`expire\` (optional)

- File body: one ISO-8601 instant (e.g. \`2026-12-07T00:00:00.000Z\`).
- Past that instant the host **stops** the script and refuses wakes. Missing or invalid body = unbounded.
- Extend a window by rewriting the file to a later instant while the listener is still enabled.

## \`filter\` (optional)

- Sibling script. Host offers each event line on **stdin** (one line, newline-terminated).
- **Exit 0** → keep (wake). **Non-zero** → drop (no wake). Spawn failure → drop.
- Missing \`filter\` → keep all lines (current behavior).
- Host invokes \`/bin/sh <path-to-filter>\` with cwd = repo root. Keep it fast and non-interactive — a hanging filter stalls later lines for that listener.
- LLM-prompt filters are not supported yet; use shell / small programs only.

Example filter (keep lines that start with \`keep\`):

\`\`\`sh
#!/bin/sh
read line
case "$line" in
  keep*) exit 0 ;;
  *) exit 1 ;;
esac
\`\`\`

## \`spend\` (optional)

- Caps the **turns** this listener starts. It does **not** sandbox or stop the \`run\` script.
- File body: plan-shaped JSON \`{"spendLimitUsd": 5}\` (one line or pretty-printed) or a bare positive number (\`5\`) on the first non-empty line.
- Only finite **positive** USD counts. Missing or invalid file = **no cap** (current unlimited behavior).
- Host tracks recorded \`costUsd\` of wakes this listener started. Once spent is at/over the cap, further wakes are refused. While a capped wake is still in flight / queued, further wakes are also refused so a burst cannot overrun before cost lands. Expire and filter still gate first; person enable stays the only on-switch.
- Settings → Repo listeners shows **Cap / Spent** (or **Spent out**) when a valid spend file is present.

Example:

\`\`\`json
{"spendLimitUsd": 2.5}
\`\`\`

## \`batch\` (optional)

- File body: one window on the first non-empty line, same shape as a schedule \`every\`: \`30s\`, \`15m\`, \`1h\`, \`1d\` (at least \`1s\`). Missing or invalid file = one wake per kept line (current behavior).
- Expire and filter still gate each line first. Kept lines are buffered; the first one opens the window. At the window end the host sends **one** information-only wake listing them (\`[Listener: <id>]\`, "N listener events … (batch 1h)").
- One wake shows at most 25 lines (the newest). It says how many earlier lines were left out.
- Spend gates each batched wake. While spend refuses (or the send itself fails), lines stay buffered for the next window instead of being dropped.
- At \`expire\` the partial window flushes **once** (still spend-gated), then the host stops. Turning the listener off discards the buffer with no wake.
- Use it for "all my accounts, once an hour": a source that prints often, a person who wants one summary per window.
- Settings → Repo listeners shows **Batch 1h** (and **N buffered** while lines are waiting — the count comes from Sideboard.app, which runs the listeners).

## After you write

- Confirm Settings shows the row (\`run\`, and \`Filter\` / until / Expired / Cap·Spent / Batch when those files exist).
- Ask the person to flip the switch if they want wakes. Do not claim the listener is live until they enable it and Sideboard is running.
`;
