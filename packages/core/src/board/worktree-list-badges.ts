import { classifyPrMergeIssue } from '../git/pr-gates.js';
import type { Thread } from '../types/thread.js';
import {
  isApprovedOpenPr,
  isClosedUnmergedGroup,
  isMergedPrState,
  isOpenPrState,
} from './pr-state.js';
import { loginsInclude, normalizeViewerLogin } from './worktree-ownership.js';
import { prLabel, type PrLabelFacts, type PrLabelId, type PrViewerRole } from './pr-label.js';

export type WorktreeListBadgeId = PrLabelId;

/** The workspace's one pull request label (`prLabel`), as a pill. */
export type WorktreeListBadge = {
  id: WorktreeListBadgeId;
  /** The visible word: Pending, Review, CI failing, … */
  label: string;
  title: string;
  mod: string;
};

export type WorktreeListBadgeThread = Pick<
  Thread,
  | 'prUrl'
  | 'prState'
  | 'prIsDraft'
  | 'prAuthorLogin'
  | 'prReviewerLogins'
  | 'sourceType'
  | 'cowboy'
  | 'prLabels'
  | 'prReviewDecision'
  | 'prMergeable'
  | 'prMergeStateStatus'
  | 'prIsInMergeQueue'
  | 'prChecksFailed'
>;

function labelsInclude(
  labels: string[] | null | undefined,
  name: string,
): boolean {
  const want = name.trim().toLowerCase();
  if (!want) return false;
  return (labels ?? []).some((label) => label.trim().toLowerCase() === want);
}

/**
 * Ready-for-review GitHub label for a repo from Settings → Projects
 * (`reviewLabel`), matching exact or descendant worktree paths.
 */
export function reviewLabelForRepo(
  labelsByRepo: Record<string, string> | null | undefined,
  repoPath: string,
): string {
  const want = repoPath.trim().replace(/\/+$/, '');
  if (!want || !labelsByRepo) return '';
  const direct = labelsByRepo[want]?.trim();
  if (direct) return direct;
  let best = '';
  let bestLen = 0;
  for (const [key, label] of Object.entries(labelsByRepo)) {
    const stored = key.trim().replace(/\/+$/, '');
    const value = label.trim();
    if (!stored || !value) continue;
    if (stored === want || want.startsWith(`${stored}/`)) {
      if (stored.length > bestLen) {
        best = value;
        bestLen = stored.length;
      }
    }
  }
  return best;
}

function groupPrLabels(group: Array<Pick<Thread, 'prLabels'>>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const thread of group) {
    for (const label of thread.prLabels ?? []) {
      const key = label.trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(label.trim());
    }
  }
  return out;
}

function hasMergeConflict(thread: WorktreeListBadgeThread): boolean {
  if (!isOpenPrState(thread.prUrl, thread.prState) || thread.prIsInMergeQueue) return false;
  return (
    classifyPrMergeIssue({
      mergeable: thread.prMergeable ?? null,
      mergeStateStatus: thread.prMergeStateStatus ?? null,
      isInMergeQueue: thread.prIsInMergeQueue,
    }) === 'conflicts'
  );
}

/**
 * CI evidence is the synced check result (`prChecksFailed`), the same signal
 * the attention model reads. A merge state such as `BLOCKED` or `UNSTABLE` is
 * not taken as a CI failure: branch rules and pending checks cause those too.
 */
function hasFailingChecks(thread: WorktreeListBadgeThread): boolean {
  if (!isOpenPrState(thread.prUrl, thread.prState) || thread.prIsInMergeQueue) return false;
  return thread.prChecksFailed === true;
}

/**
 * The viewer's part, from evidence only (`PrViewerRole`): the author's login
 * is the viewer's, or the viewer's review is requested by name
 * (`prReviewerLogins`, GitHub's review requests) or through a team
 * (`reviewRequested`: the shared review-requested:@me snapshot lists this PR).
 */
function viewerRole(
  group: WorktreeListBadgeThread[],
  viewerLogin: string,
  reviewRequested: boolean,
): PrViewerRole | null {
  const me = normalizeViewerLogin(viewerLogin);
  if (me && group.some((t) => normalizeViewerLogin(t.prAuthorLogin) === me)) return 'author';
  if (reviewRequested) return 'reviewer';
  if (me && group.some((t) => loginsInclude(t.prReviewerLogins, me))) return 'reviewer';
  return null;
}

/**
 * The facts `prLabel` reads, for a workspace's chats. Any merged PR makes it
 * merged; closed means every PR closed without merging. `viewerRole` is never
 * guessed (see `viewerRole`).
 */
export function worktreePrLabelFacts(
  group: WorktreeListBadgeThread[],
  viewerLogin = '',
  reviewLabel = '',
  opts: { reviewRequested?: boolean } = {},
): PrLabelFacts {
  const open = group.filter((t) => isOpenPrState(t.prUrl, t.prState));
  const published = open.filter((t) => !t.prIsDraft);
  const readyLabel = reviewLabel.trim();
  return {
    hasPr: group.some((t) => Boolean(t.prUrl?.trim())),
    merged: group.some((t) => isMergedPrState(t.prUrl, t.prState)),
    closed: isClosedUnmergedGroup(group),
    draft: open.length > 0 && published.length === 0,
    inMergeQueue: open.length > 0 && open.every((t) => t.prIsInMergeQueue),
    ciFailing: open.some(hasFailingChecks),
    conflicts: open.some(hasMergeConflict),
    reviewDecision: group.some((t) => isApprovedOpenPr(t))
      ? 'APPROVED'
      : published.some((t) => (t.prReviewDecision ?? '').trim().toUpperCase() === 'CHANGES_REQUESTED')
        ? 'CHANGES_REQUESTED'
        : null,
    viewerRole: viewerRole(group, viewerLogin, Boolean(opts.reviewRequested)),
    inReview: readyLabel ? labelsInclude(groupPrLabels(group), readyLabel) : true,
  };
}

/**
 * The workspace's pull request pill for the sidebar, Board, hover cards and
 * phone: at most one, from `prLabel` (docs/system/attention.md, "Pull request
 * label"). Cowboy worktrees keep their separate cowboy badge. A PR closed
 * without merging is labeled only when `opts.closed` is set (the left sidebar
 * and the phone list); the Board has no card for it. `reviewRequested`: the
 * shared review-requested:@me snapshot lists one of these chats' PR, which
 * covers team requests the cached reviewer logins do not.
 */
export function classifyWorktreeListBadges(
  group: WorktreeListBadgeThread[],
  viewerLogin = '',
  reviewLabel = '',
  opts: { closed?: boolean; reviewRequested?: boolean } = {},
): WorktreeListBadge[] {
  if (group.length === 0 || group.some((t) => t.cowboy)) return [];
  const label = prLabel(worktreePrLabelFacts(group, viewerLogin, reviewLabel, opts));
  if (label.id === 'closed' && !opts.closed) return [];
  return [{ id: label.id, label: label.word, title: label.title, mod: `is-${label.id}` }];
}
