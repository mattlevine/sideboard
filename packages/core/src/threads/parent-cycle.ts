import type { Thread } from '../types/thread.js';

/**
 * True when making `parentId` the parent of `childId` would loop. Walks
 * `parentThreadId` links upward from the proposed parent. Browser-safe.
 */
export function wouldCreateParentCycle(
  childId: string,
  parentId: string | null | undefined,
  find: (id: string) => Pick<Thread, 'id' | 'parentThreadId'> | null | undefined,
): boolean {
  let cur = parentId?.trim() || '';
  const seen = new Set<string>();
  for (let hop = 0; hop < 256 && cur; hop++) {
    if (cur === childId) return true;
    if (seen.has(cur)) return false;
    seen.add(cur);
    cur = find(cur)?.parentThreadId?.trim() || '';
  }
  return false;
}

/** Throw when setting `nextParentId` on `thread` would loop (unchanged / cleared parents pass). */
export function assertNoParentCycle(
  thread: Pick<Thread, 'id' | 'parentThreadId'>,
  nextParentId: string | null | undefined,
  find: (id: string) => Pick<Thread, 'id' | 'parentThreadId'> | null | undefined,
): void {
  if (!nextParentId || nextParentId === thread.parentThreadId) return;
  if (wouldCreateParentCycle(thread.id, nextParentId, find)) {
    throw new Error(`Refusing parent ${nextParentId} for ${thread.id}: it would create a parent cycle.`);
  }
}
