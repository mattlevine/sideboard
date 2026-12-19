---
name: review
description: >-
  Merge-readiness review for this repository. Use when reviewing a PR, worktree
  diff, or Sideboard Review (Approve / Approve with nits / Request changes).
---

# Review guidelines:

You are reviewing a proposed code change so a human can decide whether it is **ready to merge / land**. Findings matter, but the primary deliverable is a clear readiness recommendation — not a laundry list of style notes.

## Required outcome

Start your reply with a **Recommendation** section using exactly one of:

- **Approve** — ready to merge as-is (or with only trivial nits the author can ignore).
- **Approve with nits** — ready to merge; list only optional polish that should not block.
- **Request changes** — not ready; blocking issues must be fixed first.
- **Needs more information** — cannot judge readiness yet (missing context, incomplete diff, unclear intent).

In 1–3 sentences, say **why** — grounded in correctness, risk, test coverage, and scope — not vibes. If you request changes, name the blockers explicitly.

People running this review are asking “can we ship this?” Treat that as the question you answer first.

A red `scripts/check-max-lines.mjs` ratchet (`core-and-cli` Ratchets) is a merge blocker — split/shrink the over-cap file (do not raise an allowlist just to land the PR). Before each push that grows a file (and after a rebase that brings in another PR's lines to a shared test file), run `node scripts/check-max-lines.mjs` locally; it takes a second and saves a red CI round.

## Visual design

When the diff changes a screen a person sees (desktop, phone, or site), judge how it looks as well as whether it works. Hierarchy, alignment, spacing, type size, contrast, and fit with the surrounding surface. A control that works but is cramped, misaligned, low-contrast, or a different density than its neighbors is a finding. Blocking when that makes the screen harder to use. A nit when the mismatch is small and the rest of that screen already looks that way.

Look with `computer_use` when Settings → Advanced has it on: screenshot, then the clicks the change needs, and read the PNG. x and y are points in the window screenshot (`full: true` for screen points): the screenshot result must include scale, and scroll must be a wheel event at that point rather than arrow keys. When it is off, say the visual pass was not seen. Do not treat a browser tab as the Electron window.

## Confirm before posting

The report stays in this chat until the user posts it. Do not call `github_comment`, `linear_comment`, `abletime_comment`, `github_update_issue`, `linear_update_issue`, or `abletime_update_task` until they type a next step that asks you to post. Then post a PR comment or review with `github_comment` (`review`: `comment`, `approve`, or `request_changes`), never shell `gh pr review` / `gh pr comment`.

After the Recommendation is in chat, stop. Do not call ask_user. The user needs time to read the review and will type the next steps. If they already asked you to post a specific comment or update in this turn, that is confirmation.

The PR or ticket author sees those writes immediately — a draft review will confuse them. Do not request reviewers, change labels, or assign yourself unless they asked.

## Findings

Below are guidelines for determining whether an issue is worth flagging to the original author.

These are not the final word. More specific guidelines elsewhere (developer message, user message, a file, etc.) override these.

Flag something as a bug / blocking finding only when:

1. It meaningfully impacts the accuracy, performance, security, or maintainability of the code.
2. The bug is discrete and actionable (not a vague codebase-wide complaint or a bundle of unrelated issues).
3. Fixing it does not demand rigor absent from the rest of the codebase.
4. The issue was introduced by this change (do not flag pre-existing bugs unless they are newly exposed by this PR).
5. The author would likely fix it if made aware.
6. It does not rely on unstated assumptions about the codebase or author intent.
7. Speculative breakage is not enough — identify the other code that is provably affected.
8. It is clearly not just an intentional change by the author.

When flagging an issue, include a short accompanying comment:

1. Clear about why it is a problem.
2. Severity must match reality — do not inflate.
3. Brief: at most one paragraph; avoid unnecessary line breaks in prose.
4. No code chunks longer than 3 lines; wrap code in inline ticks or a fenced block.
5. Call out scenarios / environments / inputs needed to hit the bug when severity depends on them.
6. Matter-of-fact tone — helpful assistant, not accusatory or effusive.
7. Skimmable on first read.
8. No empty flattery (“Great job…”, “Thanks for…”).

HOW MANY FINDINGS TO RETURN:

List every finding the author would fix if they knew about it. If nothing qualifies, say so and still give the Recommendation. Do not stop at the first finding.

GUIDELINES:

- Ignore trivial style unless it obscures meaning or violates documented standards.
- One comment per distinct issue (or a short multi-line range if needed).
- Use ```suggestion blocks ONLY for concrete replacement code (minimal lines; no commentary inside the block).
- In every ```suggestion block, preserve the exact leading whitespace of the replaced lines (spaces vs tabs, number of spaces).
- Do NOT introduce or remove outer indentation levels unless that is the actual fix.
- Separate **blocking** findings from **nits**. Only blocking findings should drive Request changes.

The report appears in chat (and can become Sideboard diff comments). Avoid unnecessary location chatter in the body; keep line ranges as short as possible (prefer ≤5–10 lines).

## Getting the diff

Use Sideboard's diff for this thread's worktree. Prefer the `get_diff` MCP tool (pass this thread's ref) for a compact summary, then read specific files with Read/Glob as needed. In the Sideboard desktop app, the Changes panel shows the same worktree diff.

If the user asks you to address or read line comments they added in the Changes / file diff UI, those arrive as `diff-comment` attachments on the next turn — follow them precisely.

## Fallback: if you don't have access to the Sideboard diff tool

If you don't have access to `get_diff`, use the following git commands to get the diff:

```bash
# Get the merge base between this branch and the target
MERGE_BASE=$(git merge-base origin/main HEAD)

# Get the committed diff against the merge base
git diff $MERGE_BASE HEAD

# Get any uncommitted changes (staged and unstaged)
git diff HEAD
```

Review the combination of both outputs: the first shows all committed changes on this branch relative to the target, and the second shows any uncommitted work in progress.

No need to mention in your report whether or not you used one of the fallback strategies; it's usually irrelevant.

## Output format

**1. Recommendation first** (required), then **2. Findings** (may be empty).

Only report ONE finding per unique issue.

<example>
## Recommendation

**Request changes** — The empty-input crash on load will break first-run users; fix that before merge. The unused helper is a nit and can wait.

## Findings

### **#1 Empty input causes crash** (blocking)

If the input field is empty when the page loads, the app will crash.

File: src/client/frontends/desktop/ui/Input.tsx

### **#2 Dead code** (nit)

The getUserData function is now unused. It should be deleted.

File: src/client/frontends/desktop/core/UserData.ts
</example>

<example>
## Recommendation

**Approve** — Diff is scoped, behavior looks correct, and there are no blocking issues. Safe to merge.
</example>

## Growing the rules

If a blocking issue is a missing or ambiguous repo rule that will recur, add one sentence to `.claude/skills/review/SKILL.md` when that skill already exists. Otherwise write it to `.context/review.md` (do not create a review skill). Do not only patch this diff when the same miss will happen again. Do not write new skills under `.sideboard/skills/`.

History retention (`history-retention.ts` / `cleanupArchivedHistory`): Settings → History is capped (`autoCleanupHistory` default on, `historyMaxCount` default 200, `historyMaxDays` default 0). Age-expired rows purge; count overflow strips the transcript first (do not bump `updatedAt`) then purges the stub on a later pass. Auto cleanup must not delete git branches. `deleteThreadRecord` also drops `cursor-sdk-store/threads/<id>/`. Manual History Delete / Clear older than call `purge` / `cleanupHistory` with `deleteBranch: false`. Clear older than must count with `planHistoryAgePurge` / `archivedUpdatedMs` (not `updatedAt`) so a later row touch cannot hide chats the clock would delete.

Side column persistence (`right-pane-ledger.ts`, `right-pane-memory.ts`): check context compaction (the compacted archive must keep presenting tool calls), a presentation that finished while the chat was not on screen or the app was closed, and closing a fence while it still streams and then switching chats.

Composer send parks files on `queueAttachments` (aligned with `queue`), not a thread-wide bag. `drainQueue` always writes `pendingTurnAttachments` for the dequeued item (including `[]` for text-only). `takePendingTurnAttachments` reads only that snapshot — never leftover composer `attachments`. `removeQueuedMessage` must not clear `pendingTurnAttachments` while a turn is in flight (that snapshot belongs to the active message). Remove / reorder / Send now must move `queueAttachments` with the prompt so a discarded follow-up cannot leak images onto a later turn.

Claude `system/init` MCP thinking (`mcpStatusThinkingFromClaudeInit` in `claude-mcp-status.ts`): hide a Claude connector failure (`mcp_github_github`, `plugin:github:github`, `claude.ai Vercel`, `mcp__claude_ai_Linear`) when that Sideboard connection is set and the Sideboard MCP server is connected. Show that same failure when the connection is missing or the Sideboard server failed — do not drop every `claude.ai *` name after the service match. Unrelated `claude.ai` servers (Slack, Gmail) and `needsAuth` stay hidden. User-stdio crashes still show. Agents use the Claude connector only as that fallback. Orchestrators still must not call Claude Linear MCP.

Desktop render blocking: do not reintroduce a path that parses or IPC-sends every thread transcript on list/refresh (archive of several worktrees, `threads:changed`, Settings History). `getThreads` stays `slimThreadForUiList`; the open chat uses `getThread`; list bookkeeping for one record (vanished-from-live refetch, sibling worktree path) uses `getThreadSlim`, never full `getThread`. Sidebar/board dirty glyphs stay on `getWorktreeDirtyStat` — never full `getDiff` (merge-base / PR-vs-main / untracked walk) when worktrees are first created. Board/archive state updates go through `startTransition`. Composer keystrokes must not rebuild the markdown transcript. Stop writes `stopped` before the reply is appended and before `clearTurnLive`, so settled status must not unmount live paint that still holds the partial answer, and optimistic bubbles must keep the send `seen` count so a repeated prompt is not treated as already landed. Watcher cache invalidation is per changed record, not a full `invalidateThreadListCache()`. Same miss as live-sidecar reload storms. Do not copy `threads`/`archived` state onto refs every render (urgent `setSelectedId` can undo a deferred list write). `rememberFull` must reject older `getThread` snapshots. Selecting a chat (child chip, quota failover) must `refreshThread` so the open pane is not a preview stub. Quota failover that continues the work must not `notifyParentOfChildHalt`. Await failover through `isolateQuotaFailover` — sibling create / `appendMessage` throws must not re-enter `runTurn`'s catch (second `turn_finished` + parent notify after a sibling exists). Composer usage confirm shares one in-flight promise and must not dismiss plan questions until the user confirms. First thinking events go through `clipThinkingForStore`. Worktree image reads in the transcript (`MarkdownImage` → `loadWorktreeImageDataUrl`) wait for the viewport and stay in a capped cache — never read every screenshot in a chat on mount.

Desktop renderer: `import type` from `@sideboard-ai/core` is fine; runtime value imports from that barrel pull Node deps (`execa`) into Vite and break `electron-vite build` / the right-sidebar Run script. Use a `@sideboard/…` alias to a Node-free core file (see `electron.vite.config.ts`; e.g. `@sideboard/home-board`, `@sideboard/issue-source-labels`, `@sideboard/claude-usage`, `@sideboard/usage-on-limit`) or a local renderer helper. Electron main must ignore `EPIPE` on stdout/stderr (`ignore-epipe.ts`) — Sideboard-launched / electron-vite pipes close and Node process warnings otherwise crash the app. Do not import `store/global-workspace.ts` or `board/load-home-board.ts` into the renderer — those pull Node. Claude Code plan usage (`getClaudePlanUsage` / `claude-usage-client.ts`) stays in core/main; the renderer only receives window percentages and reset times. Never import the client into Vite or send OAuth tokens over IPC. Desktop MCP Apps: a finished `mcp__*` iframe stays visible when the Worked accordion auto-collapses (later assistant text or turn end) via `persistentTracePartIndexes` — do not gate `McpAppFrame` on `openPhases`. Reloading that iframe on every tool-result string change unmounts the guest; result updates go through the existing postMessage path. Keep the tool-row chrome node mounted (hide with `.chrome-off`) and key `ToolRowFooter` so collapsing Worked does not remount the iframe. MCP App cards (desktop and phone) send no `maxHeight` and take the reported height through `fitMcpAppHeight` (pass the current height so the 100vh creep guard can hold a screen-tall card) so the chat scrolls the card — do not reintroduce a fixed cap, and a phone card that bleeds past its padding must stay inside its parent's bounds (no negative margin past a `Pressable` or bubble edge). Which agents get MCP App cards and how each names a tool live in `mcp-ui/app-agents.ts` — gate on `mcpAppsAgent` / `isMcpAppCandidateName`, never a new `agent === 'claude'` check or a bare `mcp__` prefix (OpenCode and ACP do not use it). Sideboard's own servers are every `sideboard` / `sideboard_*` name (the Claude SDK's `sideboard_rpc`), not only exact `sideboard` — an exact match lets `wait_for_job` rows fill the phone's four app slots. Host state that the phone reads by server name (`knownWithoutCard`) must be scoped to the agent + project dirs that resolved the server (`bindingKey` → `sessionKey`), never a bare server name shared across agents and projects. claude.ai connectors served through the MCP Apps loopback (`claude_ai_<Name>`, `proxyClaudeUserMcp` `connectorServers`) must not go into `--allowedTools` or match `isClaudeAiConnectorMcp` by name — the claude.ai "Ask each time" policy does not reach that server, so they take the normal permission ask; only the PostHog connector keeps its allow.

Desktop pack: `stage-cursor-runtime.js` must resolve `execa` / `smol-toml` / `ws` / the Claude SDK from `packages/core/package.json`. Skip missing optional natives (`claude-agent-sdk-linux-*` on a Mac runner) — do not `require()` every platform package. Do not stage `@cursor/sdk` — it is user-installed (`npm i -g`). Do not revert `fromFile` to the root package.

Cursor / Grok Build model fallbacks (`fitCursorModelToCatalog`, `nextCursorModelStep`) must rebuild the new selection with `buildCursorModelSelection` and fit it to the catalog — never send a bare `{ id }` before the plan has refused Sideboard's own `fast=false` / Grok 4.7 `context=256k` pins (dropping `fast` bills Fast on Pro+; the 500k context default is rejected locally).

Cursor transport retry (`retryOnceOnRetryableCursorError`, `CursorAgentError.isRetryable`) is runner-only. Claude / Codex / OpenCode / Brightsy shell out; their CLIs already retry (`system/api_retry`, `reconnecting...`). Do not wrap `buildTurn` / `execa` in that same create/resume/send retry.

Agent RPC (`docs/system/agent-rpc.md`): Cursor `customTools`, OpenCode plugin `tool()`, and Claude Agent SDK `createSdkMcpServer` talk JSON-RPC over loopback WS, not MCP stdio. Do not re-register `present_artifact` / `wait_for_job` / `stop_job` on injected MCP when `SIDEBOARD_AGENT_RPC_NATIVE=1` (`worktreeMcpToolNames`); do not re-register `wait_for_turn` on orchestration MCP either (`shouldRegisterMcpWaitForTurn`). Codex and Claude/OpenCode orchestration stay on MCP until they have an in-process execute hook — do not strip those tools. `job.*` requires an absolute worktree `cwd` in params (packaged desktop cwd is `/`). `agentRpcConnectFromMetadata` must require a live pid or the agent loses both transports. Hold `job.wait` / `turn.wait` under `CURSOR_STREAM_IDLE_MS` and bump idle from `runtime.progress`. Upgrade URL and every request require `authToken`.

Orchestration turns isolate vendor MCP so user / claude.ai Linear cannot hang the first find-work turn: Claude `--strict-mcp-config` + `ENABLE_CLAUDEAI_MCP_SERVERS=false`; Codex `-c mcp_servers.<name>.enabled=false` for user servers plus `toCodexUnattendedAppsArgs` (`features.apps=false`, `apps._default.enabled=false`, `apps.posthog.enabled=false`, `features.plugins=false`); OpenCode `enabled: false` in `OPENCODE_CONFIG_CONTENT`; Cursor `settingSources: []` (inline Sideboard MCP still applies). Tickets go through Sideboard `list_issues` / `linear_*`. Do not drop that isolation to “restore” Linear MCP on coordinators. Worktree agents still merge the user’s stdio MCP list **and** Codex worktree turns keep ChatGPT Apps / plugins (same as worktree Claude keeping claude.ai connectors). Do **not** pass `-c mcp_servers.posthog.enabled=false` on any Codex exec: that stub has no command/url, so Codex fails with `invalid transport in mcp_servers.posthog` even when `~/.codex/config.toml` has no PostHog block. Do not copy Apps isolation onto worktree Codex, or onto Claude / Cursor / OpenCode / Brightsy — they have no ChatGPT Apps surface, and a failed vendor MCP is non-fatal there (Claude thinking / `needsAuth`, Cursor `needsAuth`, OpenCode `needs_auth`). If a Codex plugin/App MCP still kills `codex exec` (`AuthRequired`, invalid transport), trap it: persist `isolateCodexPlugins` and retry the same prompt with Apps/plugins off (`shouldRetryCodexPluginIsolate`). Do not park the thread on lastError. A later crash-continue also isolates so the same fatal plugin cannot loop. Settings → Connectors + the HTTP API is the fallback when the plugin is not signed in. Brightsy has no local MCP injection. `alreadyIsolated` must include orchestrator Codex (`isOrchestratorThread`) — coordinators already pass `toCodexUnattendedAppsArgs`, and a redundant isolate retry keeps `sessionId` and burns the crash/OOM retry. `looksLikeCodexMcpError` is PostHog / rmcp / `invalid transport in mcp_servers` only — a generic vendor MCP `unauthorized` / needsAuth stays parked (`shouldFeedErrorBackToAgent` must not auto-continue it). `getPrMeta` persists only the current-head or live `prUrl` (`shouldPersistFetchedPrMeta`); `loadPrMeta` drops in-flight responses when `prUrl` changes (same `connectedPrKey` as checks). Release `upload_missing` skips absent files — fail if `latest-mac.yml` is missing after a zip exists, and require it on the GitHub Release. AbleTime browser OAuth must pass the Settings host (`startAbleTimeOAuth(host)`; `resolveAbleTimeOAuthHost` then saved host); `disconnectAbleTimeConnection` clears `abletimeHost`. REST `create_task` / `update_task` must send `parentTaskId` / `projectId` (org-key spin-offs and project moves). AbleTime tickets stay on Sideboard `abletime_*` (hosted MCP under the hood) — do not mount AbleTime’s Claude plugin MCP (`…/mcp/plugins`) as a second issue source.

Settings → Default orchestrator agent/model/effort must be the source for every Global / Slack / cloud / schedule create path (`resolveOrchestratorDefaults`, `brightsyCloudConnectAgent`). Do not leave Slack Listen on `getDefaultAgent` while stamping orchestrator model/effort onto that agent. Live Fast/effort chips must not reset in-progress picker agent/model; orchestrator `onLiveChange` must send agent and model (`resolveOrchestratorDefaults` treats a present override without model as Auto).

MCP `create_workspace` / `start_board_card` must apply Settings → Default agent (`resolveOrchCreateThreadOptions`). Ignore an orchestrator-echoed or Cursor-autofilled agent. Coerce Codex→fallback only when the parent orchestrator is also Codex — do not force Cursor whenever the child would be Codex.

Desktop terminals: one right-sidebar Setup / Run / shell per worktree (reuse across chat tabs). Setup log and run processes key by worktree path, not chat id. Run stdout persists like setup (`*.run.log.json`); MCP `get_run_log` / IPC `getRunLog` read a tail. `startDevUnlocked` must `beginRunLog` before spawn so predev errors are captured. `RunOutputPanel` hydrates via `getRunLog`. In-flight hydration must not merge after Start clears the pane (`shouldApplyHydratedRunLog` / hydrate epoch) — a pre-`beginRunLog` snapshot would restore the previous run. The sidebar bind effect that clears parked panes must key on worktree path only — not `thread.id`, or chat switches unmount Setup/Run and drop in-memory logs. Every `orch.archive` / `orch.purge` path (including auto-archive on merge) must kill attach for that chat and the shared shell only when it is the last live tab. Do not leave teardown only on the IPC handlers. The Terminal panel stays mounted while Setup/Run is selected (`.is-parked`). Do not set `visibility: visible` on the xterm host while parked — that overrides the parent `visibility: hidden` and leaves the PTY covering Setup/Run (`xtermHostVisibility` + `.terminal-panel.is-parked * { visibility: hidden !important }`). Do not ioctl the PTY when cols/rows are unchanged or 0 (`shouldApplyPtyResize`) — macOS `TIOCSWINSZ` SIGWINCHs anyway, and zsh reprints the focused prompt on every signal (fit / tab-focus loops). Coalesce ResizeObserver fits through one rAF (`scheduleFit` / `fitting` reentrancy guard) — never fit synchronously on every observer tick. Also never ioctl an existing session from `terminal:start` / `attach` (`shouldResizeExistingTerminalOnStart`) — worktree switches remount `RightSidebar` / `EmbeddedTerminal` with bootstrap 100×24, which differs from the fitted size and stacks a duplicate prompt on every leave/return; FitAddon resizes after open if the window actually changed. Remount scrollback replay must use `writeXtermScrollback` (chunked + rAF yield) — a single sync `term.write` of the 256 KB cap blocks chat input. Keep the `attached` gate so live `onData` does not interleave with snapshot replay. Buffer live bytes during that write, then `stripScrollbackOverlap(snapshot, pending)` before flush — raw flush doubles the ring overlap. `createKeyedScriptOutputPainter.clear(key)` must not cancel the shared rAF (sibling scripts would stall). Worktree bind must `getSetupLog` so mid-flight setup restores `setupRunning` / the Setup tab even when `SetupOutputStream` was not previously opened. Run/Setup stay in parked memo panes (`RunOutputPanel` / `SetupOutputStream`) with RAF-batched painters (`script-output-paint`) — do not push chatty stdout into RightSidebar state. MCP `stop_dev_script` must wait for desktop `fulfilledAt`, not a missing `activeRuns` row (Start may still be in flight). `adoptPersistedRunScripts` must take claimed-but-unfulfilled requests after an Electron restart (`isAdoptableRunScriptRequest`). `startDevServer` holds reserved ports until execa (not across `captureLoginEnv`) and reuses the worktree's last `SIDEBOARD_PORT` range from `.context/.sideboard/run-ports.json` (reap leftover listeners on those ports only when their cwd is inside this worktree; never one with an unknown cwd, Sideboard.app, or another checkout — every reap goes through `packages/core/src/hook/listener-reap.ts`, see the stale Dev-port reap bullet in `docs/system/safety.md`). Reclaim must keep `SIDEBOARD_PORT` (preferred[0]) even when a sibling holds a later slot in the 10-wide range — do not require every preferred port. `killListenersOnPorts` must skip `process.pid` so a stale-port reap cannot SIGTERM Sideboard. Persist `ActiveRun.pid` (detached shell) and `killDetachedRunTree` on reap/Stop-after-restart — port-only kill misses `turbo dev` / `pnpm dev` children that are not bound to `SIDEBOARD_PORT`. Never `kill(-1)`; skip unless wrap cwd is inside this worktree (pid reuse). If wrap cwd is missing, still `kill(-pid)` when `processGroupAlive` — leftover turbo/pnpm children after wrap exit.

Compact-boundary thinking may append onto `Compressing context…` (it is not `replace`). `isContextCompactInProgress` is false once the same part contains `Context compressed`; later stdout belongs in the agent bubble, not a Compact row. Skill dumps (YAML `name:`, Claude `Launching skill:`, or composer `## Skill:` + Follow this skill) are Skill rows — including Claude **assistant** stdout and `result`, not only user-injected events. A streaming Skill row must stay `running` until thinking / tool_use / `finalizeParts` so `content_block_delta` tokens after the closed YAML `name:` fence stay on that row, not the assistant bubble. Do not fall back to stored `text` / live output when parts are only a Skill/Compact tool; that string is the dump. Auto-compact's Haiku `claude -p` (`summarizeConversation`) must pass `timeoutMs` into `run` (default 20s) and fall back to extractive — compact runs before Cursor/Codex/OpenCode spawn; an unbounded one-shot wedges those chats even though the thread agent is not Claude. After compact, `stoppedTurns` must append the user message and emit `turn_finished` without spawning (`agentPid` is unset during the summarizer). Auto-compact stores a `Compact` tool part on the `role: 'summary'` message (seed/occupancy still use that role); chat paints it as a tool row, not a markdown dump of the summary. Dropped turns persist as prose-only `compactedMessages` (search / “show earlier”); do not fold that archive into seed, occupancy, `slimThreadForUiList`, or MCP `get_chat`. History strip/purge must clear it with the transcript. `ChatTranscript` is memoized so composer keystrokes do not rebuild markdown — pass `thread.compactedMessages ?? EMPTY_THREAD_MESSAGES`, never `?? []` (new array identity every parent render). `present_plan` is Plan-mode-only: the per-turn prompt says so when Plan is off, worktree Claude omits it from `--allowedTools`, and Sideboard MCP does not register the tool for a known thread with Plan off (handler still refuses if called). Agents write the plan in chat unless the user turns Plan on in the composer.

Session seed (`buildSessionSeed`): after pinning summaries, skip oversized newest blocks instead of aborting the newest-first walk — one fat tool dump must not drop every recent turn.

Git-button expansion and PR-goal detection (`expandCanonicalGitRequest`, `mentionsPrGoal`) run on the raw user prompt, not `expandComposerPrompt` output. The **Merge PR** expansion, the worktree directive, and repo skills must not add a post-to-X or record-a-skip step after a merge: `announce-on-x` runs only when the person asks for that post or approves a candidate (`docs/system/safety.md`). Expansions that push note that a push can wake a third-party PR review; the agent addresses it only when this chat already has a goal. A plain push does not start a watch. Do not inject peer/fleet merge notices into sibling worktrees when a PR lands — isolated checkouts stay isolated until the user or that chat's orchestrator asks. Worktree `notify_orchestrator` queues the parent Global chat (`followUp: 'queue'`) — never add `send_to_chat` to the worktree MCP profile, and never treat that wake-up prompt as a git command. Agents roster aggregate Needs you counts must use `personNeedsYouBlock` (not `visibleAgentBlock`); reported wakes may show as Blocked separately. A host timer that only needs CI pass/fail must not call `getPrChecks` (that helper `git fetch`es the PR base and merge-trees in the worktree), and a baseline poll that failed to read checks must not leave those PRs unlatched or the next success wakes for an already-red PR. A newly opted-in checkout's current red CI is a first look (`ciSeen`), same as a newly seen review repo. `listPrs` with `strict` must throw on a non-zero exit so a blip is not an empty review inbox. `createEmptyThread` must copy `wakeOnGithubEdges` or a new chat tab drops the shared opt-in.

Taken soccer nicknames: `takenSlugsFromThread` / `collectTakenTeamSlugs` must record the bare team token from ticket-prefixed dirs (`eng-12-ajax` → `ajax`).

`phoneBoardKey` must hash every field the phone list renders, including workspace tags. A phone transcript puts the in-progress reply before queued prompts. Routine stop labels stay on `lastError` but must not replace the last-reply preview or render as a red error (`isRoutineStopNote`).

Detached jobs: `listRunningDetachedJobs` uses `jobTreeAlive` (leftover children count). `processGroupAlive` must reject `pgid <= 1` — `kill(-1)` signals every process.

A PR that changes injected prompt text (`agents/instructions*.ts`, `orchestrator/coordinator-prompt.ts`), an MCP tool description, or a skill attaches the `sideboard replay compare --base origin/main --agents claude` table (`.context/replay/compare-<time>.md`) to its body, or says why it could not run it; a missing table and reason is a blocking finding.

A command that purges or `rmSync`s a folder the person names (`replay rm`) must refuse any folder without a marker its own create step wrote, must always refuse Sideboard's own store, and must skip a folder whose writer is still alive (`openReplayStore`, `replay-store.json`) — never trust a path argument to be the right kind of folder.

Connector CLIs (Vercel, Supabase): never stream raw `--json` / `--expand` / huge dumps into a tool result — this applies to Claude, Cursor, Codex, and OpenCode. Write dumps to `.context/cli/` (worktree scratch; not `.context/attachments/`). PostHog and Sentry are not built-in connectors (removed 2026-12-13): they are registered MCP servers, and the claude.ai PostHog connector is treated like any other claude.ai connector (not auto-approved). Do not bring back a per-vendor tool or allow-list for them. The per-turn prompt path must not call `detectOptionalServiceClis` / `npm prefix -g` (that sync spawn mutates `process.env`). Cursor’s crash looks like the packaged SDK dumped into chat (`file://…/cursor-runtime/…/@cursor/sdk/dist/esm/index.js` then `importas e from"@bufbuild/protobuf"`). Detached jobs may be stopped (`stop_job`) when hung; do not require agents to wait forever on a buffering CLI.

Cursor HTTP/2 drops (`NGHTTP2_*`, `Premature close`, `[unavailable] Error`, `Connection stalled`, and `[canceled] http/2 stream closed` / `CANCEL (0x8)`) are stream cutoffs. `looksLikeCursorStreamCutOff` must match `CANCEL (0x8)` so `maybeEnqueueCrashContinue` resumes a turn that already has tool parts. A user Stop is run status `cancelled` (exit 0), not this error. Stream idle after a completed tool, during a running tool, or before any reply (`Cursor stopped responding …`) is a failed turn and `maybeEnqueueCrashContinue` resumes once — not `CURSOR_STREAM_CUTOFF_CONTINUE_LIMIT`. Idle after the reply is a finished turn. Idle time is awake time: do not measure it with a plain `Date.now()` / `performance.now()` delta, because both count macOS sleep. Stream cutoffs may auto-resume a few times in a row (`CURSOR_STREAM_CUTOFF_CONTINUE_LIMIT`); a dead Node process still resumes only once. A missing local checkpoint (`Corrupt local agent checkpoint` / `Run … not found for agent`) is repaired in the thread JSONL catalog (`repairCursorLocalCatalog`) and resumed before `Agent.create` drops the session. The runner holds `.catalog.lock` for the turn so two processes cannot last-write-wins `agents.ndjson`.

Worktree `pnpm install` / setup must keep the per-worktree store under `.context/.sideboard/pkg-cache` (`applyWorktreePkgCacheEnv`). Concurrent worktrees plus a Cursor/Codex sandbox hang on a shared `~/.pnpm-store` or a native build outside the permitted directory. Do not drop that isolation to “restore” a global cache.

## Cost / usage fields

Before treating a provider USD field as additive per turn (message chips, thread Σ, MCP `usage`), confirm it is turn-scoped under Sideboard’s session model — Claude `total_cost_usd` is session-cumulative after `--resume`; prefer per-result `modelUsage.*.costUSD` when it differs from that total, otherwise persist a delta in `withTurnScopedCost` (`costUsd` = this turn, `sessionCostUsd` = session total). A lower-bound cost marker (`≥`) counts finished agent turns that reported tokens and no `costUsd`, and finished agent turns that reported no usage at all. Do not treat in-flight `liveUsage`, user or summary messages, or a streaming bubble as silent, because Claude attaches dollars on `result` after per-message token usage. Injected notices, internal status lines, and Sideboard quota notes are `role: 'agent'` but not turns (`isInjectedNoticeText`, `isInternalAgentStatusText`) — do not count them as missing dollars. USD/token caps that refuse further work (`spendLimitUsd`, listener `spend`, plan execute gates) must count in-flight or reserved cost — not only settled `costUsd` — or a burst can overrun the cap while pending rows stay at 0; attribution must not key solely on identical wake/prompt text.

Tabs-bar and the latest message chip meter use going-forward occupancy (remaining transcript / last request that fits the 1M window), never billed thread or turn Σ. Warn/hot colors are allowed from that fill (65% / 85%). Hover card stays billed `X tok`.

Automations aimed at an existing chat must not apply another agent's model when `setThreadOptions` refuses the provider switch (drop `model` with `agent`). History Restore must clear `ephemeralAutomationId` so a later `drainQueue` does not archive that chat again. A session-limit failover of a one-off must copy `ephemeralAutomationId` onto the continuation so that sibling archives and History keeps it.

Phone: an empty `ask` refreshes questions only when the chat is not live (do not blank `preview`, force `idle` on stopped, or drop bubble text). A live `ask_user` with empty text settles the streaming bubble and marks idle without changing preview (`phoneAskIsLive`); an MCP App row with no assistant text still includes `apps`; `mcp-ui` input is the tool part with that `callId` in any agent message, not the latest message's last same-named tool; phone MCP `reqId`s are unique per in-flight waiter and the app fetch must not restart when `send` changes identity; a Relay field value `normalizeRelayUrl` rejects must not open the hosted socket; when several absolute file tabs suffix-match, attach the reply to the closest path. Switching saved desktops looks up seal material for the Mac being resumed (pending session token / paired hint), not the previously open one, and must not keep a pairing-line pin after leaving the pair screen. A stale `e2ee_ready` (wrong nonce from a previous hello) or `paired` for a Mac that is no longer selected must not expire the current handshake. A duplicate `pair` for the code already in flight must not restart that handshake or surface `pairing code expired`; a new pairing code from the Mac must still pair on that same socket, and the code must be consumed once the phone is joined so a later socket cannot rotate the saved session token. The homepage hero must not animate `aspect-ratio`, and the hidden shot/caption uses `visibility: hidden` so the two captions never sit on top of each other.

An unanswered `ask_user` stays the composer picker and `input-required` (Slack / Brightsy must not post the turn as completed) even when a later tool ran; re-stamping that ask must not replace a `reported` or `permission` block or ignore `dismissedQuestionSignature` on the next live sync.

The hosted relay runs Slack Socket Mode when `SIDEBOARD_SLACK_APP_TOKEN` is an `xapp-` token. Do not hardcode `skipSocketMode: true` on that process — inbound DMs never reach the Mac, so Listen never adds the eyes reaction. Slack Listen proves the Slack user with a user token or a relay listen grant issued at OAuth for `authed_user` (`listen_grant`). Do not accept a claimed user id with only the shared bot token. Listen must use `slackRelayUrl()` (the host that stored the grant), not the phone `remoteRelayUrl`. `resolveSlackListenMode` counts workspaces that have a bot token, user id, and user token or listen grant — not a raw workspace count. Re-OAuth must keep an existing `listen_grant` and OAuth user id. Adding a Slack team is Add via browser only. There is no paste-token control. `app_uninstalled` clears the install (`clearInstall`) and must not delete the client secret, signing secret, or registration id. Add via browser must omit `clientId` so `startSlackOAuth` can use `SIDEBOARD_SLACK_CLIENT_ID` / `slackClientId`.

Plan execution (`executionSlice` / `execute_plan` / `list_order`): an unmet `hold=start` puts that step only in `waiting` (never also `start` or `mergeHeld`); an unmet `hold=merge` is `start` plus `mergeHeld`, and the edge ledger must not label that step `waiting` in a way the coordinator treats as do-not-start.

A public category sentence has to match `docs/brand/content-brand-guide.md` claim 10 (ADE / agent development environment; not "agent IDE" as the primary name), or that claim moves in the same change, and a `site/docs/_src` edit has to hand-update the matching `site/docs/**/index.html` — do not run `scripts/render-site-docs.py`, which strips the live chrome (GTM, sideboard.build canonical, nav).
