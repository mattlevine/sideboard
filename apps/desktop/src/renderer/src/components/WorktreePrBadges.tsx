import { issueBlockedByIds, type WorktreeListBadge } from '@sideboard/home-board';

/**
 * The workspace's one pull request label (`prLabel`, docs/system/attention.md)
 * as a pill, from `workspacePrBadge` (lib/pr-viewer).
 */
export function WorktreePrBadge({ badge }: { badge: WorktreeListBadge | null }) {
  if (!badge) return null;
  return (
    <span className={`board-badge ${badge.mod}`} title={badge.title}>
      {badge.label}
    </span>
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
