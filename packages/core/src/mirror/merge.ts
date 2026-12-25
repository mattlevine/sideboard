import { mgit, MIRROR_IDENTITY, type GitCtx } from './git.js';
import { heldAmong } from './held.js';
import { commitTree, diffTrees, lsTree, substitutePaths } from './tree-ops.js';

export interface TreeMerge {
  tree: string;
  /** Paths where both sides changed the same lines (or one deleted what the other edited). */
  conflicts: string[];
  /** Paths the other side changed that this one holds back. */
  held: string[];
}

export type Prefer = 'mine' | 'theirs';

/** The name `merge-tree` gives a file it moved aside for a directory of the same name. */
const ASIDE = /~[0-9a-f]{40}(?=\/|$)/;

/**
 * Three-way merge of two on-disk (or two staged) trees over their base
 * (docs/system/self-hosted-cloud.md §25.1, "Bringing the two together"). Changes
 * that do not collide are taken. Where they collide **one side's lines stay**,
 * whole file, with no conflict markers: the Mac's, which is `ours` when the Mac
 * receives and `theirs` when it sends. The caller keeps the other side's version
 * somewhere else. Paths held back are never taken from the other side. Renames
 * are not followed: a moved file is a delete and an add, so an edit cannot be
 * carried into a path the receiver moved it to.
 */
export async function mergeTrees(
  store: GitCtx,
  base: string,
  ours: string,
  theirs: string,
  allowHeld: ReadonlySet<string> = new Set(),
  prefer: Prefer = 'mine',
): Promise<TreeMerge> {
  const mk = (tree: string, label: string) => commitTree(store, tree, [], `sideboard mirror ${label}`, MIRROR_IDENTITY);
  const [b, o, t] = [await mk(base, 'base'), await mk(ours, 'ours'), await mk(theirs, 'theirs')];
  const r = await mgit(
    store,
    ['merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', '-X', 'no-renames', `--merge-base=${b}`, o, t],
    { reject: false },
  );
  if (r.exitCode !== 0 && r.exitCode !== 1) throw new Error(`merge-tree failed: ${r.stderr.trim()}`);
  const parts = r.stdout.split('\0');
  const merged = (parts[0] ?? '').trim();
  const conflicts: string[] = [];
  for (const p of parts.slice(1)) {
    if (p === '') break;
    conflicts.push(p.replace(ASIDE, ''));
  }
  const theirChanges = await diffTrees(store, base, theirs);
  const held = (await heldAmong(store, theirChanges, allowHeld)).map((h) => h.path);
  const winner = prefer === 'mine' ? ours : theirs;
  // A file moved aside for a directory is the merge's leftover, not content: drop it, the winner's entry stands.
  const aside = (await lsTree(store, merged)).map((e) => e.path).filter((p) => ASIDE.test(p));
  const keepWinner = [...new Set([...conflicts, ...aside])];
  let tree = await substitutePaths(store, merged, winner, keepWinner);
  tree = await substitutePaths(store, tree, ours, [...new Set(held)]);
  return { tree, conflicts: [...new Set(conflicts)].sort(), held: [...new Set(held)].sort() };
}
