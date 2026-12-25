import { createHash } from 'node:crypto';
import { applyIncoming } from './apply.js';
import { mgit } from './git.js';
import { inspectCheckout } from './inspect.js';
import { takeSnapshot } from './snapshot.js';
import { deleteStore, readRef, REFS, setRef, storeDir } from './store.js';

/**
 * What archiving saves of a workspace's uncommitted work, kept in a store of
 * Sideboard's and never as a ref in the person's repository
 * (docs/system/self-hosted-cloud.md §25.1, "Archive's own save must follow R1
 * too"). It outlives the archive, so unarchiving restores the files, and is
 * deleted when the chat is deleted from History.
 */

const NO_LIMIT = Number.MAX_SAFE_INTEGER;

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
  await setRef({ gitDir: storeDir(key, 'leftovers') }, REFS.leftovers, r.snapshot.id);
  return { ok: true, saved: true };
}

/** Put the saved work back as uncommitted files, then delete the copy. False when there is none or it does not apply. */
export async function restoreLeftoversFromStore(repoPath: string, worktreePath: string, branch: string): Promise<boolean> {
  const key = leftoverKey(repoPath, branch);
  const path = storeDir(key, 'leftovers');
  const id = await readRef({ gitDir: path }, REFS.leftovers);
  if (!id) return false;
  await setRef({ gitDir: path }, REFS.incoming, id);
  const r = await applyIncoming(worktreePath, { storePath: path, restore: true });
  if (r.status !== 'applied' && r.status !== 'up-to-date') return false;
  await deleteStore(key, 'leftovers');
  return true;
}

export async function deleteLeftoversStore(repoPath: string, branch: string): Promise<void> {
  await deleteStore(leftoverKey(repoPath, branch), 'leftovers');
}
