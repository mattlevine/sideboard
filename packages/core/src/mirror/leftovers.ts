import { createHash, randomBytes } from 'node:crypto';
import { applyIncoming } from './apply.js';
import { mgit } from './git.js';
import { inspectCheckout } from './inspect.js';
import { takeSnapshot } from './snapshot.js';
import { deleteStore, dropRef, readRef, REFS, setRef, storeDir } from './store.js';

/**
 * What archiving saves of a workspace's uncommitted work, kept in a store of
 * Sideboard's and never as a ref in the person's repository
 * (docs/system/self-hosted-cloud.md §25.1, "Archive's own save must follow R1
 * too"). It outlives the archive, so unarchiving restores the files, and is
 * deleted when the chat is deleted from History.
 */

const NO_LIMIT = Number.MAX_SAFE_INTEGER;
const OLDER = 'refs/mirror/leftovers-old';

/** One store per project and branch, named by hash so no path comes from a branch name. */
export function leftoverKey(repoPath: string, branch: string): string {
  return createHash('sha256').update(`${repoPath}\0${branch}`).digest('hex').slice(0, 32);
}

export const leftoverStorePath = (repoPath: string, branch: string): string => storeDir(leftoverKey(repoPath, branch), 'leftovers');

export type LeftoverSave = { ok: true; saved: boolean } | { ok: false; error: string };

export async function saveLeftoversToStore(repoPath: string, worktreePath: string, branch: string): Promise<LeftoverSave> {
  try {
    return await saveInner(repoPath, worktreePath, branch);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function saveInner(repoPath: string, worktreePath: string, branch: string): Promise<LeftoverSave> {
  const key = leftoverKey(repoPath, branch);
  const co = await inspectCheckout(worktreePath).catch(() => null);
  if (!co) return { ok: false, error: 'not a git checkout' };
  // Everything git would show as changed, and nothing it ignores: what archiving has always saved.
  const r = await takeSnapshot(co, {
    storePath: storeDir(key, 'leftovers'),
    byName: false,
    limits: { maxFileBytes: NO_LIMIT, maxSnapshotBytes: NO_LIMIT },
  });
  // A failed save leaves what an earlier one kept.
  if (!r.ok) return { ok: false, error: r.detail };
  const headTree = co.head ? (await mgit({ gitDir: co.commonDir }, ['rev-parse', `${co.head}^{tree}`])).stdout.trim() : null;
  const clean = r.snapshot.work === headTree && r.snapshot.staged === headTree && !r.snapshot.manifest.op;
  // Nothing to keep. A copy an earlier archive made and a restore could not use stays, for a later try.
  if (clean) return { ok: true, saved: false };
  const store = { gitDir: storeDir(key, 'leftovers') };
  // A copy that has not gone back is never overwritten: it moves aside, and a restore puts the older ones back first.
  const previous = await readRef(store, REFS.leftovers);
  if (previous && previous !== r.snapshot.id) await setRef(store, `${OLDER}/${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`, previous);
  await setRef(store, REFS.leftovers, r.snapshot.id);
  return { ok: true, saved: true };
}

/** Put the saved work back as uncommitted files, oldest copy first, then delete the store. False when there is none or any does not apply: nothing is deleted then but what did go back. */
export async function restoreLeftoversFromStore(repoPath: string, worktreePath: string, branch: string): Promise<boolean> {
  const key = leftoverKey(repoPath, branch);
  const path = storeDir(key, 'leftovers');
  const store = { gitDir: path };
  const older = (await mgit(store, ['for-each-ref', '--format=%(refname) %(objectname)', OLDER], { reject: false })).stdout
    .split('\n')
    .map((l) => l.trim().split(' '))
    .filter((p): p is [string, string] => Boolean(p[0] && p[1]))
    .sort((a, b) => a[0].localeCompare(b[0]));
  const newest = await readRef(store, REFS.leftovers);
  const copies: { ref: string; id: string }[] = [...older.map(([ref, id]) => ({ ref, id })), ...(newest ? [{ ref: REFS.leftovers, id: newest }] : [])];
  if (copies.length === 0) return false;
  for (const copy of copies) {
    await setRef(store, REFS.incoming, copy.id);
    const r = await applyIncoming(worktreePath, { storePath: path, restore: true });
    if (r.status !== 'applied' && r.status !== 'up-to-date') return false;
    await dropRef(store, copy.ref);
  }
  await deleteStore(key, 'leftovers');
  return true;
}

export async function deleteLeftoversStore(repoPath: string, branch: string): Promise<void> {
  await deleteStore(leftoverKey(repoPath, branch), 'leftovers');
}
