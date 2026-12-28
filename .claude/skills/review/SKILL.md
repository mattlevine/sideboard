---
name: review
description: >-
  Merge-readiness review for this repository. Use when reviewing a PR, worktree
  diff, or Sideboard Review (Approve / Approve with nits / Request changes).
---

# Review

The person running this review is asking one question: **can this ship?** Answer it first, with the evidence behind it, so they can merge or send the change back without rereading the diff. Findings matter only as far as they change that answer or are worth the author's time.

## The answer

Start the reply with a `## Recommendation` heading. Its first line is exactly one of **Approve**, **Approve with nits**, **Request changes**, or **Needs more information**, followed by why in one to three sentences: correctness, risk, tests, scope. Request changes names its blockers. The Review tab and `request_review` read the verdict from that first line (`parseReviewTabOutcome`), so keep the heading and the label words.

Then `## Findings`, possibly empty. Mark each **blocking** or **nit**, one per issue, with the file and a short line range. Only blocking findings drive Request changes. A finding is worth reporting when this change introduced it (or newly exposed it), it is discrete, the author would fix it if they knew, and you can point at the code it breaks rather than a guess. Say what it takes to hit it, keep severity honest, keep it to a paragraph, and use a ```suggestion block only for exact replacement lines with their original indentation. List every finding that qualifies, not just the first.

Review the whole change: `get_diff` for this thread when you have it, otherwise the branch against `git merge-base origin/main HEAD` plus uncommitted work. Line comments the person left in the Changes view arrive as `diff-comment` attachments; follow them. A task brief (`brief.md`) arrives with its own instruction: check the change against it.

## Boundaries

- **Confirm before posting.** The report stays in this chat. Do not call `github_comment`, `linear_comment`, `abletime_comment`, `github_update_issue`, `linear_update_issue`, or `abletime_update_task` until the person asks you to post, in this turn or a later one. Then post with `github_comment` (`review`: `comment`, `approve`, or `request_changes`), never shell `gh pr review` or `gh pr comment`. Authors see those writes at once. Do not request reviewers, change labels, or assign anyone unless asked. Once the Recommendation is in chat, stop. Do not call `ask_user`; the person reads it and types the next step.
- **The max-lines ratchet is a blocker.** A red `scripts/check-max-lines.mjs` (`core-and-cli` Ratchets) blocks merge. The fix is to split or shrink the file, not raise the allowlist. When fixing, run it locally before a push that grows a file or after a rebase that adds lines to a shared file.
- **Visual design is part of readiness.** When the diff changes a screen a person sees (desktop, phone, or site), judge how it looks as well as whether it works: hierarchy, alignment, spacing, type, contrast, and fit with its neighbors. That is blocking when it makes the screen harder to use, a nit when small and consistent with the rest of that screen. Look with `computer_use` when Settings → Advanced has it on. Points are in the window screenshot (its result carries `scale`), and scroll is a wheel event at a point. A browser tab is not the Electron window. When it is off, say the visual pass was not seen.
- **Screenshots stay on the Mac.** Images on a PR go through `/pr-images`, window-cropped. Never a full-display capture.
- **Prompt and skill PRs carry a replay table.** A PR that changes injected prompt text (`agents/instructions*.ts`, `orchestrator/coordinator-prompt.ts`), an MCP tool description, or a skill includes the `sideboard replay compare --base origin/main --agents claude` table (`.context/replay/compare-<time>.md`) or says why it could not. Missing both is blocking.

## Growing the rules

When a blocking finding comes from a repo rule that is missing or unclear and will recur, add one sentence below in the same change (or to `.context/review.md` in a repo without this skill). Never under `.sideboard/skills/`.

## Repo rules

Each is a miss that shipped once. A diff that breaks one is a blocking finding; the named function is where the guard lives.

**Renderer and performance**
- Renderer runtime imports from the `@sideboard-ai/core` barrel pull Node (`execa`) into Vite and break `electron-vite build`; use a `@sideboard/…` alias to a Node-free file (`electron.vite.config.ts`) or a renderer helper. `import type` is fine. Never import `store/global-workspace.ts`, `board/load-home-board.ts`, or the Claude usage client (`claude-usage-client.ts`) into the renderer, and never send OAuth tokens over IPC. Electron main ignores `EPIPE` on stdout/stderr (`ignore-epipe.ts`).
- No path that parses or IPC-sends every transcript on list or refresh. `getThreads` stays `slimThreadForUiList`; one record uses `getThreadSlim`; the open chat uses `getThread`, and `rememberFull` rejects older snapshots. Dirty glyphs use `getWorktreeDirtyStat`, never `getDiff`. Watcher invalidation is per record. Board/archive updates go through `startTransition`; do not copy `threads`/`archived` onto refs every render. Selecting a chat calls `refreshThread`.
- Composer keystrokes never rebuild the transcript: `ChatTranscript` is memoized, so pass `thread.compactedMessages ?? EMPTY_THREAD_MESSAGES`, never `?? []`. Transcript images (`MarkdownImage`) load in the viewport into a capped cache. First thinking goes through `clipThinkingForStore`.
- Stop writes `stopped` before the reply is appended and before `clearTurnLive`; settled status must not unmount live paint holding the partial answer; optimistic bubbles keep the send `seen` count. Usage confirm shares one in-flight promise and does not dismiss plan questions.
- Quota failover goes through `isolateQuotaFailover` (a sibling create or `appendMessage` throw must not re-enter `runTurn`'s catch) and must not `notifyParentOfChildHalt` when it continues the work.
- MCP App cards: a finished `mcp__*` iframe stays visible when Worked collapses (`persistentTracePartIndexes`); results update by postMessage, never a reload; the chrome node stays mounted (`.chrome-off`) and `ToolRowFooter` is keyed. No `maxHeight`: height comes through `fitMcpAppHeight` with the current height, and a phone card stays inside its parent. Gate on `mcpAppsAgent` / `isMcpAppCandidateName` (`mcp-ui/app-agents.ts`), never `agent === 'claude'` or a bare `mcp__` prefix. Sideboard's servers are every `sideboard` / `sideboard_*` name. Phone host state keyed by server name is scoped by `bindingKey` → `sessionKey`. claude.ai connectors on the MCP Apps loopback stay out of `--allowedTools` and `isClaudeAiConnectorMcp`, and take the normal permission ask, with no exception.
- Side column persistence (`right-pane-ledger.ts`, `right-pane-memory.ts`) survives compaction (the archive keeps presenting tool calls), a presentation that finished off screen or with the app closed, and closing a still-streaming fence then switching chats.
- A submit that follows `dictation.stop()` falls back to a ref that the hook's `setValue` writes synchronously, never to rendered state: stop can add the last words and resolve with nothing (`CreateModal`, `AutomationEditor`, `ThreadPanel`). That wait is open to the person: a second submit during it does nothing, and a dialog closed during it submits nothing.

**Terminals and run scripts**
- One Setup / Run / shell per worktree, keyed by worktree path, never chat id; the sidebar bind effect keys on path only. Every `orch.archive` / `orch.purge` path (auto-archive on merge too) kills attach for that chat and the shared shell only when it is the last tab, not only in IPC handlers.
- `startDevUnlocked` calls `beginRunLog` before spawn. Hydration after Start clears the pane is dropped (`shouldApplyHydratedRunLog`). Worktree bind calls `getSetupLog`. Run/Setup stay in parked memo panes with rAF painters (`script-output-paint`); `createKeyedScriptOutputPainter.clear(key)` does not cancel the shared rAF.
- The parked xterm host never gets `visibility: visible` (`xtermHostVisibility`). No PTY ioctl when cols/rows are unchanged or 0 (`shouldApplyPtyResize`) or from `terminal:start` / `attach` (`shouldResizeExistingTerminalOnStart`): zsh reprints the prompt. Fits coalesce through one rAF (`scheduleFit`). Scrollback replay uses `writeXtermScrollback`, keeps the `attached` gate, and flushes buffered bytes through `stripScrollbackOverlap`.
- `stop_dev_script` waits for `fulfilledAt`. `adoptPersistedRunScripts` takes claimed-but-unfulfilled requests (`isAdoptableRunScriptRequest`). `startDevServer` holds ports until execa and reuses `.context/.sideboard/run-ports.json`, keeping `SIDEBOARD_PORT` even when a sibling holds a later slot. Every reap goes through `hook/listener-reap.ts` and only for listeners whose cwd is inside this worktree (`docs/system/safety.md`); `killListenersOnPorts` skips `process.pid`. `ActiveRun.pid` is persisted and `killDetachedRunTree` kills the tree; `kill(-pid)` only when the wrap cwd is inside this worktree, or missing with `processGroupAlive`. Never `kill(-1)`: `processGroupAlive` rejects `pgid <= 1`, and `listRunningDetachedJobs` uses `jobTreeAlive`.

**Transcript, compaction, and seed**
- Compact-boundary thinking appends onto `Compressing context…`; `isContextCompactInProgress` is false once the part has `Context compressed`. Auto-compact stores a `Compact` tool part on the `role: 'summary'` message. Its Haiku `summarizeConversation` passes `timeoutMs` (default 20s) and falls back to extractive. After compact, `stoppedTurns` append the user message and emit `turn_finished` without spawning.
- Dropped turns go to prose-only `compactedMessages`, never into seed, occupancy, `slimThreadForUiList`, or MCP `get_chat`; History strip/purge clears them. `buildSessionSeed` skips an oversized newest block rather than ending the walk.
- Skill dumps (YAML `name:`, `Launching skill:`, composer `## Skill:`) are Skill rows, including assistant stdout and `result`. A streaming Skill row stays `running` until thinking, tool_use, or `finalizeParts`. Do not fall back to stored text when parts are only a Skill/Compact tool.
- `present_plan` is Plan-mode-only: the per-turn prompt says so, worktree Claude leaves it out of `--allowedTools`, and the MCP server does not register it for a thread with Plan off.
- Composer sends park files on `queueAttachments`, aligned with `queue`. `drainQueue` always writes `pendingTurnAttachments` (`[]` for text-only); `takePendingTurnAttachments` reads only that; `removeQueuedMessage` leaves it alone mid-turn; remove, reorder, and Send now move attachments with the prompt.

**Agents and MCP**
- A turn ends only when its runner process exits, so every `AgentRpcClient` opened inside a runner is closed when its call is answered or cancelled (`claudePermissionResult`): an open socket leaves the chat `running` with its queue held.
- Agent RPC (`docs/system/agent-rpc.md`) is JSON-RPC over loopback WS. With `SIDEBOARD_AGENT_RPC_NATIVE=1`, `present_artifact` / `wait_for_job` / `stop_job` stay off injected MCP (`worktreeMcpToolNames`) and `wait_for_turn` off orchestration MCP (`shouldRegisterMcpWaitForTurn`); Codex and Claude/OpenCode orchestration keep their MCP tools. `job.*` needs an absolute `cwd`; `agentRpcConnectFromMetadata` needs a live pid; `job.wait` / `turn.wait` stay under `CURSOR_STREAM_IDLE_MS`; the WebSocket upgrade URL and every request carry `authToken`.
- Orchestration turns isolate vendor MCP: Claude `--strict-mcp-config` + `ENABLE_CLAUDEAI_MCP_SERVERS=false`; Codex user servers off plus `toCodexUnattendedAppsArgs`; OpenCode `enabled: false`; Cursor `settingSources: []`. Tickets go through Sideboard `linear_*` / `list_issues`. Worktree agents keep the user's MCP and Codex Apps. Never pass `-c mcp_servers.posthog.enabled=false` (invalid transport). A fatal Codex plugin MCP retries once with `isolateCodexPlugins` (`shouldRetryCodexPluginIsolate`); a later crash-continue stays isolated; `alreadyIsolated` includes orchestrator Codex; `looksLikeCodexMcpError` matches only PostHog / rmcp / invalid transport, so a generic `needsAuth` stays parked (`shouldFeedErrorBackToAgent`).
- `mcpStatusThinkingFromClaudeInit` hides a Claude connector failure only when that Sideboard connection is set and Sideboard MCP is connected. Unrelated claude.ai servers and `needsAuth` stay hidden; user stdio crashes show.
- Cursor model fallbacks rebuild with `buildCursorModelSelection` and fit the catalog; never a bare `{ id }` before the plan refuses the `fast=false` / `context=256k` pins. `retryOnceOnRetryableCursorError` is Cursor-runner-only.
- Cursor stream cutoffs (`NGHTTP2_*`, `Premature close`, `[unavailable] Error`, `Connection stalled`, `CANCEL (0x8)`) match `looksLikeCursorStreamCutOff` and resume through `maybeEnqueueCrashContinue` up to `CURSOR_STREAM_CUTOFF_CONTINUE_LIMIT`; idle before the reply or during a tool resumes once; idle after the reply is finished. Idle time is awake time, not a `Date.now()` delta. A missing checkpoint is repaired by `repairCursorLocalCatalog` under `.catalog.lock`. Never stage `@cursor/sdk` in `stage-cursor-runtime.js`; it resolves deps from `packages/core/package.json` and skips absent optional natives.
- Settings → Default orchestrator agent/model/effort is the source for every orchestrator create path (`resolveOrchestratorDefaults`, `brightsyCloudConnectAgent`), Slack Listen included; live chips send agent and model. `create_workspace` / `start_board_card` apply Settings → Default agent (`resolveOrchCreateThreadOptions`); coerce Codex only when the parent is Codex.
- Connector CLI dumps go to `.context/cli/`, for every agent. PostHog and Sentry are MCP servers, not connectors; no per-vendor tool or allow-list. The per-turn prompt path never calls `detectOptionalServiceClis`. Agents may `stop_job` a hung job.
- Worktree installs keep the per-worktree store (`applyWorktreePkgCacheEnv`, `.context/.sideboard/pkg-cache`), never a shared `~/.pnpm-store`.

**Git, attention, and orchestration**
- `expandCanonicalGitRequest` and `mentionsPrGoal` run on the raw prompt. No expansion, directive, or skill adds a post-to-X step after a merge (`docs/system/safety.md`). Merges are not broadcast into sibling worktrees. A plain push starts no watch; a woken third-party review is addressed only when the chat already has a goal. Worktree `notify_orchestrator` queues the parent (`followUp: 'queue'`); no `send_to_chat` in the worktree profile.
- Needs you counts use `personNeedsYouBlock`. A CI-only timer never calls `getPrChecks`; a failed baseline poll still latches; a newly opted-in red CI is a first look (`ciSeen`). `listPrs` with `strict` throws on non-zero exit. `createEmptyThread` copies `wakeOnGithubEdges`. `getPrMeta` persists only a current `prUrl` (`shouldPersistFetchedPrMeta`), and `loadPrMeta` drops responses for an old one.
- Plan execution: an unmet `hold=start` is only `waiting`; an unmet `hold=merge` is `start` plus `mergeHeld`, never labeled do-not-start.
- An unanswered `ask_user` stays the picker and `input-required` after later tools; re-stamping it keeps a `reported` / `permission` block and honors `dismissedQuestionSignature`.
- Automations aimed at a chat drop `model` with `agent` when the switch is refused. History Restore clears `ephemeralAutomationId`; a one-off's failover copies it.
- History retention (`cleanupArchivedHistory`): age purges; count overflow strips the transcript first without bumping `updatedAt`. Never deletes branches; manual Delete and Clear older than pass `deleteBranch: false`, count with `planHistoryAgePurge` / `archivedUpdatedMs`. `deleteThreadRecord` drops `cursor-sdk-store/threads/<id>/`.
- Team nicknames: `collectTakenTeamSlugs` takes the bare token from ticket-prefixed dirs.

**Cost and usage**
- Before adding a USD field per turn, confirm it is turn-scoped: Claude `total_cost_usd` is session-cumulative after `--resume`, so prefer `modelUsage.*.costUSD` or the delta in `withTurnScopedCost`. The `≥` marker counts finished agent turns with tokens and no `costUsd` or no usage at all, not live, summary, injected-notice, or internal-status messages. Spend caps count in-flight and reserved cost.
- Tab and message meters show going-forward occupancy of the 1M window, not billed Σ; the hover card stays billed tokens.

**Phone, relay, and Slack**
- `phoneBoardKey` hashes every rendered field, tags included. The live reply sorts before queued prompts. Routine stop labels never replace the preview or show red (`isRoutineStopNote`). An empty `ask` refreshes questions only when the chat is not live; an empty live one settles the bubble without changing preview (`phoneAskIsLive`). An MCP App row with no text still carries `apps`; its input is the part with that `callId`; phone `reqId`s are unique per waiter, and the app fetch does not restart when `send` changes identity. A reply to several suffix-matching file tabs goes to the closest path. A URL `normalizeRelayUrl` rejects opens no socket.
- Pairing: switching Macs uses that Mac's seal material and drops the pairing pin; a stale `e2ee_ready` or `paired` never expires the current handshake; a duplicate `pair` does not restart it, a new code pairs on the same socket, and the code is consumed once joined.
- Slack Socket Mode runs when `SIDEBOARD_SLACK_APP_TOKEN` is `xapp-`; never hardcode `skipSocketMode: true`. Listen needs a user token or `listen_grant` (never a claimed id with the bot token), uses `slackRelayUrl()`, and counts workspaces through `resolveSlackListenMode`. Re-OAuth keeps the grant. `app_uninstalled` calls `clearInstall` and keeps app secrets. Add via browser omits `clientId`.
- AbleTime OAuth passes the Settings host (`resolveAbleTimeOAuthHost`); disconnect clears `abletimeHost`; REST create/update send `parentTaskId` / `projectId`; no AbleTime plugin MCP.

**Destructive commands and release**
- A command that deletes a folder the person names refuses one without the marker its own create step wrote, always refuses Sideboard's own store, and skips a folder whose writer is alive (`openReplayStore`, `replay-store.json`).
- Release `upload_missing` fails when `latest-mac.yml` is missing after a zip exists and requires it on the GitHub Release.

**Site and copy**
- A public category sentence matches `docs/brand/content-brand-guide.md` claim 10 (ADE, not "agent IDE") or moves the claim in the same change. A `site/docs/_src` edit hand-updates the matching `site/docs/**/index.html`; never run `scripts/render-site-docs.py`. The homepage hero never animates `aspect-ratio`, and its hidden caption uses `visibility: hidden`.
