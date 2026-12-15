import type { Thread } from '../types/thread.js';
import type { BoardColumnId } from './home-board.js';
import {
  isApprovedOpenPr,
  isClosedPrState,
  isClosedUnmergedGroup,
  isMergedPrState,
  isOpenPrState,
} from './pr-state.js';

/**
 * Derived Home column. Path is PR state — not archive or live agent activity.
 * Archived chats leave the board (Settings → History). Queued/running stay on
 * the card (status icon) and the fleet bar.
 * Priority: merged → approved (open, not a draft) → open PR → draft PR → no PR.
 * A PR closed without merging is in no column (null): it is not new or open
 * work. A reopened PR (`OPEN` again) takes its normal column.
 */
export function classifyThreadColumn(
  thread: Pick<Thread, 'prUrl' | 'prState' | 'prIsDraft' | 'prReviewDecision'>,
): BoardColumnId | null {
  if (isMergedPrState(thread.prUrl, thread.prState)) return 'done';
  if (isClosedPrState(thread.prUrl, thread.prState)) return null;
  if (isApprovedOpenPr(thread)) return 'approved';
  if (isOpenPrState(thread.prUrl, thread.prState)) {
    return thread.prIsDraft ? 'draft' : 'review';
  }
  return 'new';
}

/**
 * Column for a worktree: merged → Merged, approved open PR → Approved, other
 * open PR → Review, draft → Draft, no PR → New. A PR closed without merging
 * (and no open or merged PR on another chat) is in no column: null.
 */
export function classifyWorktreeColumn(
  group: Array<Pick<Thread, 'prUrl' | 'prState' | 'prIsDraft' | 'prReviewDecision'>>,
): BoardColumnId | null {
  if (group.some((t) => isMergedPrState(t.prUrl, t.prState))) return 'done';
  if (isClosedUnmergedGroup(group)) return null;
  if (group.some((t) => isApprovedOpenPr(t))) return 'approved';
  if (group.some((t) => isOpenPrState(t.prUrl, t.prState) && !t.prIsDraft)) {
    return 'review';
  }
  if (group.some((t) => isOpenPrState(t.prUrl, t.prState) && t.prIsDraft)) {
    return 'draft';
  }
  return 'new';
}
