/**
 * One pull request label per workspace, the same words on every surface:
 * sidebar, Board cards, hover cards, the chat header, Needs you and the phone.
 * See docs/system/attention.md, "Pull request label".
 *
 * The two waiting words name whose move it is, and are never guessed:
 * - **Pending**: you are the author, and it waits for someone else's review.
 * - **Review**: your review is requested on it.
 * When neither is known, an open pull request is just **Open**.
 */
export type PrLabelId =
  | 'new'
  | 'draft'
  | 'pending'
  | 'review'
  | 'open'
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
  open: 'Open',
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
  review: 'Your review is requested',
  open: 'Open pull request',
  changes_requested: 'A reviewer requested changes',
  ci_failing: 'CI is failing',
  conflicts: 'Merge conflicts with the base branch',
  approved: 'Approved, not merged',
  merged: 'Merged',
  closed: 'Closed without merging',
};

/**
 * The viewer's part in the pull request, from evidence only: `author` when the
 * PR's author is the viewer's GitHub login, `reviewer` when the viewer's review
 * is requested (by name, or through a team in the review-requested snapshot).
 * `null` when neither is known: the author or the requests are missing, the
 * viewer's login has not loaded, or the viewer is neither.
 */
export type PrViewerRole = 'author' | 'reviewer';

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
  viewerRole: PrViewerRole | null;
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
 * 8. **Review** when your review is requested, **Pending** when you are the
 *    author (and it is in review), otherwise **Open**. Nothing is guessed: an
 *    unknown author is not you, and someone else's pull request is not yours
 *    to review unless you were asked.
 *
 * A pull request in the merge queue skips 3, 4 and 6.
 */
export function prLabel(facts: PrLabelFacts): PrLabel {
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
  const also = [queued ? 'in the merge queue' : ''];
  if (facts.viewerRole === 'reviewer') return make('review', also);
  if (facts.viewerRole === 'author' && facts.inReview !== false) return make('pending', also);
  return make('open', also);
}
