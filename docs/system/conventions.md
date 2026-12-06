# Conventions

## Commands

```bash
pnpm install
pnpm --filter @sideboard-ai/core build
pnpm --filter @sideboard-ai/cli build
pnpm --filter @sideboard-ai/core test
pnpm --filter @sideboard-ai/desktop dev
```

In a Sideboard worktree, setup and agent env already point `pnpm install` at `.context/.sideboard/pkg-cache` so sibling worktrees and sandboxed native builds do not share `~/.pnpm-store`. After merge-from-main or a hung install, follow [`.claude/skills/worktree-install/SKILL.md`](../../.claude/skills/worktree-install/SKILL.md). Do not `pnpm install` in the main checkout.

`pnpm typecheck` has known debt (Thread test fixtures, electron-vite typings). CI treats typecheck as soft. Prefer green **build + test**.

## Desktop pack in a Sideboard worktree

`apps/desktop/scripts/stage-cursor-runtime.js` copies the Cursor runner plus `execa` / `smol-toml` from `packages/core/package.json`. `@cursor/sdk` is **not** packed — users install it with `npm i -g @cursor/sdk` (Settings → Agents → Cursor → Install). Resolving deps from the repo-root `package.json` still fails in a Sideboard worktree; keep `fromFile` on core's `package.json` (same as `stage-sideboard-mcp.js`). Do not add `@cursor/sdk` to the root package or to core production dependencies.

## Code

- **Render blocking is a product constraint**, not a later optimization. List/refresh IPC must not ship full transcripts; archive and stream updates must not rebuild the composer/chat tree at input priority (`startTransition`, memoized transcript, `useDeferredValue` on filters). See [architecture.md](architecture.md) (Render blocking).
- TypeScript, ESM in core/cli (`"type": "module"`). Desktop main is CJS (electron-vite).
- Colocate tests as `*.test.ts` next to the source.
- Do not put Slack client secrets or `xapp-` tokens in git or the DMG. Relay secrets live on Fly (`SIDEBOARD_SLACK_CLIENT_SECRET`, `SIDEBOARD_SLACK_APP_TOKEN`).
- Do not commit `Untitled/`, `.env`, vault files, or `apps/desktop/release/`.
- Images on pull requests follow [`.claude/skills/pr-images/SKILL.md`](../../.claude/skills/pr-images/SKILL.md): crop to the app window (never the full display) and ask with the exact image first, once per image. Another repo opts in by copying that skill. Git ignores all of `.context/` (CLI dumps, screenshots, attachments), so nothing there is committed.

## UI

A change to a screen a person sees is judged for visual design as well as behavior: hierarchy, alignment, spacing, type, contrast, and fit with the surrounding surface. Computer use (Settings → Advanced, off by default) is how an agent looks at and drives the running app. Clicks and scrolls use screen points. The screenshot result includes scale, and scroll is a wheel event at that point. A browser tab is not the Electron window.

Desktop chrome rules (`apps/desktop/src/renderer/src/styles/global.css`):

- Type, corner radius, and weight come from the `:root` tokens: `--text-2xs`…`--text-xl` (10 / 11 / 12 / 13 / 15 / 18px), `--radius-xs`…`--radius-pill`, and weights 400 / 500 / 600. Do not add a new px size or radius. Chat text keeps `--font-size-chat`.
- Colors come from the `:root` tokens too. `scripts/check-css-tokens.mjs` (CI, next to the line ratchet) freezes the raw hex / `rgba()` / `font-size: Npx` literals left in the renderer CSS: a file may lose them, never gain them. After removing some, refresh with `--write`.
- Idle is the default, so it draws nothing: no ring in the sidebar status slot, no dot or "idle" word on a Board chat row. Marks are for running, blocked, error, uncommitted changes, and unread (a solid accent dot).
- The selected sidebar row is a neutral fill (`--text` at 8%), the same as a selected nested chat and the active nav item (Board, Needs you). Accent blue is for the one primary action and unread, not for "you are here".
- The left sidebar has two fills only: hover (`--bg-hover`) and "you are here" (`--text` at 8%). Structure is never a fill: an open workspace (or Orchestration) is not a card; its chats hang off a 1px `--border-subtle` guide under the parent's status mark (`.worktree-chats`). Blocked is the yellow stripe and pause mark once; the reason line is `--text-secondary`, not yellow.
- Section tools are hover-only: the Projects filter / view / add icons and a project's `+` appear when the pointer is on that header or project. An active filter or open view menu stays visible, and so does everything while there are no projects. No "No … yet" notes under an empty section.
- Workspace tags on rows and Board cards are muted `#tag` text, still clickable filters. Pills are for the tag picker and for PR state.
- The right sidebar's show and hide toggle sit at the same screen spot: closed, it is the last control in the chat header; open, it is the last control in the sidebar's header (`RightSidebar` `sidebarToggle`), with Archive to its left. A second click on that spot always closes the sidebar and never lands on Archive.
- The workspace sidebar starts open; closing it is remembered for that workspace. While it is closed, the chat header shows its state as quiet chips (`components/RightSidebarSummary.tsx`): Setup running or failed, a running script's port, `+N −M` uncommitted lines, failing Checks, and the pull request pill (or Create PR when there are changes). A chip opens the sidebar on its tab; nothing to report draws nothing. It opens by itself, for that view only and not saved, when setup fails or checks turn red, and never closes by itself (`lib/use-right-sidebar-rail.ts`). Opening it shows Setup / Run / Terminal expanded on Terminal (Run while a script runs, Setup while setup runs, or the tab a chip asked for); the chevron folds that half to its tab strip for that opening.
- At most three columns: while a chat has its artifact / schema / files column open, the workspace sidebar steps aside. The right toggle (or a header chip) brings it back for that artifact only; the saved per-worktree open state is untouched (`App.tsx`, `onRightColumnChange` from `ThreadPanel`). While it is back, chat and artifact share the middle 50/50 with no drag handle (`RightColumnPane` `split`); closing it keeps 50/50 in the wider middle (the artifact takes half, not its saved width; drag to resize).
- Board columns are a header on the canvas, not a box. A chat inside a workspace card is a row (hover fill, two lines of the latest reply), not a third nested card. The Merged column header has Archive all (one confirm, workspaces archived one at a time); the per-card button just says Archive.
- One Display menu (`components/SidebarViewMenu.tsx`) for Show and Sort on the sidebar and the Board. The sidebar adds Group: Project or Tag (a workspace sits under its first tag, Untagged last; saved in `localStorage` `sideboard.sidebar.groupBy`). The Board has columns, so it has no Group.
- Clicking the workspace row you are already on jumps to its oldest unread chat (`WorktreeSidebarRow.tsx`), and otherwise reopens the collapsed list.
- Awake (caffeinate) is a cup icon in the sidebar footer, not a pill beside the brand. The chat header crumb drops the project name when it has a workspace or branch to show; the glyph's tooltip still names the project.
- A finished log artifact is a status dot in its header (running pulses, ok, failed), not LOG / DONE pills.
- One filled blue `button.primary` per view, for the main action. Routine edits ("Change", "Refresh") are plain buttons; toolbar extras use `.toolbar-ghost-btn`. The composer's Send, Create, and Approve stay the white composer style.
- Chrome icons are the stroke SVGs in `components/Icons.tsx`, not CSS-drawn glyphs.
- A label says a thing once. Do not repeat a count, title, or status that the tab, column, or card header already shows. The sidebar's pull request badges are a state ladder (new, draft, waiting for review, someone else's pull request, approved, merged), not repeats of the Board columns: they say whose move it is, so every step keeps its badge on desktop and phone.
- The sidebar's git hover card opens at once on hover. People hover workspace rows to recall git state, so a delay there is a cost, not polish.
- Every other chat reference (a `sideboard://chat/…` link, a nested sidebar chat row, a chat row inside a Board card, an orchestration row, a Needs you row, an orchestrator roster chip) shows the one shared chat preview after 300ms: `const preview = useChatPreview()` once per list, then `{...preview.trigger(chat.id)}` on each row (`lib/chat-preview-context.tsx`, `components/ChatPreview.tsx`). Timing is `lib/hover-intent.ts`: one card per family, instant switch between siblings, a 200ms grace to reach the card; no click-to-pin. The card shows the chat's status, title and agent / branch / PR, then the chat itself — the same `ChatTranscript` as the chat view, read-only, no composer — scrolled to the bottom, following new output while it stays there. It reads the transcript when the card opens (`getThread`, only after the hover delay) and again only when the chat's status changes (a turn started or ended) — output inside a turn comes from the live-paint stream, never a re-read per save — and shows the latest reply from `getChatPreview` (cached 5s) until that lands. Clicking the hovered element, or anywhere in the card that is not a link or control (and not a text selection), opens the chat and closes the card at once (the trigger's `onClickCapture`, so a row's own `onClick` still runs; the workspace card closes without its 120ms grace), so the new chat is not covered. The card has no buttons. The workspace hover card (`WorktreeEditCard`) shows the same chat view (`ChatHoverTranscript`) for the first agent chat in the nested list's order (`orderWorktreeChatsForKey`, the person's drag order), under its git and PR rows; that card opens at once, so it waits the same 300ms before reading the transcript (`loadDelayMs`) and passing over rows reads nothing; each nested chat row gets the chat hover card for its own chat, with the workspace card's git line (slug, +/− or clean; no status mark, since the card's header has the chat's status) on top and its PR button, spend and that chat's age below (`trigger(id, { worktree: true })`; `components/WorktreeCardParts.tsx` holds those parts for both cards, so they read the same). Branch and PR leave that card's meta line. The git line paints the sidebar row's last count at once (`useWorktreeDirtyStat` keeps the last stat per worktree path), and the workspace parts are keyed by worktree path so a switch to another workspace's row never shows the previous one's count or PR. An orchestration chat has no workspace, so its card has neither. Drop a `title` tooltip on an element that gets the preview.
- Leaving a chat and coming back keeps your place: the transcript's exact scroll position (`lib/chat-scroll-memory.ts`, saved in `useChatStickToBottom`), the composer draft (`composer-draft.ts`), and expanded tool groups (`turn-phase-memory.ts`) live outside React for the session, because `ThreadPanel` remounts per chat. Back / Forward between chats is ⌘[ / ⌘] (left to Monaco and xterm when they have focus), with arrows beside the sidebar toggle (`lib/chat-history.ts`). From Board or Needs you, Back returns to the chat you just left.
- A tool row or tool chip in a transcript shows its details (`ToolDiffPopover` in `FloatingMenu`) on hover or keyboard focus, with the same timing as the chat preview. A click does not pin it (hover only, like the chat preview); it stays open while the pointer is on it, for selecting and copying. One shared controller (`lib/tool-inspector-hover.ts`) serves every transcript, so moving down a list of tool rows switches the popover at once. Tool rows inside a chat or workspace hover card open their details above that card (a hover-opened `FloatingMenu` sits at z-index 10070, over the hover cards at 10050–10060). Moving the pointer onto the details does not count as leaving the outer card: `useNestedHoverLeave` (logic in `lib/nested-hover-leave.ts`) waits until the pointer is over no hover card, and a press inside the details is not an outside press. A message subscribes to its own slice of that controller (`useHoverIntentSlice`), and releases its card when it unmounts (`useReleaseHoverOnUnmount`); a card whose anchor left the DOM counts as closed, so it never outlives its row.
- Needs you is a sidebar nav item under Board with a count, so what waits on you shows from every view. It opens its own view (`AppView` `needs-you`). The Board header has no view tabs, and the Needs you view keeps only Refresh. The view is an inbox: an index on the left (Needs you now: questions, plans, permissions, decisions; Can wait: pull requests waiting on your review) and the selected item's card on the right. j / k or the arrows move, Enter opens, double-click opens; under 640px the panes stack (`components/NeedsYouList.tsx`). The review count comes from one shared poll (`lib/needs-you-reviews.ts`).
- Settings descriptions are one plain line about what the person gets. Implementation detail (config keys, MCP, Conductor names) goes in the docs.

Phone rules (`apps/mobile`):

- The phone has no side column. A document the desktop opens there — `present_artifact`, the presented plan, each `show_plan` document — is an `sb-artifact` chip in the transcript (`packages/core/src/remote/phone-artifact.ts`). A new desktop pane that holds content needs a chip here too.
- Anything a person can approve on the phone, they can read on the phone first: a plan card has Read plan beside Approve, and the open chat pins Approve under the plan.
- A failed chat shows why (`lastError`) in the open chat and on its row.
- A Needs you item is answered in one place: the Needs you section. Its row under Projects is a plain row.
- List rows carry no per-row buttons. Archive is a long press (and a VoiceOver action) on the row, or ⋯ in the open chat. Repeating add buttons are a compact +.
- A status line shows only when it says something: Running or Error. Idle is the default; Needs you is the section and the yellow edge.
- Previews are prose (`phonePreviewText`), not markdown source. Composer placeholders fit one line. The composer model chip shows the agent icon and the model only, so Plan stays in view.
- Pure display rules live in `apps/mobile/phone-display.ts` or `labels.ts` so core tests can import them without react-native.

To review a busy screen with real-looking content, seed the per-worktree dev store (`.sideboard/dev-app-data/threads/*.json`, `order.json`) with idle or failed chats only. A `running` or `queued` chat makes the dev app start an agent.

## Docs

- User-facing behavior (CLI, MCP, Slack URLs, install, process skills): update `README.md`, the matching file under `docs/`, and `site/` (marketing + `/docs/`) when the public story changes.
- Agent-facing repo instructions: update `docs/system/` and the body in root `AGENTS.md`. `CLAUDE.md` stays `@AGENTS.md` so Cursor does not load the same text twice. Recurring method lives in `.claude/skills/<name>/SKILL.md`.
- Architecture decisions belong in `docs/system/` in the same change (layout, host split, deploy, safety rails) — not only in chat or a code comment.

## Git / PRs

- Focused PRs. Include tests when changing adapters, MCP, or git land paths.
- Do not commit or push unless the user asked.
- Release: follow [`.claude/skills/release/SKILL.md`](../../.claude/skills/release/SKILL.md). “Create a new release” = Electron GitHub Release + build CLI/core (human publishes npm) + README/`site/` + commit/push + Fly deploy if `site/` or the relay changed. After the Mac pack, retarget `vX.Y.Z` onto the Release commit — electron-builder tags `origin/main`, not the worktree. Any long worktree command: `/long-running` (Sideboard product skill; this repo also has [`.claude/skills/long-running/SKILL.md`](../../.claude/skills/long-running/SKILL.md)) — `node scripts/detached-job.cjs start <id> -- …` then loop `wait` (45s slices). The desktop opens a `type=log` pane from wait/stop JSON. `stop_job` if it hangs. Connector CLIs: `.context/cli/` + slice, never raw `--json` / `--expand` in the tool result. npm publish uses `--no-git-checks`; desktop GitHub Releases are signed/notarized from `apps/desktop` (**Apple Silicon / arm64 only**). The Release Action retries the Mac zip / `latest-mac.yml` with `gh release upload` when GitHub 500s `Error saving asset` after the dmg uploaded. Marketing site + Slack relay: [deploy.md](deploy.md).
