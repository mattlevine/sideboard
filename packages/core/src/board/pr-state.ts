import type { Thread } from '../types/thread.js';

export function isOpenPrState(
  prUrl: string | null | undefined,
  prState: string | null | undefined,
): boolean {
  if (!prUrl?.trim()) return false;
  const state = (prState ?? 'OPEN').trim().toUpperCase();
  return state !== 'MERGED' && state !== 'CLOSED';
}

export function isMergedPrState(
  prUrl: string | null | undefined,
  prState: string | null | undefined,
): boolean {
  if (!prUrl?.trim()) return false;
  return (prState ?? '').trim().toUpperCase() === 'MERGED';
}

/** Open, published pull request whose GitHub review decision is approved. */
export function isApprovedOpenPr(
  thread: Pick<Thread, 'prUrl' | 'prState' | 'prIsDraft' | 'prReviewDecision'>,
): boolean {
  if (!isOpenPrState(thread.prUrl, thread.prState) || thread.prIsDraft) return false;
  return (thread.prReviewDecision ?? '').trim().toUpperCase() === 'APPROVED';
}

/** Pull request closed without merging. A reopened PR is `OPEN` again, so this is false. */
export function isClosedPrState(
  prUrl: string | null | undefined,
  prState: string | null | undefined,
): boolean {
  if (!prUrl?.trim()) return false;
  return (prState ?? '').trim().toUpperCase() === 'CLOSED';
}

/**
 * A checkout whose pull request was closed without merging: some chat has a
 * closed PR and none has an open or merged one. The Board leaves it out of
 * every column; the left sidebar labels it Closed.
 */
export function isClosedUnmergedGroup(
  group: Array<Pick<Thread, 'prUrl' | 'prState'>>,
): boolean {
  if (!group.some((t) => isClosedPrState(t.prUrl, t.prState))) return false;
  return !group.some(
    (t) => isMergedPrState(t.prUrl, t.prState) || isOpenPrState(t.prUrl, t.prState),
  );
}
