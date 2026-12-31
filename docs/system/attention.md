# Attention: what a chat needs from you

Decided 2026-12-16. Every surface that says "this chat needs you" reads one value per chat, `chatAttention()` in `packages/core/src/board/attention.ts`. No surface computes its own.

## States

First match wins.

| State | Word | When |
|---|---|---|
| `done` | Done | The chat is archived. |
| `needs_input` | Needs input | The person must answer: `ask_user`, a plan waiting for approval, a permission prompt, or an artifact/form decision (`agentBlock` via `personNeedsYouBlock`). A `reported` mark is for the orchestrator, not the person, and does not count (what it means to an orchestrator: [agent-orchestration.md](agent-orchestration.md), Blocked). An ask stamped mid-turn counts only once it is on screen; a skipped question does not count. |
| `needs_input` | Needs input | The cloud copy doing this chat's work waits on the person (`thread.cloud.waits`): a question, plan or permission prompt there, a script its agent asks this Mac to run, work started there that keeps failing to come back, or a workspace that needs an upgrade. A script request stays after the work comes back, without the Cloud mark ([self-hosted-cloud.md](self-hosted-cloud.md) §25.10). |
| `working` | Working | The cloud is working on this chat (`thread.cloud.working`), even though nothing runs on this Mac. |
| `failed` | Failed | The agent stopped with an error (`status` `error` or `broken`), or its process died (`stopped` with a `crash` stop record, written by `writeCrashStop`). An intentional stop (`stop.kind: 'stop'`) is not a failure. The reason is `lastError`, or the crash note; when the orchestrator cleared `lastError` because the turn's stored message already explains the failure, the failure from that message (`failureReason`): the failure appended after a partial reply first, then a failed tool part that ends the turn, then the reply itself. The UI list copy carries it as `lastError`, since its preview drops the appended part. |
| `needs_input` | Needs input | The completion check left the pull request to the person: an unanswered `limit` verdict on this chat (**Unmet Done-when**, below). |
| `working` | Working | `running` or `queued`. |
| `failed` | Failed | The open pull request's CI is failing (`prChecksFailed`), the agent is not working, and this chat is the workspace's **PR owner** (below). A working agent is probably fixing it. |
| `done` | Done | The pull request merged or closed. |
| `ready_for_review` | Ready for review | Your review is requested on its pull request, or the latest finished turn is unseen. Review requests come from the one shared review snapshot (`review-requested:@me`, `phone-review-prs.ts`): the desktop maps it to chats with `reviewRequestedChatIds`, the phone with each PR's `chatId`. |
| `idle` | Idle | Nothing new. |

**One owner per pull request** (decided 2026-12-18). A pull request is one fact, not one per chat, so failing CI is one Needs you row, one red chat and one notification, however many chats carry it.
- The PR fields (`prUrl`, `prState`, `prChecksFailed`, `prHeadSha`, `prOwnerThreadId`, …) stay on every chat in the checkout: the PR syncs (`threadPrMetaPatch`, `threadPrChecksFailedPatch`) write all siblings, and every chat shows the quiet PR label.
- **Grouping.** Chats are grouped by PR identity (`prIdentity`: `owner/repo#number`), not by checkout, so a fork into another worktree that kept the URL is the same PR. A chat without a PR URL has no CI alert and is never in a group, so it is never the owner.
- **Owner** (`prOwnerOf`, `board/attention.ts`), among the live chats that carry the PR:
  1. The recorded owner, `prOwnerThreadId`. Land sets it to the chat that landed. The PR sync (`prOwnerForSync`, `git/pr-merge-archive.ts`) keeps the current owner when chats on the checkout already carry the PR; a transcript never moves it. Only for a URL new to the checkout does it infer one: the chat whose transcript most recently shows the URL (its turn ran `gh pr create`), never a review chat while a non-review chat is there; else the chat that triggered the sync, unless it is a review chat. New chat tabs copy it.
  2. Else the oldest live chat that is not a review chat (the Review tab, or one opened by `request_review`). Forks and tabs are younger, so the worker wins.
  3. Else the oldest live chat. An archived owner, or one that no longer carries the PR, is skipped.
- Every other chat passes `prOwner: false` to `chatAttention`, so its CI is the label, not a state. Its own error, crash or question still counts.
- Callers: `listNeedsYouChats` (Needs you and the dock badge), the attention watch (desktop notifications and phone pushes, below), the phone list (`phone-chats.ts`), the desktop's `chatAttentionView` and org chart via `isPrOwnerChat` (`renderer/lib/pr-owner-chats.ts`, set from the thread list before it renders), and the CI wake (`github-edge-watch.ts`), which wakes once per PR and names the owner's chat.
- **One alert per (PR, head SHA)** (`ciAlertKey`). `prHeadSha` is the head commit (`headRefOid`) the failing checks were read on, and `prChecksFailed` belongs to it: when the PR metadata reports a newer head, the PR is not failed until that commit's checks are read. Two reads write it, and only from check results: `gh pr checks` (`ciChecksFailed`), and the PR metadata sync's `statusCheckRollup` (`rollupChecksFailed`, the same gh buckets). A check that concluded failed, timed out, cancelled or failed to start (`STARTUP_FAILURE`, which gh buckets pending; both reads call it failed) is a failure, even while others run. The rollup has no triggering event, so when one job ran from two triggers (two Actions runs) and they disagree, the metadata read gives no verdict and leaves the flag to the `gh pr checks` read, which keys on the event; a re-run of the same run replaces its earlier attempt in both. Queued and running checks are not, and neither is a merge state: GitHub reports `UNSTABLE` (and `BLOCKED`) while checks are still running, so inferring failure from it labelled running builds CI failing. A pending read keeps the wake's latched failure and its SHA; only a green result or a failure on another commit changes them. The orchestrator wake latches each failing PR with its SHA (`ciFailedSha` in `github-edge-watch.json`). Notifications go through `ciAlertNotes`. In both, a new failing commit while CI is already red alerts once more. The owner going working → idle on the same failing commit does not, and neither does a change of owner. Green then red again on the same commit (a re-run) is a new failure.
- Why not store PR state once per workspace: a thread is the only record the store, the phone and the renderer share, and a workspace record would be a second source the syncs could drift from. Keeping the fields and choosing the owner in one pure function leaves one place to change.

**Unmet Done-when** (decided 2026-12-23; the row asks and answers, 2026-12-24). The completion check ([agent-orchestration.md](agent-orchestration.md)) sends misses back at most twice. A third miss is `limit`: nothing else will move the pull request, so the person is told (`unmetDoneWhen`, `board/attention.ts`).
- **The row asks the question and offers the answers.** A Needs you row that only says it needs you leaves the person nothing to do. Its line, on desktop and phone, is the decision in plain words ("Done-when: 2 things are still missing. Send back to fix, or accept as is?", `doneWhenAsk`, `board/completion-view.ts`), never a miss, which is a sentence written for the agent. The misses are listed on the row, and it has two actions (`answerDoneWhen`, `review/done-when-answer.ts`):
  - **Send back to fix** queues the misses on the worker (never a steer, never the composer's staged files) and checks the PR again when that turn ends. The automatic send-back count does not go up, and a still-unmet PR makes a new row.
  - **Accept as is** ends the row and starts no turn. The verdict stays on Proof ("You accepted it as is.").
  - Each answer names the verdict the person saw: a newer one is refused. A second tap does nothing. A send that fails puts the row back. An owning orchestrator hears which was pressed in its next digest. No agent can answer for the person. Either answer ends the row, besides the ways under **Clears**. Send back on the phone's Proof tab is a prompt like any other: it does not re-check.
- **Only what can be checked makes a row.** The check judges the Done-when items and nothing else. An item it cannot verify from the diff or captures (PR body text, CI, a run of the app) is reported as **not checked** on Proof: it is never a miss, so it makes no send-back and no row.
- **Who.** The verdict's worker chat (`workerThreadId`), only. Its sibling chats carry a copy of the record for their Proof tabs and are not listed. The pull request must be open and still the chat's. An archived worker ends the row.
- **What.** One **Needs input** row on desktop and phone (source `done_when`). The desktop row's card is the Proof tab's verdict card, with every miss, over the two buttons. The phone's Needs you row lists the misses over the same two buttons; opening the chat from that state lands on Proof.
- **Rank.** Below a question and a failure, above working: an agent's turn on that chat (a peer message, a wake) does not answer for the person.
- **Clears** when the person sends a turn on that chat, or the pull request merges or closes. The person's send paths record it (`answerCompletionLimit` sets `answeredAt`): the composer, a Needs you answer and a git button (`person-send.ts`), and the phone's prompt and Send back (when the Mac takes it, even if it waits in the queue; a retry of a prompt it already has answers nothing). `Orchestrator.send` does not, because agents call it too. A turn typed in the CLI does not clear it. The verdict stays on Proof ("You replied."). The phone offers Send back only while the row would show (`unmetDoneWhen`).
- **No row.** `checking`, `met`, `sent_back` and `error` never make a state.
- **The owning orchestrator hears every verdict too** ([agent-orchestration.md](agent-orchestration.md), decided 2026-12-24), including `limit`, once. That is news for the orchestrator, not an answer for the person: it changes no state here, and its `send_to_chat` to the worker leaves the row. A workspace with no orchestrator has only the row.
- **Phone Send back.** Proof carries the misses back with an optional note, with or without captures; Approve still needs a seen before/after pair. The wording of every verdict comes from the Mac (`board/completion-view.ts`), the same value the desktop card renders.
- **Notified once per verdict** (`doneWhenAlertNotes`, keyed by pull request and verdict time), like other needs-input rows. The watch reads chat states without the verdict (`doneWhen: false`), so a later question, failure or CI alert on that chat is still its own change. A CI alert in the same batch does not replace it: the phone gets both pushes, and the desktop's one notification says the needs-input line.

**Unseen.** A turn is unseen when the chat's newest agent message is later than the chat's seen mark, and the chat is not running. Marks live in `chat-seen.json` in the app data directory (`store/chat-seen.ts`). They are kept in their own file, not on the thread record, so marking a chat never races a turn rewriting that record and never bumps `updatedAt`.
- Opening a chat on the desktop or the phone marks it seen. So does a turn the phone is sent (`emitChatTurn`: a watched turn, or the reply to a prompt sent from the phone) while that chat is still open on a connected phone; a disconnect or a step back to the chat list clears the open chat, and the reply then waits as ready for review. On the desktop, a turn that finishes while its chat is open is marked seen.
- The phone list refreshes when only a chat's state changes: `phoneBoardKey` includes `attention`, and the board watcher includes `chat-seen.json`.
- A chat with no mark counts from its creation, so a new chat's first reply is unseen.
- On first run every existing chat is marked seen up to its newest reply, so history does not light up. The desktop's older per-chat `localStorage` marks are imported once; the older mark wins, so an unread chat stays unread.
- "Mark unread" on a sidebar row parks the mark just before the newest reply.

## Surfaces

- **Needs you** has a group for each urgent state, in order: **Needs input**, **Failed**, then **Ready for review** (pull requests where your review is requested).
  - An unmet Done-when is a Needs input row (above).
  - Failed lists every chat that failed, workers included. A worker's error also wakes its orchestrator, but the person sees it too.
  - Failing CI is one row per pull request, on its owner chat; clicking it opens that chat. Review chats and forks on the same checkout are not listed for it.
  - A row's label is the workspace name, or the orchestrator's name. It is never an internal id such as `__global__`.
- **Sidebar, Board cards, hover cards:** one glyph per state (below). A workspace row shows its most urgent chat; while one of its chats is open, it shows that chat. Needs-input and failed rows show the reason on a second line, with a stripe in the state's color. The row's state carries the chat it came from (`groupAttentionView().chatId`); clicking a closed row or a Board card opens that chat, not a healthy sibling.
- **Lead nav item** (desktop, `components/LeadNavButton.tsx`, decided 2026-12-30): the Lead has no chat row, so its item shows that chat's state with the same glyphs. Working (or queued) takes the icon's place. The unread dot, Needs input and Failed sit where Needs you has its count; opening the Lead clears the dot. Never any reply text in the sidebar. The phone needs nothing extra: its Lead is an ordinary chat row.
- **Orchestrator roster, "Back to…" chip, org charts:** the same glyphs, stripes and words. The in-panel org chart and the full-page chart read each chat's state; core's fleet urgency (`list_org`) keeps its own meaning for orchestrator agents, and where only it is at hand the chart shows a failed entry as failed and nothing as needs input. A count that mixes states ("2 need you", the Needs you badge) is neutral.
- **Board header:** "2 need input · 1 failed · 3 working · 10 workspaces". The concurrency cap moves to the tooltip.
- **Automations that keep failing** (decided 2026-12-17): an enabled automation whose last 3 runs failed or were interrupted (`scheduleNeedsAttention`, `store/schedule-health.ts`) is a row above the inbox, like an MCP Reconnect, with Run now and Turn off. It is not a chat, so it has no attention state; it counts in the badge and keeps Needs you from reading "Nothing needs you". A successful run clears it. Desktop only for now; the phone does not list it.
- **Cloud asks** (F2; one row per chat, 2026-12-28): a cloud question, permission prompt or plan approval is the chat's own Needs input row, marked **Cloud**, with the answer under it. Work only in the cloud, which no chat here stands for, is listed in the sidebar under **Only in your cloud**, and also above the inbox while it waits. A copy that stopped or was handed back asks nothing; a script its agent asked this Mac to run stays on the chat. The answer clears it when a device's signed answer is taken, or the workspace takes the ask back ([self-hosted-cloud.md](self-hosted-cloud.md) §25.10, §26.1). The phone lists the same asks from the cloud host with the Mac off; with the Mac on, a chat here pushes like any other row that needs input.
- **Undelivered first messages** (C11): a new cloud chat's first message the host gave up on after 7 days is a Needs you card on the phone, counted, until it is sent again or dismissed on any device. On the Mac its chat reads as **Failed** ([self-hosted-cloud.md](self-hosted-cloud.md) §25.7).
- **Cloud sign-ins** (SL2, SL3): the cloud host's request for a Claude or ChatGPT sign-in (none yet, or the vendor rejected it) is a row above the inbox and counts in the badge. It clears when a sign-in is added or revoked. The phone shows it with no button; signing in is in Settings → Cloud on the Mac. The one exception is a ChatGPT device code the person asked for: its row shows the code and **Open the page**, on the Mac and the phone ([self-hosted-cloud.md](self-hosted-cloud.md) §22.10, §22.11). No push yet.
- **Dock badge:** the Needs you count, the same number as the sidebar's Needs you row.
- **Phone:** each chat summary carries `attention`. `needsYou` is set for needs input and failed, and the row's status line and workspace glyph use the same words and order.
- **Orchestrator roster:** "N agents · 2 working · 1 failed", with an "N needs input" chip.

## Pull request label

Decided 2026-12-16. A workspace's pull request has one label, `prLabel()` in `packages/core/src/board/pr-label.ts`. The sidebar row, the Board card, the hover cards, the chat header pill and git button, Needs you and the phone all show it, with the same words. It replaced the yellow "pending" chip with a red dot, which meant both "waiting for review" and "CI failing".

| Label | Meaning |
|---|---|
| New | No pull request yet. |
| Draft | A draft, yours or someone else's: not asking for review yet. |
| Pending | You are the author, and it waits for someone else's review. |
| Review | Your review is requested on it, by name or through a team. |
| Open | An open pull request when neither is known: the author or the review requests are missing, the login has not loaded, or you are neither. |
| Changes requested | A reviewer sent it back. |
| CI failing | A check failed: the synced check result (`prChecksFailed`), the signal the state table reads. A merge state (`BLOCKED`, `UNSTABLE`) is not CI evidence: branch rules and pending checks cause those too. |
| Conflicts | It cannot merge until the branch is updated. |
| Approved | Approved, not merged. |
| Merged | Merged. |
| Closed | Closed without merging. The sidebar only; the Board has no card for it. |

**Precedence.** First match: New, Merged, Closed, **CI failing**, Conflicts, Draft, Changes requested, Approved, then Review, Pending, or Open.
- CI failing outranks Pending and Review, and every other open state. The glyph already calls that chat failed (the state table above), so a label saying Pending beside a red triangle would disagree with it, and a review of a red build is wasted: the next move is a fix, whoever's pull request it is.
- Conflicts come next: they block the merge too.
- A pull request in the merge queue skips CI failing, Conflicts and Changes requested. The queue reports them.
- The other open problems go in the label's tooltip ("CI is failing · also merge conflicts"), never in a second element.

**Pending and Review are never guessed** (`PrViewerRole`, `worktreePrLabelFacts`).
- **Pending**: the PR's author is the viewer's GitHub login (`gh`, `getGitHubStatus().login`). An unknown author is not the viewer.
- **Review**: the viewer's login is among the requested reviewers (`prReviewerLogins`, GitHub's review requests), or the shared review-requested:@me snapshot lists the PR, which covers team requests (`reviewRequestedChatIds` on the desktop, `phoneReviewChatIds` on the phone). Someone else's pull request that asked someone else is Open, and so is a checkout made from a PR with no request for you.
- Otherwise **Open**, including before the login loads. The other labels do not depend on who you are.
- When the project's ready-for-review GitHub label is set (Settings → Projects), your published pull request is Pending only once it carries that label; before that it is Open.
- The Mine / Reviewing sidebar filter (`classifyWorktreeOwnership`) is a looser sort and is not the label.

**Colors.** Blue is your move to review (Review, as Ready for review). Neutral is waiting on someone else or not known (Pending, Open, New). Red is something to change before merge (CI failing, Conflicts, Changes requested). Green is Approved, purple Merged; Draft is dashed. No label is yellow: amber is only Needs input.

**No repeats.** The label is the only place a surface says it:
- The reason line under a sidebar row or a Board chat row drops "CI failing" when the label says it (`attentionReasonLine`).
- The chat header's git button says the label's word when it only opens the checks or the PR (CI failing, Pending, Review, Open, Changes requested), and the pill beside it then shows just the number. One CI state drives both (`chatHeaderCi`): the live checks once loaded, else the synced failure, so a CI failing button opens Checks. Behind base, pending checks and the merge queue are not labels; the git button says Update, Checks pending or Queued.
- The phone's header reads the evidence once (`prSnapshot`): its label and its action never disagree (no CI failing beside Merge).
- With the right column closed, the header shows the label as the PR chip. A CI failing chip opens Checks; there is no separate Checks chip.
- Needs you names a CI row "CI failing" and does not repeat it underneath. Its Ready for review rows follow the same precedence (`needsYouReviewRows`): a PR whose chat is already a Needs you row, or whose label is CI failing, is not listed again, so the counts match; each row is named by its label (Review, or Conflicts, Changes requested, … when those win). The phone's review list is filtered the same way.
- The phone's pill hides its word when the action button already says it, and a chat row under a workspace drops a reason that is the workspace's label word (`chatUnderWorktreeLabel`); Needs you rows keep it.

**Board card.** The first line is the workspace's state word and, at its right, the pull request label; in a column too narrow for both, the label wraps under the word, and neither truncates. The title follows and wraps to two lines. Then chats · project · age. The chat rows carry the reason (the error or the question), unless the row's preview already says it. A workspace's only chat does not repeat the state word in its meta (`chatMetaStateWord`). The branch is in each chat's hover card, not on the card. The open, published column is **Open**, not Review: it holds your Pending pull requests and the ones you Review.

## Glyphs and colors

Each glyph and color means exactly one state, everywhere. The glyph's accessible label and tooltip are the state word and the reason, so state is never color alone.

| State | Glyph | Color |
|---|---|---|
| Needs input | circle with a pause mark | `--blocked` (amber) |
| Failed | warning triangle | `--err` (red) |
| Ready for review | solid dot; the review card's stripe | `--accent` (blue) |
| Working | spinning arc (a clock while queued) | `--muted`; the motion says it |
| Idle | nothing (or the branch mark for uncommitted changes, a git state) | `--text` for the branch mark |
| Done | nothing (the PR chip says Merged or Closed; archived rows show the archive box) | — |

Stripes use the same colors: amber for needs input and red for failed, on sidebar rows, Board cards, roster chips, org chart rows, Needs you cards, and the phone's Needs you rows (`rowStripe`). The review card's stripe is blue. Amber is only Needs input. Working is never yellow. `attention-view.test.ts` checks the stripe rules against this table.

## Notifications

`attentionNotes()` (`board/attention-notes.ts`) turns two snapshots of chat states, plus the orchestrator event that caused the change, into notes:
- `needs_input` and `failed` when a chat enters that state. A state already showing is not repeated.
- `finished` for a clean turn end, unless the chat now needs input or failed. A turn the person stopped (`routineStop`) is not news.

Failing CI is not a chat-state change: `ciAlertNotes()` drops a CI-caused `failed` note and notes the owner once per (PR, head SHA) instead (see One owner per pull request). An unmet Done-when is not one either: `doneWhenAlertNotes()` notes `needs_input` once per verdict (see Unmet Done-when).

`startAttentionWatch()` runs all three (`createAttentionTracker`) on turn events and on thread file changes. Two consumers use it:
- **Phone pushes** (`startPhonePushWatch`): `needs_input` is sent as the push kind `needs_you`.
- **Desktop notifications** (`apps/desktop/src/main/attention-notify.ts`):
  - Needs input and failed notify unless you are looking at that chat. Finished notifies only while Sideboard is in the background.
  - The title is the workspace or orchestrator name. The body is the question, the error, or the reply, in one line.
  - Notes within 1.5 s are batched: one chat keeps its own title (needs input before failed before finished), and a burst becomes "3 agents need you" listing the names.
  - Clicking a notification focuses the window and opens that chat, or Needs you for a burst. The destination waits in main (`AttentionOpenQueue`) until the renderer takes it (`attention:take-open`), so a click that recreates a closed window still lands, as deep links do.
- **Settings → Notifications** has three switches (Needs input, Failed, Finished; all on by default) and the agent-done sound, which moved there from Advanced.
