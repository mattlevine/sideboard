/**
 * One pull request label per workspace, the same words on every surface:
 * sidebar, Board cards, hover cards, the chat header, Needs you and the phone.
 * See docs/system/attention.md, "Pull request label".
 *
 * The two waiting words name whose move it is:
 * - **Pending**: your pull request, waiting for someone else to review it.
 * - **Review**: someone else's pull request, waiting for your review.
 */
export type PrLabelId =
  | 'new'
  | 'draft'
  | 'pending'
  | 'review'
  | 'changes_requested'
  | 'ci_failing'
  | 'conflicts'
  | 'approved'
  | 'merged'
  | 'closed';

export const PR_LABEL_WORD: Record<PrLabelId, string> = {
  new: 'New',
  draft: 'Draft',
  pending: 'Pending',
  review: 'Review',
  changes_requested: 'Changes requested',
  ci_failing: 'CI failing',
  conflicts: 'Conflicts',
  approved: 'Approved',
  merged: 'Merged',
  closed: 'Closed',
};

const PR_LABEL_TITLE: Record<PrLabelId, string> = {
  new: 'No pull request yet',
  draft: 'Draft pull request',
  pending: 'Your pull request, waiting for review',
  review: "Someone else's pull request, waiting for your review",
  changes_requested: 'A reviewer requested changes',
  ci_failing: 'CI is failing',
  conflicts: 'Merge conflicts with the base branch',
  approved: 'Approved, not merged',
  merged: 'Merged',
  closed: 'Closed without merging',
};

/** Whose pull request it is. `null` while the viewer's GitHub login is unknown. */
export type PrOwner = 'mine' | 'theirs';

export type PrLabelFacts = {
  hasPr: boolean;
  merged: boolean;
  /** Closed without merging. */
  closed: boolean;
  draft: boolean;
  /** In a GitHub merge queue: CI, conflicts and requested changes are the queue's to report. */
  inMergeQueue?: boolean;
  ciFailing?: boolean;
  conflicts?: boolean;
  /** GitHub `reviewDecision`: `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED`, or empty. */
  reviewDecision?: string | null;
  owner: PrOwner | null;
  /**
   * Your published pull request is in review. False only when the project's
   * ready-for-review GitHub label (Settings → Projects) is set and not on it.
   */
  inReview?: boolean;
};

export type PrLabel = {
  id: PrLabelId;
  /** The visible word. */
  word: string;
  /** Tooltip and accessible label: what the word means, then any other open problem. */
  title: string;
};

function make(id: PrLabelId, also: string[] = []): PrLabel {
  const rest = also.filter(Boolean);
  return {
    id,
    word: PR_LABEL_WORD[id],
    title: rest.length > 0 ? `${PR_LABEL_TITLE[id]} · also ${rest.join(', ')}` : PR_LABEL_TITLE[id],
  };
}

/**
 * The one label for a pull request. First match wins:
 *
 * 1. **New**: no pull request.
 * 2. **Merged**, then **Closed**.
 * 3. **CI failing**. It outranks every other open state, Pending included: the
 *    Board and sidebar glyph already call the chat failed for it
 *    (docs/system/attention.md), and a review of a red build is wasted.
 * 4. **Conflicts**: the branch cannot merge until it is updated.
 * 5. **Draft**: not asking for review yet (yours or theirs).
 * 6. **Changes requested**: a reviewer sent it back.
 * 7. **Approved**.
 * 8. **Review** when it is someone else's, **Pending** when it is yours.
 *    Without the viewer's login there is no waiting label, so someone else's
 *    pull request is never called yours.
 *
 * A pull request in the merge queue skips 3, 4 and 6.
 */
export function prLabel(facts: PrLabelFacts): PrLabel | null {
  if (!facts.hasPr) return make('new');
  if (facts.merged) return make('merged');
  if (facts.closed) return make('closed');

  const queued = Boolean(facts.inMergeQueue);
  const ci = !queued && Boolean(facts.ciFailing);
  const conflicts = !queued && Boolean(facts.conflicts);
  const decision = (facts.reviewDecision ?? '').trim().toUpperCase();
  const changes = !queued && !facts.draft && decision === 'CHANGES_REQUESTED';

  if (ci) return make('ci_failing', [conflicts ? 'merge conflicts' : '', changes ? 'changes requested' : '']);
  if (conflicts) return make('conflicts', [changes ? 'changes requested' : '']);
  if (facts.draft) return make('draft');
  if (changes) return make('changes_requested');
  if (decision === 'APPROVED') return make('approved', [queued ? 'in the merge queue' : '']);
  if (facts.owner === 'theirs') return make('review', [queued ? 'in the merge queue' : '']);
  if (facts.owner === 'mine' && facts.inReview !== false) {
    return make('pending', [queued ? 'in the merge queue' : '']);
  }
  return null;
}
