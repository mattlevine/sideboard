import { isSha, type GitCtx } from './git.js';
import { heldReason, type HeldReason } from './held.js';
import { install, updateRef, type InstallResult, type Target } from './install.js';
import { inspectCheckout } from './inspect.js';
import { mergeTrees, type Prefer } from './merge.js';
import { readSnapshot } from './read.js';
import { receiveCommits } from './bundle.js';
import { snapshotLocked, type TakeOptions } from './snapshot.js';
import { dropRef, readRef, REFS, setRef, withStore } from './store.js';
import {
  branchConflict, divergence, fallbackBase, isAncestor, isCleanAtHead, missingCommit, sameState, saveCopy, stateProblem, wholeTarget,
  type Snap,
} from './apply-parts.js';
import type { MirrorLimits, NamedItem } from './types.js';

export interface HeldItem {
  /** A path, or `git state` for a stopped merge or rebase that was not installed. */
  path: string;
  reason: HeldReason | 'git-state';
  detail?: string;
}

export interface ConflictItem {
  path: string;
  /** Where the version that did not stay was saved, relative to the checkout; null when nothing was saved. */
  savedAs: string | null;
}

export type ApplyResult =
  | { status: 'up-to-date'; ack: string }
  | { status: 'deferred'; reason: 'turn-running' | 'index-locked'; detail?: string }
  | { status: 'needs-commits'; missing: string }
  | { status: 'diverged'; branch: string; peerBranch: string }
  | { status: 'failed'; reason: string; detail: string }
  | {
      status: 'applied';
      mode: 'whole' | 'merged';
      changed: string[];
      held: HeldItem[];
      conflicts: ConflictItem[];
      headMoved: boolean;
      /** The snapshot to acknowledge to the sender; null when something is held back. */
      ack: string | null;
      named: NamedItem[];
    };

export interface ApplyOptions {
  storePath: string;
  /** Names the sender in `<branch>-<peer>`, and in the saved copy of its version of a conflicted file. */
  peer?: string;
  /**
   * Whose lines stay where both sides changed the same ones. `mine` (default): this checkout's, as when the Mac
   * receives. `theirs`: the sender's, as when a cloud workspace receives from the Mac, which leads; the
   * checkout's own version is saved under `.context/mirror/local/`.
   */
  prefer?: Prefer;
  /** Unpushed commits that came with the snapshot. */
  commitBundle?: string | null;
  /** Never applies while a turn runs in this checkout. */
  turnRunning?: () => boolean;
  /** Hold back what runs by itself on this machine (default). Off for a cloud workspace, which has no such files of the Mac's to protect. */
  hold?: boolean;
  /** Held paths the person has released. */
  allowHeld?: string[];
  /**
   * Restoring an archive's saved work: HEAD and the branch stay where they are, and the saved changes land on
   * top of the checkout as they were measured from the commit that was HEAD when they were saved.
   */
  restore?: boolean;
  limits?: Partial<MirrorLimits>;
}

const ATTEMPTS = 3;

/** Bring the snapshot in `refs/mirror/incoming` into the checkout. */
export function applyIncoming(path: string, opts: ApplyOptions): Promise<ApplyResult> {
  return withStore(opts.storePath, async () => {
    if (opts.commitBundle) {
      const co = await inspectCheckout(path);
      const got = await receiveCommits(co, opts.commitBundle);
      if (!got.ok) return { status: 'failed', reason: 'commit-bundle', detail: got.detail ?? 'the commit bundle did not apply' };
    }
    return retrying('a file changed while applying', () => attempt(path, opts, 'incoming'));
  });
}

/** Put the checkout back to what it was before the last apply. */
export function undoLastApply(path: string, opts: ApplyOptions): Promise<ApplyResult> {
  return withStore(opts.storePath, () => retrying('a file changed while undoing', () => attempt(path, opts, 'undo')));
}

async function retrying(detail: string, run: () => Promise<ApplyResult>): Promise<ApplyResult> {
  let last: ApplyResult = { status: 'failed', reason: 'retry', detail };
  for (let i = 0; i < ATTEMPTS; i++) {
    const r = await guarded(run);
    if (!(r.status === 'failed' && r.reason === 'changed-meanwhile')) return r;
    last = r;
  }
  return last;
}

/** An unexpected failure is a result, not a throw: the undo copy is still there. */
async function guarded(run: () => Promise<ApplyResult>): Promise<ApplyResult> {
  try {
    return await run();
  } catch (err) {
    return { status: 'failed', reason: 'error', detail: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The receiver took the snapshot: it is now the last one both sides hold. Only
 * the snapshot this side last bundled can be acknowledged; a peer cannot name
 * another (an unsent one would make this side think it is unchanged, the base
 * would wedge every later apply).
 */
export function acknowledge(storePath: string, snapshotId: string): Promise<boolean> {
  return withStore(storePath, async () => {
    const store: GitCtx = { gitDir: storePath };
    if (!isSha(snapshotId) || (await readRef(store, REFS.sent)) !== snapshotId) return false;
    await setRef(store, REFS.base, snapshotId);
    return true;
  });
}

async function readBase(store: GitCtx): Promise<Snap | null> {
  const id = await readRef(store, REFS.base);
  if (!id) return null;
  try {
    return await readSnapshot(store, id);
  } catch {
    // Not a snapshot this side can read: as good as none.
    return null;
  }
}

async function attempt(path: string, opts: ApplyOptions, which: 'incoming' | 'undo'): Promise<ApplyResult> {
  const store: GitCtx = { gitDir: opts.storePath };
  if (opts.turnRunning?.()) return { status: 'deferred', reason: 'turn-running' };
  const co = await inspectCheckout(path);
  const wantedId = await readRef(store, which === 'incoming' ? REFS.incoming : REFS.undo);
  if (!wantedId) return { status: 'failed', reason: which === 'incoming' ? 'no-incoming' : 'no-undo', detail: 'there is nothing to apply' };
  const incoming = await readSnapshot(store, wantedId);
  const project: GitCtx = { gitDir: co.commonDir };
  const restore = opts.restore === true;

  const missing = restore ? null : await missingCommit(project, store, incoming);
  if (missing) return { status: 'needs-commits', missing };

  const own = await snapshotLocked(co, { storePath: opts.storePath, keepIndex: true, limits: opts.limits } satisfies TakeOptions);
  if (!own.ok) return { status: 'failed', reason: own.reason, detail: own.detail };
  const mine = await readSnapshot(store, own.snapshot.id);
  try {
    const baseSnap = await readBase(store);
    if (which === 'incoming' && !restore) {
      if (incoming.id === mine.id || sameState(incoming, mine)) {
        await setRef(store, REFS.base, incoming.id);
        return { status: 'up-to-date', ack: incoming.id };
      }
      if (baseSnap && incoming.id === baseSnap.id) return { status: 'up-to-date', ack: incoming.id };
    }
    if (opts.turnRunning?.()) return { status: 'deferred', reason: 'turn-running' };

    const allow: ReadonlySet<string> = opts.hold === false || restore ? ({ has: () => true } as unknown as ReadonlySet<string>) : new Set(opts.allowHeld ?? []);
    const prefer: Prefer = opts.prefer ?? 'mine';
    const held: HeldItem[] = [];
    const conflicts: ConflictItem[] = [];
    const peer = (opts.peer ?? 'cloud').replace(/[^A-Za-z0-9._-]/g, '-');
    let mode: 'whole' | 'merged' = 'whole';
    let target: Target;

    const keepTheirCommits = async (): Promise<ApplyResult> => {
      const branch = incoming.manifest.branch ?? mine.manifest.branch;
      if (!branch || !incoming.manifest.head) return { status: 'failed', reason: 'diverged', detail: 'the histories differ and no branch names them' };
      const peerBranch = `${branch}-${peer}`;
      await updateRef(co, ['-m', 'sideboard mirror', peerBranch, incoming.manifest.head]);
      await setRef(store, REFS.theirs, incoming.id);
      return { status: 'diverged', branch: mine.manifest.branch ?? branch, peerBranch };
    };

    if (which === 'undo') {
      target = await wholeTarget(store, incoming, mine, [], true);
    } else if (restore) {
      // The saved work is a change measured from the commit it was saved on; put it on whatever is checked out now.
      if (mine.manifest.head === incoming.manifest.head || !incoming.manifest.headTree) {
        target = await wholeTarget(store, incoming, mine, held, true, allow, null, true);
      } else {
        mode = 'merged';
        const w = await mergeTrees(store, incoming.manifest.headTree, mine.work, incoming.work, allow, 'theirs');
        const s = await mergeTrees(store, incoming.manifest.headTree, mine.staged, incoming.staged, allow, 'theirs');
        for (const p of w.conflicts) conflicts.push({ path: p, savedAs: await saveCopy(co, store, mine.work, p, 'local') });
        target = { work: w.tree, staged: s.tree, unmerged: [], state: 'keep', head: 'keep' };
      }
    } else if (await branchConflict(project, co, incoming)) {
      return await keepTheirCommits();
    } else {
      const unchanged = baseSnap ? sameState(baseSnap, mine) : await isCleanAtHead(project, mine);
      // With no shared snapshot to tell, taking the other side whole could drop commits this side made and the other lacks.
      const diverged = await divergence(project, mine.manifest.head, incoming.manifest.head);
      const ahead = !baseSnap && mine.manifest.head !== null && incoming.manifest.head !== null && mine.manifest.head !== incoming.manifest.head
        && (await isAncestor(project, incoming.manifest.head, mine.manifest.head));
      if (unchanged && !(!baseSnap && (diverged || ahead))) {
        target = await wholeTarget(store, incoming, mine, held, false, allow, await stateProblem(store, incoming));
      } else if (diverged) {
        return await keepTheirCommits();
      } else {
        mode = 'merged';
        const baseTrees = baseSnap ?? (await fallbackBase(project, mine, incoming));
        const w = await mergeTrees(store, baseTrees.work, mine.work, incoming.work, allow, prefer);
        const s = await mergeTrees(store, baseTrees.staged, mine.staged, incoming.staged, allow, prefer);
        for (const p of w.held) held.push({ path: p, reason: heldReason(p) ?? 'link' });
        for (const p of w.conflicts) {
          const savedAs = prefer === 'mine' ? await saveCopy(co, store, incoming.work, p, peer) : await saveCopy(co, store, mine.work, p, 'local');
          conflicts.push({ path: p, savedAs });
        }
        const ff = incoming.manifest.head && (await isAncestor(project, mine.manifest.head, incoming.manifest.head));
        target = {
          work: w.tree,
          staged: s.tree,
          unmerged: mine.manifest.unmerged,
          state: 'keep',
          head: ff && incoming.manifest.head ? { sha: incoming.manifest.head, branch: mine.manifest.branch } : 'keep',
        };
      }
    }

    // The previous undo copy is kept until this apply is through, so a failed one does not cost it.
    const before = which === 'incoming' ? await readRef(store, REFS.undo) : null;
    if (which === 'incoming') await setRef(store, REFS.undo, mine.id);
    const done: InstallResult = await install({
      co,
      store,
      ownWork: mine.work,
      ownStaged: mine.staged,
      indexDigest: own.indexDigest,
      index: own.index?.file ?? '',
      target,
    });
    if (!done.ok) {
      if (which === 'incoming') {
        if (before) await setRef(store, REFS.undo, before);
        else await dropRef(store, REFS.undo);
      }
      if (done.reason === 'index-locked') return { status: 'deferred', reason: 'index-locked', detail: done.detail };
      const stale = done.reason === 'changed' || /not uptodate|overwritten|untracked/i.test(done.detail);
      return { status: 'failed', reason: stale ? 'changed-meanwhile' : 'blocked', detail: done.detail };
    }
    if (which === 'undo') {
      await dropRef(store, REFS.undo);
      return { status: 'applied', mode, changed: done.changed, held: [], conflicts: [], headMoved: done.headMoved, ack: null, named: [] };
    }
    if (restore) return { status: 'applied', mode, changed: done.changed, held, conflicts, headMoved: false, ack: null, named: [] };
    if (held.length || conflicts.length) await setRef(store, REFS.theirs, incoming.id);
    else await dropRef(store, REFS.theirs);
    // A snapshot with something held back is not one both sides hold.
    if (held.length === 0) await setRef(store, REFS.base, incoming.id);
    return {
      status: 'applied',
      mode,
      changed: done.changed,
      held,
      conflicts,
      headMoved: done.headMoved,
      ack: held.length === 0 ? incoming.id : null,
      named: incoming.manifest.named,
    };
  } finally {
    own.index?.drop();
  }
}

