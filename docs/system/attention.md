# Attention: what a chat needs from you

Decided 2026-12-16. Every surface that says "this chat needs you" reads one value per chat, `chatAttention()` in `packages/core/src/board/attention.ts`. No surface computes its own.

## States

First match wins.

| State | Word | When |
|---|---|---|
| `done` | Done | The chat is archived. |
| `needs_input` | Needs input | The person must answer: `ask_user`, a plan waiting for approval, a permission prompt, or an artifact/form decision (`agentBlock` via `personNeedsYouBlock`). A `reported` wake is for the orchestrator, not the person, and does not count. An ask stamped mid-turn counts only once it is on screen; a skipped question does not count. |
| `failed` | Failed | The agent stopped with an error (`status` `error` or `broken`; the reason is `lastError`). |
| `working` | Working | `running` or `queued`. |
| `failed` | Failed | The open pull request's CI is failing (`prChecksFailed`) and the agent is not working. A working agent is probably fixing it. |
| `done` | Done | The pull request merged or closed. |
| `ready_for_review` | Ready for review | Your review is requested on its open pull request (`review-requested:@me`), or the latest finished turn is unseen. |
| `idle` | Idle | Nothing new. |

**Unseen.** A turn is unseen when the chat's newest agent message is later than the chat's seen mark, and the chat is not running. Marks live in `chat-seen.json` in the app data directory (`store/chat-seen.ts`). They are kept in their own file, not on the thread record, so marking a chat never races a turn rewriting that record and never bumps `updatedAt`.
- Opening a chat on the desktop or the phone marks it seen. So does a turn finishing while that chat is open.
- A chat with no mark counts from its creation, so a new chat's first reply is unseen.
- On first run every existing chat is marked seen up to its newest reply, so history does not light up. The desktop's older per-chat `localStorage` marks are imported once; the older mark wins, so an unread chat stays unread.
- "Mark unread" on a sidebar row parks the mark just before the newest reply.

## Surfaces

- **Needs you** has a group for each urgent state, in order: **Needs input**, **Failed**, then **Ready for review** (pull requests where your review is requested).
  - Failed lists every chat that failed, workers included. A worker's error also wakes its orchestrator, but the person sees it too.
  - A row's label is the workspace name, or the orchestrator's name. It is never an internal id such as `__global__`.
- **Sidebar, Board cards, hover cards:** one glyph per state (below). A workspace row shows its most urgent chat; while one of its chats is open, it shows that chat. Needs-input and failed rows show the reason on a second line, with a stripe in the state's color.
- **Board header:** "2 need input · 1 failed · 3 working · 10 workspaces". The concurrency cap moves to the tooltip.
- **Dock badge:** the Needs you count, the same number as the sidebar's Needs you row.
- **Phone:** each chat summary carries `attention`. `needsYou` is set for needs input and failed, and the row's status line and workspace glyph use the same words and order.
- **Orchestrator roster:** "N agents · 2 working · 1 failed", with an "N needs input" chip.

## Glyphs and colors

Each glyph and color means exactly one state, everywhere. The glyph's accessible label and tooltip are the state word and the reason, so state is never color alone.

| State | Glyph | Color |
|---|---|---|
| Needs input | circle with a pause mark | `--blocked` (amber) |
| Failed | warning triangle | `--err` (red) |
| Ready for review | solid dot | `--accent` (blue) |
| Working | spinning arc (a clock while queued) | `--muted`; the motion says it |
| Idle | nothing (or the branch mark for uncommitted changes, a git state) | `--text` for the branch mark |
| Done | nothing (the PR chip says Merged or Closed; archived rows show the archive box) | — |

Amber is only Needs input. Working is no longer yellow.

## Notifications

`attentionNotes()` (`board/attention-notes.ts`) turns two snapshots of chat states, plus the orchestrator event that caused the change, into notes:
- `needs_input` and `failed` when a chat enters that state. A state already showing is not repeated.
- `finished` for a clean turn end, unless the chat now needs input or failed. A turn the person stopped (`routineStop`) is not news.

`startAttentionWatch()` runs that comparison on turn events and on thread file changes. Two consumers use it:
- **Phone pushes** (`startPhonePushWatch`): `needs_input` is sent as the push kind `needs_you`.
- **Desktop notifications** (`apps/desktop/src/main/attention-notify.ts`):
  - Needs input and failed notify unless you are looking at that chat. Finished notifies only while Sideboard is in the background.
  - The title is the workspace or orchestrator name. The body is the question, the error, or the reply, in one line.
  - Notes within 1.5 s are batched: one chat keeps its own title, and a burst becomes "3 agents need you" listing the names.
  - Clicking a notification focuses the window and opens that chat, or Needs you for a burst.
- **Settings → Notifications** has three switches (Needs input, Failed, Finished; all on by default) and the agent-done sound, which moved there from Advanced.
