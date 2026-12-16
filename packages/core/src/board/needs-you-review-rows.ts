import { prLabel, type PrLabel } from './pr-label.js';
import { worktreePrLabelFacts, type WorktreeListBadgeThread } from './worktree-list-badges.js';

const REQUESTED: PrLabel = prLabel({ hasPr: true, merged: false, closed: false, draft: false, viewerRole: 'reviewer' });

/**
 * The Needs you "Ready for review" rows: the review-requested snapshot's pull
 * requests, each named by the shared pull request label (docs/system/attention.md).
 * Label precedence decides, so the counts match the rest of Needs you:
 * - a PR whose chat is already a Needs you row (Needs input, Failed) is not listed again;
 * - a PR whose label is CI failing is not ready for review: its chat is Failed
 *   (or working on the fix), not waiting on you.
 * Without a live chat there is no other evidence, and the row is Review.
 */
export function needsYouReviewRows<P extends { chatId?: string }>(
  prs: P[],
  threads: Array<WorktreeListBadgeThread & { id: string }>,
  listedChatIds: ReadonlySet<string>,
): Array<P & { label: PrLabel }> {
  const out: Array<P & { label: PrLabel }> = [];
  for (const pr of prs) {
    const chatId = pr.chatId?.trim();
    if (chatId && listedChatIds.has(chatId)) continue;
    const thread = chatId ? threads.find((t) => t.id === chatId) : undefined;
    const label = thread
      ? prLabel(worktreePrLabelFacts([thread], '', '', { reviewRequested: true }))
      : REQUESTED;
    if (label.id === 'ci_failing') continue;
    out.push({ ...pr, label });
  }
  return out;
}
