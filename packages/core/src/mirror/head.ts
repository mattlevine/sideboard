import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isAncestor, type Snap } from './apply-parts.js';
import type { GitCtx } from './git.js';

/**
 * HEAD is judged as a file is, from the last HEAD both sides had: only the side
 * that moved it since then moves the other. That is remembered apart from the
 * shared snapshot, which also moves on when a side takes the files and keeps
 * its own HEAD.
 */
export interface HeadRef {
  head: string | null;
  branch: string | null;
}

export const sameHead = (a: HeadRef, b: HeadRef): boolean => a.head === b.head && a.branch === b.branch;

const file = (storePath: string) => join(storePath, 'shared-head.json');

export function readSharedHead(storePath: string): HeadRef | null {
  try {
    const raw = JSON.parse(readFileSync(file(storePath), 'utf8')) as HeadRef;
    return (typeof raw.head === 'string' || raw.head === null) && (typeof raw.branch === 'string' || raw.branch === null) ? raw : null;
  } catch {
    return null;
  }
}

export function writeSharedHead(storePath: string, { head, branch }: HeadRef): void {
  writeFileSync(file(storePath), JSON.stringify({ head, branch }));
}

/** Whether this side's HEAD goes where the other side's is, when this side has something of its own. */
export async function followsHead(project: GitCtx, shared: HeadRef | null, mine: Snap, theirs: Snap): Promise<boolean> {
  const own = mine.manifest;
  const other = theirs.manifest;
  // Never in the middle of a stopped merge or rebase, on either side.
  if (!other.head || own.op !== null || other.stateFiles.length > 0 || other.unmerged.length > 0) return false;
  if (shared ? sameHead(other, shared) : other.head === own.head) return false;
  // Only the other side moved: a new, renamed or earlier branch, or a detached commit, is followed.
  if (shared && sameHead(own, shared)) return true;
  // Both moved. A branch this side switched to itself stays.
  if (shared && own.branch !== shared.branch && own.branch !== other.branch) return false;
  // Forward only, and never from a branch to a detached HEAD: nothing of this side's is left behind.
  return (other.branch !== null || own.branch === null) && isAncestor(project, own.head, other.head);
}

/**
 * This side moved HEAD since the two had the same one, and the other side's may
 * not take its place: however unchanged this side otherwise is, it is not
 * replaced whole.
 */
export async function headIsOwn(project: GitCtx, shared: HeadRef | null, mine: Snap, theirs: Snap): Promise<boolean> {
  if (!shared || sameHead(mine.manifest, shared) || sameHead(mine.manifest, theirs.manifest)) return false;
  return !(await followsHead(project, shared, mine, theirs));
}
