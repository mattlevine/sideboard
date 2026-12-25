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
 * carried into a path the other side moved it to.
 */
export async function mergeTrees(
  store: GitCtx,
  base: string,
  ours: string,
  theirs: string,
  allowHeld: ReadonlySet<string> = new Set(),
  prefer: Prefer = 'mine',
  hooksDirs: readonly string[] = [],
): Promise<TreeMerge> {
  const mk = (tree: string, label: string) => commitTree(store, tree, [], `sideboard mirror ${label}`, MIRROR_IDENTITY);
  const [b, o, t] = [await mk(base, 'base'), await mk(ours, 'ours'), await mk(theirs, 'theirs')];
  const r = await mgit(
    store,
    ['merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', `--merge-base=${b}`, o, t],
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
  const oursChanges = await diffTrees(store, base, ours);
  const theirChanges = await diffTrees(store, base, theirs);
  // `merge-tree` follows renames and has no switch to stop it: undo what it carried across one. An edit to a file
  // the other side moved is a modify/delete conflict at the old path, and the new path stays as that side wrote it.
  const removedBy = (cs: typeof oursChanges) => new Set(cs.filter((c) => c.status === 'D').map((c) => c.path));
  const editedBy = (cs: typeof oursChanges) => new Set(cs.filter((c) => c.status === 'M' || c.status === 'T').map((c) => c.path));
  const [delOurs, delTheirs, modOurs, modTheirs] = [removedBy(oursChanges), removedBy(theirChanges), editedBy(oursChanges), editedBy(theirChanges)];
  for (const p of delOurs) if (modTheirs.has(p)) conflicts.push(p);
  for (const p of delTheirs) if (modOurs.has(p)) conflicts.push(p);
  const mergedEntries = new Map((await lsTree(store, merged)).map((e) => [e.path, e]));
  const carried: { path: string; tree: string }[] = [];
  // A path both sides added was not carried there from anywhere: it is a conflict, and the winner's version stands.
  const added = (cs: typeof oursChanges) => new Set(cs.filter((c) => c.status === 'A').map((c) => c.path));
  const [addOurs, addTheirs] = [added(oursChanges), added(theirChanges)];
  for (const [cs, tree] of [[oursChanges, ours], [theirChanges, theirs]] as const) {
    const side = new Map((await lsTree(store, tree)).map((e) => [e.path, e]));
    for (const c of cs) {
      const got = mergedEntries.get(c.path);
      if (c.status === 'A' && !(addOurs.has(c.path) && addTheirs.has(c.path)) && got && got.sha !== side.get(c.path)?.sha) carried.push({ path: c.path, tree });
    }
  }
  const held = (await heldAmong(store, theirChanges, allowHeld, theirs, hooksDirs)).map((h) => h.path);
  const winner = prefer === 'mine' ? ours : theirs;
  // A file moved aside for a directory is the merge's leftover, not content: drop it, the winner's entry stands.
  const aside = (await lsTree(store, merged)).map((e) => e.path).filter((p) => ASIDE.test(p));
  const keepWinner = [...new Set([...conflicts, ...aside])];
  let tree = await substitutePaths(store, merged, winner, keepWinner);
  for (const c of carried) tree = await substitutePaths(store, tree, c.tree, [c.path]);
  tree = await substitutePaths(store, tree, ours, [...new Set(held)]);
  // A path held back is not a conflict to raise: the receiver's version stands whatever the other side did.
  const heldSet = new Set(held);
  return { tree, conflicts: [...new Set(conflicts)].filter((p) => !heldSet.has(p)).sort(), held: [...heldSet].sort() };
}
