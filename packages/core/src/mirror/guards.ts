import { mgit, splitNul, type GitCtx } from './git.js';
import { isByNamePath } from './by-name.js';
import type { HeldPath } from './held.js';
import type { Checkout } from './inspect.js';
import { lstatOrNull } from './snapshot.js';
import { join } from 'node:path';
import { foldName } from './safe-write.js';
import { diffTrees, lsTree } from './tree-ops.js';

/**
 * What the other side's snapshot must not do to files this side keeps outside
 * what it mirrors (docs/system/self-hosted-cloud.md §25.1): an incoming file at
 * a path this side ignores (`git add -f node_modules/.bin/tool`), or at a path
 * where something unsnapshotted already stands (an oversized or unreadable file,
 * or, on a case-insensitive disk, `Notes.md` where `notes.md` arrives). These
 * stay as they are and the incoming version is held.
 */
export async function incomingClashes(
  store: GitCtx,
  co: Checkout,
  own: { work: string; staged: string },
  target: { work: string; staged: string },
  allow: ReadonlySet<string>,
): Promise<HeldPath[]> {
  const workChanges = await diffTrees(store, own.work, target.work);
  // What this very apply removes is no obstacle: `button.tsx` → `Button.tsx` removes one name and writes the other.
  const fold = (p: string) => p.split('/').map(foldName).join('/');
  const removed = new Set<string>();
  for (const c of workChanges) {
    if (c.status !== 'D' && c.status !== 'T') continue;
    const f = fold(c.path);
    removed.add(f);
    // A folder this apply empties goes with its files.
    for (let i = f.indexOf('/'); i !== -1; i = f.indexOf('/', i + 1)) removed.add(f.slice(0, i));
  }
  const workAdds = workChanges.filter((c) => c.status === 'A').map((c) => c.path);
  const stagedAdds = (await diffTrees(store, own.staged, target.staged)).filter((c) => c.status === 'A').map((c) => c.path);
  const all = [...new Set([...workAdds, ...stagedAdds])].filter((p) => !allow.has(p));
  const out: HeldPath[] = [];
  const probe: GitCtx = { gitDir: store.gitDir, workTree: co.path };
  const ignored = new Set<string>();
  const toCheck = all.filter((p) => !isByNamePath(p));
  if (toCheck.length) {
    const r = await mgit(probe, ['check-ignore', '--stdin', '-z', '--no-index'], { input: `${toCheck.join('\0')}\0`, reject: false });
    for (const p of splitNul(r.stdout)) ignored.add(p);
  }
  // A folder this side tracks that the other side made a file of is a replacement git does itself, not a clash.
  const dirs = new Set<string>();
  if (workAdds.length) {
    for (const e of await lsTree(store, own.work)) {
      const f = fold(e.path);
      for (let i = f.indexOf('/'); i !== -1; i = f.indexOf('/', i + 1)) dirs.add(f.slice(0, i));
    }
  }
  for (const p of all) {
    if (ignored.has(p)) out.push({ path: p, reason: 'ignored-here' });
    else if (workAdds.includes(p) && !dirs.has(fold(p)) && !removed.has(fold(p)) && lstatOrNull(join(co.path, p))) out.push({ path: p, reason: 'exists-here' });
  }
  return out;
}
