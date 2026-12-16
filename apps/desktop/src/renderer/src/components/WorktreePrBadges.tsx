import {
  classifyWorktreeListBadges,
  issueBlockedByIds,
  type WorktreeListBadgeThread,
} from '@sideboard/home-board';

/**
 * The workspace's one pull request label (`prLabel`, docs/system/attention.md)
 * on sidebar rows and Board cards. `showClosed` is the left sidebar only: a PR
 * closed without merging gets a Closed label there, and the Board has no card.
 */
export function WorktreePrBadges({
  group,
  viewerLogin,
  reviewLabel,
  showClosed = false,
}: {
  group: Array<WorktreeListBadgeThread>;
  viewerLogin?: string | null;
  reviewLabel?: string | null;
  showClosed?: boolean;
}) {
  const badges = classifyWorktreeListBadges(
    group,
    viewerLogin ?? '',
    reviewLabel ?? '',
    { closed: showClosed },
  );
  if (badges.length === 0) return null;
  return (
    <>
      {badges.map((badge) => (
        <span key={badge.id} className={`board-badge ${badge.mod}`} title={badge.title}>
          {badge.label}
        </span>
      ))}
    </>
  );
}

/** Readable line under a worktree title when its source ticket is blocked. */
export function IssueBlockedLine({
  group,
}: {
  group: Array<{ issueBlockedBy?: string[] | null }>;
}) {
  const ids = issueBlockedByIds(group);
  if (ids.length === 0) return null;
  const text = `Blocked by ${ids.join(', ')}`;
  return (
    <div className="thread-blocked-reason" title={text}>
      {text}
    </div>
  );
}
