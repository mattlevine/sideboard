import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { mgit, splitNul, type GitCtx } from './git.js';

/** Small tree operations on a store, through throwaway indexes. */

export interface TreeEntry {
  mode: string;
  sha: string;
  path: string;
}

export interface TreeChange {
  status: 'A' | 'D' | 'M' | 'T';
  path: string;
  a?: TreeEntry;
  b?: TreeEntry;
}

export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export function tempIndexPath(storeDir: string): string {
  return join(storeDir, 'tmp', `index.${process.pid}.${randomBytes(6).toString('hex')}`);
}

export function dropIndex(file: string): void {
  for (const f of [file, `${file}.lock`]) rmSync(f, { force: true });
}

export async function withTempIndex<T>(ctx: GitCtx, fn: (c: GitCtx) => Promise<T>): Promise<T> {
  const file = tempIndexPath(ctx.gitDir);
  try {
    return await fn({ ...ctx, workTree: undefined, indexFile: file });
  } finally {
    dropIndex(file);
  }
}

export async function lsTree(ctx: GitCtx, tree: string): Promise<TreeEntry[]> {
  const r = await mgit(ctx, ['ls-tree', '-r', '-z', '--full-tree', tree]);
  return splitNul(r.stdout).map((rec) => {
    const tab = rec.indexOf('\t');
    const [mode = '', , sha = ''] = rec.slice(0, tab).split(' ');
    return { mode, sha, path: rec.slice(tab + 1) };
  });
}

/** Sum of blob sizes under a tree. */
export async function treeBytes(ctx: GitCtx, tree: string): Promise<number> {
  const r = await mgit(ctx, ['ls-tree', '-r', '-l', '-z', '--full-tree', tree]);
  let total = 0;
  for (const rec of splitNul(r.stdout)) {
    const size = /^\d+ \w+ [0-9a-f]+\s+(\d+|-)\t/.exec(rec)?.[1];
    if (size && size !== '-') total += Number(size);
  }
  return total;
}

export async function diffTrees(ctx: GitCtx, a: string, b: string): Promise<TreeChange[]> {
  if (a === b) return [];
  const r = await mgit(ctx, ['diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev', a, b]);
  const parts = splitNul(r.stdout);
  const out: TreeChange[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const head = (parts[i] ?? '').replace(/^:/, '').split(' ');
    const path = parts[i + 1] ?? '';
    const [am = '', bm = '', as = '', bs = '', st = ''] = head;
    const status = (st[0] ?? 'M') as TreeChange['status'];
    out.push({
      status,
      path,
      ...(status !== 'A' ? { a: { mode: am, sha: as, path } } : {}),
      ...(status !== 'D' ? { b: { mode: bm, sha: bs, path } } : {}),
    });
  }
  return out;
}

/** NUL-separated records for `update-index -z --index-info` (a name may hold a newline): set an entry, or remove a path (mode 0). */
function indexInfo(entries: { path: string; entry?: { mode: string; sha: string }; stage?: number }[]): string {
  return entries
    .map((e) =>
      e.entry
        ? `${e.entry.mode} ${e.entry.sha} ${e.stage ?? 0}\t${e.path}\0`
        : `0 ${'0'.repeat(40)} 0\t${e.path}\0`,
    )
    .join('');
}

export async function setIndexEntries(
  ctx: GitCtx,
  entries: { path: string; entry?: { mode: string; sha: string }; stage?: number }[],
): Promise<void> {
  if (entries.length === 0) return;
  await mgit(ctx, ['update-index', '-z', '--index-info'], { input: indexInfo(entries) });
}

export async function treeFromEntries(ctx: GitCtx, entries: TreeEntry[]): Promise<string> {
  return withTempIndex(ctx, async (c) => {
    await setIndexEntries(c, entries.map((e) => ({ path: e.path, entry: e })));
    return (await mgit(c, ['write-tree'])).stdout.trim();
  });
}

/** `target` with the entries at `paths` replaced by those of `own` (or removed when `own` lacks them). */
export async function substitutePaths(ctx: GitCtx, target: string, own: string, paths: string[]): Promise<string> {
  if (paths.length === 0) return target;
  return withTempIndex(ctx, async (c) => {
    await mgit(c, ['read-tree', target]);
    const wanted = new Set(paths);
    const ownEntries = new Map((await lsTree(ctx, own)).filter((e) => wanted.has(e.path)).map((e) => [e.path, e]));
    await setIndexEntries(
      c,
      paths.map((path) => ({ path, entry: ownEntries.get(path) })),
    );
    return (await mgit(c, ['write-tree'])).stdout.trim();
  });
}

export async function commitTree(ctx: GitCtx, tree: string, parents: string[], message: string, env: Record<string, string>): Promise<string> {
  const args = ['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', message];
  return (await mgit(ctx, args, { env })).stdout.trim();
}
