import { createContext, useContext, useMemo, type ReactNode } from 'react';
import type { Thread } from '@sideboard-ai/core';
import {
  classifyWorktreeListBadges,
  reviewLabelForRepo,
  worktreePrLabelFacts,
  type PrLabelFacts,
  type WorktreeListBadge,
} from '@sideboard/home-board';
import { isReviewRequestedChat } from './unread-worktrees';

/**
 * Who is looking, for the pull request label (docs/system/attention.md, "Pull
 * request label"): the viewer's GitHub login (`gh`), and each project's
 * ready-for-review GitHub label. "Pending" needs the login; "Review" needs a
 * review request for the viewer.
 */
export type PrViewer = { login: string; reviewLabels: Record<string, string> };

const PrViewerContext = createContext<PrViewer>({ login: '', reviewLabels: {} });

export function PrViewerProvider({
  login,
  reviewLabels,
  children,
}: {
  login: string | null;
  reviewLabels: Record<string, string>;
  children: ReactNode;
}) {
  const value = useMemo(() => ({ login: login ?? '', reviewLabels }), [login, reviewLabels]);
  return <PrViewerContext.Provider value={value}>{children}</PrViewerContext.Provider>;
}

export function usePrViewer(): PrViewer {
  return useContext(PrViewerContext);
}

/**
 * The workspace's one pull request label. `reviewRequested` comes from the
 * shared review-requested:@me snapshot, which covers team requests.
 */
export function workspacePrBadge(
  group: Thread[],
  login: string | null | undefined,
  reviewLabel: string | null | undefined,
  opts: { closed?: boolean } = {},
): WorktreeListBadge | null {
  if (group.length === 0) return null;
  const reviewRequested = group.some((t) => isReviewRequestedChat(t.id));
  return classifyWorktreeListBadges(group, login ?? '', reviewLabel ?? '', { ...opts, reviewRequested })[0] ?? null;
}

/** The workspace's one pull request label, as the sidebar row shows it (Closed included). */
export function prBadgeFor(group: Thread[], viewer: PrViewer): WorktreeListBadge | null {
  const first = group[0];
  if (!first) return null;
  return workspacePrBadge(group, viewer.login, reviewLabelForRepo(viewer.reviewLabels, first.repoPath), { closed: true });
}

/** One chat's synced pull request facts for `prLabel`, with the viewer's login and the project's review label. */
export function threadPrFacts(thread: Thread, viewer: PrViewer): PrLabelFacts {
  return worktreePrLabelFacts([thread], viewer.login, reviewLabelForRepo(viewer.reviewLabels, thread.repoPath), {
    reviewRequested: isReviewRequestedChat(thread.id),
  });
}
