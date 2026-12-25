import { mgit, MIRROR_IDENTITY, type GitCtx } from './git.js';
import { isHeldPath } from './held.js';
import { commitTree, diffTrees, substitutePaths } from './tree-ops.js';

export interface TreeMerge {
  tree: string;
  /** Paths where both sides changed the same lines (or one deleted what the other edited). */
  conflicts: string[];
  /** Paths the other side changed that this one holds back. */
  held: string[];
}

/**
 * Three-way merge of two on-disk (or two staged) trees over their base
 * (docs/system/self-hosted-cloud.md §25.1, "Bringing the two together"). Changes
 * that do not collide are taken. Where they collide **our lines stay**: no
 * conflict markers are written, and the caller keeps the other side's version
 * somewhere else. Paths held back are never taken from the other side.
 */
export async function mergeTrees(
  store: GitCtx,
  base: string,
  ours: string,
  theirs: string,
  allowHeld: ReadonlySet<string> = new Set(),
): Promise<TreeMerge> {
  const mk = (tree: string, label: string) => commitTree(store, tree, [], `sideboard mirror ${label}`, MIRROR_IDENTITY);
  const [b, o, t] = [await mk(base, 'base'), await mk(ours, 'ours'), await mk(theirs, 'theirs')];
  const r = await mgit(store, ['merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', `--merge-base=${b}`, o, t], {
    reject: false,
  });
  if (r.exitCode !== 0 && r.exitCode !== 1) throw new Error(`merge-tree failed: ${r.stderr.trim()}`);
  const parts = r.stdout.split('\0');
  const merged = (parts[0] ?? '').trim();
  const conflicts: string[] = [];
  for (const p of parts.slice(1)) {
    if (p === '') break;
    conflicts.push(p);
  }
  const theirChanges = await diffTrees(store, base, theirs);
  const held = theirChanges.map((c) => c.path).filter((p) => isHeldPath(p) && !allowHeld.has(p));
  const keepOurs = [...new Set([...conflicts, ...held])];
  const tree = await substitutePaths(store, merged, ours, keepOurs);
  return { tree, conflicts: [...new Set(conflicts)].sort(), held: [...new Set(held)].sort() };
}

