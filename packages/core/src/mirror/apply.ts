import { isSha, type GitCtx } from './git.js';
import { heldReason, type HeldPath, type HeldReason } from './held.js';
import { install, updateRef, type InstallResult, type Target } from './install.js';
import { hooksDirsOf, inspectCheckout } from './inspect.js';
import { incomingClashes } from './guards.js';
import { mergeTrees, type Prefer } from './merge.js';
import { readSnapshot } from './read.js';
import { receiveCommits } from './bundle.js';
import { snapshotLocked, type TakeOptions } from './snapshot.js';
import { diffTrees, substitutePaths } from './tree-ops.js';
import { dropRef, readRef, REFS, setRef, withStore } from './store.js';
import {
  branchConflict, divergence, fallbackBase, isAncestor, isCleanAtHead, missingCommit, peerBranchFor, readHeldRecord, restoreTokens, sameState, saveCopy,
  stateProblem, wholeTarget, withoutHeld, writeHeldRecord, type Snap,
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
  | { status: 'up-to-date'; ack: string | null }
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
  /** Undo although the checkout changed since the apply (the work done since is discarded). */
  force?: boolean;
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

const ZERO = '0'.repeat(40);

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

  // This side's own snapshot is taken by the rules the incoming one was: archive's save leaves `.context/` and env files out.
  const own = await snapshotLocked(co, { storePath: opts.storePath, keepIndex: true, limits: opts.limits, byName: !restore } satisfies TakeOptions);
  if (!own.ok) return { status: 'failed', reason: own.reason, detail: own.detail };
  const mine: Snap = { ...(await readSnapshot(store, own.snapshot.id)), workFull: own.snapshot.workFull };
  try {
    if (which === 'undo' && !opts.force) {
      const post = await readRef(store, REFS.undoPost);
      const after = post ? await readSnapshot(store, post).catch(() => null) : null;
      if (!after || !sameState(after, mine)) {
        return { status: 'failed', reason: 'changed-since-apply', detail: 'files, the index or HEAD changed after the apply: undoing it would discard that work' };
      }
    }
    const baseSnap = await readBase(store);
    const hooksDirs = await hooksDirsOf(co);
    const allow: ReadonlySet<string> = opts.hold === false || restore ? ({ has: () => true } as unknown as ReadonlySet<string>) : new Set(opts.allowHeld ?? []);
    const released = new Set(opts.allowHeld ?? []);
    // What an earlier apply held back and that still differs from the shared snapshot stays this side's own, and is no change of its own.
    let heldBefore: HeldPath[] = [];
    if (which === 'incoming' && !restore && baseSnap) {
      const differs = new Set((await diffTrees(store, baseSnap.work, mine.work)).map((c) => c.path));
      const differsStaged = new Set((await diffTrees(store, baseSnap.staged, mine.staged)).map((c) => c.path));
      heldBefore = readHeldRecord(opts.storePath).filter((h) => differs.has(h.path) || differsStaged.has(h.path));
    }
    // A path the person has just released is still this side's own until the apply writes it.
    const stillHeld = heldBefore.filter((h) => !released.has(h.path));
    const mineEff = baseSnap ? await withoutHeld(store, mine, baseSnap, heldBefore.map((h) => h.path)) : mine;
    if (which === 'incoming' && !restore) {
      if (incoming.id === mine.id || sameState(incoming, mine)) {
        await setRef(store, REFS.base, incoming.id);
        writeHeldRecord(opts.storePath, []);
        return { status: 'up-to-date', ack: incoming.id };
      }
      if (baseSnap && incoming.id === baseSnap.id && heldBefore.length === 0) return { status: 'up-to-date', ack: incoming.id };
    }
    if (opts.turnRunning?.()) return { status: 'deferred', reason: 'turn-running' };

    const prefer: Prefer = opts.prefer ?? 'mine';
    const held: HeldItem[] = [];
    const conflicts: ConflictItem[] = [];
    const peer = (opts.peer ?? 'cloud').replace(/[^A-Za-z0-9._-]/g, '-');
    let mode: 'whole' | 'merged' = 'whole';
    let target: Target;

    const keepTheirCommits = async (): Promise<ApplyResult> => {
      const branch = incoming.manifest.branch ?? mine.manifest.branch;
      if (!branch || !incoming.manifest.head) return { status: 'failed', reason: 'diverged', detail: 'the histories differ and no branch names them' };
      // Compare-and-swap: a name a local commit sits on is never taken, and an existing one only moves forward.
      const { name, old } = await peerBranchFor(project, branch, peer, incoming.manifest.head);
      if (old !== incoming.manifest.head) await updateRef(co, ['-m', 'sideboard mirror', name, incoming.manifest.head, old ?? ZERO]);
      await setRef(store, REFS.theirs, incoming.id);
      return { status: 'diverged', branch: mine.manifest.branch ?? branch, peerBranch: name };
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
      const unchanged = baseSnap ? sameState(baseSnap, mineEff) : await isCleanAtHead(project, mine);
      // With no shared snapshot to tell, taking the other side whole could drop commits this side made and the other lacks.
      const diverged = await divergence(project, mine.manifest.head, incoming.manifest.head);
      const ahead = !baseSnap && mine.manifest.head !== null && incoming.manifest.head !== null && mine.manifest.head !== incoming.manifest.head
        && (await isAncestor(project, incoming.manifest.head, mine.manifest.head));
      if (unchanged && !(!baseSnap && (diverged || ahead))) {
        target = await wholeTarget(store, incoming, mine, held, false, allow, await stateProblem(store, incoming), false, hooksDirs);
      } else if (diverged) {
        return await keepTheirCommits();
      } else {
        mode = 'merged';
        const baseTrees = baseSnap ?? (await fallbackBase(project, mine, incoming));
        const w = await mergeTrees(store, baseTrees.work, mineEff.work, incoming.work, allow, prefer, hooksDirs);
        const s = await mergeTrees(store, baseTrees.staged, mineEff.staged, incoming.staged, allow, prefer, hooksDirs);
        const keepOwn = [...new Set([...w.held, ...s.held, ...stillHeld.map((h) => h.path)])];
        for (const p of keepOwn) if (!held.some((h) => h.path === p)) held.push({ path: p, reason: stillHeld.find((h) => h.path === p)?.reason ?? heldReason(p, hooksDirs) ?? 'link' });
        for (const p of w.conflicts) {
          const savedAs = prefer === 'mine' ? await saveCopy(co, store, incoming.work, p, peer) : await saveCopy(co, store, mine.work, p, 'local');
          conflicts.push({ path: p, savedAs });
        }
        const ff = incoming.manifest.head && (await isAncestor(project, mine.manifest.head, incoming.manifest.head));
        target = {
          work: await substitutePaths(store, w.tree, mine.work, keepOwn),
          staged: await substitutePaths(store, s.tree, mine.staged, keepOwn),
          unmerged: mine.manifest.unmerged,
          state: 'keep',
          head: ff && incoming.manifest.head ? { sha: incoming.manifest.head, branch: mine.manifest.branch } : 'keep',
        };
      }
      // What would replace something this side keeps outside what it mirrors stays as it is.
      const clashes = await incomingClashes(store, co, mine, target, released);
      if (clashes.length) {
        const paths = clashes.map((c) => c.path);
        target.work = await substitutePaths(store, target.work, mine.work, paths);
        target.staged = await substitutePaths(store, target.staged, mine.staged, paths);
        for (const c of clashes) if (!held.some((h) => h.path === c.path)) held.push(c);
      }
    }
    await restoreTokens(store, mine, target);

    // The previous undo copy is kept until this apply is through, so a failed one does not cost it.
    const before = which === 'incoming' ? await readRef(store, REFS.undo) : null;
    if (which === 'incoming') await setRef(store, REFS.undo, mine.id);
    const done: InstallResult = await install({
      co,
      store,
      ownWork: mine.workFull,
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
      await dropRef(store, REFS.undoPost);
      return { status: 'applied', mode, changed: done.changed, held: [], conflicts: [], headMoved: done.headMoved, ack: null, named: [] };
    }
    // Look again at what was written: a restore that did not produce the saved work is a failure, and its copy stays.
    const after = await snapshotLocked(co, { storePath: opts.storePath, limits: opts.limits, byName: !restore });
    if (restore) {
      if (!after.ok || after.snapshot.work !== target.work || after.snapshot.staged !== target.staged) {
        return { status: 'failed', reason: 'not-restored', detail: 'the saved work did not come back as it was saved' };
      }
      return { status: 'applied', mode, changed: done.changed, held, conflicts, headMoved: false, ack: null, named: [] };
    }
    if (after.ok) await setRef(store, REFS.undoPost, after.snapshot.id);
    else await dropRef(store, REFS.undoPost);
    if (held.length || conflicts.length) await setRef(store, REFS.theirs, incoming.id);
    else await dropRef(store, REFS.theirs);
    writeHeldRecord(opts.storePath, held.filter((h): h is HeldItem & { reason: HeldPath['reason'] } => h.reason !== 'git-state').map((h) => ({ path: h.path, reason: h.reason })));
    // The shared snapshot moves on whatever is held: held paths are read against it as this side's own, so later
    // edits are no false conflicts. Only the sender's base waits, for an acknowledgement it would misuse.
    await setRef(store, REFS.base, incoming.id);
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
