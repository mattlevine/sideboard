import { isSha, type GitCtx } from './git.js';
import { writeSharedHead } from './head.js';
import { readSnapshot } from './read.js';
import { readRef, REFS, setRef, withStore } from './store.js';

/**
 * The other side is known to have this snapshot of this store: it is the base
 * the next apply merges from. For a sender whose transport has no
 * acknowledgement of its own (the Mac's copy on the cloud host, F11), where
 * `acknowledge` needs the last snapshot bundled and the other side may have
 * started from an earlier one. False when the store does not hold it.
 */
export function shareSnapshot(storePath: string, snapshotId: string): Promise<boolean> {
  return withStore(storePath, async () => {
    const store: GitCtx = { gitDir: storePath };
    if (!isSha(snapshotId) || (await readRef(store, `${snapshotId}`)) !== snapshotId) return false;
    await setRef(store, REFS.base, snapshotId);
    writeSharedHead(storePath, (await readSnapshot(store, snapshotId)).manifest);
    return true;
  });
}
