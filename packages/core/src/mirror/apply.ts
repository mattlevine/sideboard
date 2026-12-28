import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isSha, type GitCtx } from './git.js';
import { followsHead, headIsOwn, readSharedHead, sameHead, writeSharedHead } from './head.js';
import { heldReason, type HeldPath, type HeldReason } from './held.js';
import { install, updateRef, type InstallResult, type Target } from './install.js';
import { hookGuardPaths } from './hook-guard.js';
import { inspectCheckout } from './inspect.js';
import { incomingClashes } from './guards.js';
import { noteLeftOut } from './env-paths.js';
import { mergeTrees, type Prefer } from './merge.js';
import { readSnapshot } from './read.js';
import { receiveCommits } from './bundle.js';
import { snapshotLocked, type TakeOptions } from './snapshot.js';
import { diffTrees, EMPTY_TREE, lsTree, substitutePaths } from './tree-ops.js';
import { dropRef, readRef, REFS, setRef, withStore } from './store.js';
import {
  branchConflict, divergence, fallbackBase, isAncestor, isCleanAtHead, keepUndoFull, missingCommit, peerBranchFor, readHeldRecord, notePost, restoreKept, restoreTokens, sameState, saveCopy,
  stateProblem, unchangedFrom, forkTree, heldByHeadMove, treeOf, wholeTarget, withoutHeld, writeHeldRecord, type Snap,
  keptItems, partitionDismissed, readDismissed, readPeerKept, stillKept, withoutPeerKept, writeDismissed, writePeerKept, type KeptItem,
} from './apply-parts.js';
import type { MirrorLimits, NamedItem } from './types.js';

export interface HeldItem {
  /** A path, or `git state` for a stopped merge or rebase that was not installed. */
  path: string;
  reason: HeldReason | 'git-state';
  detail?: string;
}

/** A path this side kept its own version of, and what that version was (null: it has no such file). */
export type { KeptItem } from './apply-parts.js';

export interface ConflictItem {
  path: string;
  /** Where the version that did not stay was saved, relative to the checkout; null when nothing was saved. */
  savedAs: string | null;
}

export type ApplyResult =
  | { status: 'up-to-date'; ack: string | null; kept: KeptItem[]; headKept: boolean }
  | { status: 'deferred'; reason: 'turn-running' | 'index-locked'; detail?: string }
  | { status: 'needs-commits'; missing: string }
  | { status: 'diverged'; branch: string; peerBranch: string }
  /**
   * The other side's commits change files held here, so HEAD stays and they are on `peerBranch`. Nothing was written:
   * releasing the paths (`allowHeld`) and applying again follows, as long as nothing was committed here since.
   */
  | { status: 'held'; branch: string; peerBranch: string; paths: HeldItem[] }
  | { status: 'failed'; reason: string; detail: string }
  | {
      status: 'applied';
      mode: 'whole' | 'merged';
      changed: string[];
      held: HeldItem[];
      conflicts: ConflictItem[];
      headMoved: boolean;
      /** The snapshot to acknowledge to the sender, with the paths this side kept its own version of. */
      ack: string | null;
      kept: KeptItem[];
      /** This side's HEAD is not the sender's. Goes back with the acknowledgement. */
      headKept: boolean;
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
  /** The sender's branch that stands for this side's own: HEAD then moves on the branch checked out here. */
  ownBranch?: string;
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
export function acknowledge(storePath: string, snapshotId: string, kept: KeptItem[], headKept: boolean): Promise<boolean> {
  return withStore(storePath, async () => {
    const store: GitCtx = { gitDir: storePath };
    if (!isSha(snapshotId) || (await readRef(store, REFS.sent)) !== snapshotId) return false;
    await setRef(store, REFS.base, snapshotId);
    writePeerKept(storePath, kept);
    if (!headKept) writeSharedHead(storePath, (await readSnapshot(store, snapshotId)).manifest);
    return true;
  });
}

/**
 * The person decides to keep this side's version of held paths for good. The held version is remembered, and the
 * path is held again only if the other side changes it again.
 */
export function dismissHeld(storePath: string, paths: string[]): Promise<string[]> {
  return withStore(storePath, async () => {
    const store: GitCtx = { gitDir: storePath };
    const theirs = (await readRef(store, REFS.theirs)) ?? (await readRef(store, REFS.incoming));
    if (!theirs) return [];
    const snap = await readSnapshot(store, theirs);
    const entries = new Map((await lsTree(store, snap.work)).map((e) => [e.path, e.sha]));
    const record = readHeldRecord(storePath);
    const wanted = new Set(paths);
    const hit = record.filter((h) => wanted.has(h.path));
    const dismissed = readDismissed(storePath).filter((d) => !wanted.has(d.path));
    for (const h of hit) dismissed.push({ path: h.path, sha: entries.get(h.path) ?? null, reason: h.reason });
    writeDismissed(storePath, dismissed);
    writeHeldRecord(storePath, record.filter((h) => !wanted.has(h.path)));
    return hit.map((h) => h.path);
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
/** In the store, so it goes with the workspace: the snapshot whose stopped merge or rebase this side did not take. */
const UNSHARED = 'unshared';
/** In the store: the snapshot whose apply the undo copy was taken before. */
const UNDO_OF = 'undo-of';

function noted(storePath: string, name: string, id: string): boolean {
  const file = join(storePath, name);
  return existsSync(file) && readFileSync(file, 'utf8') === id;
}

async function attempt(path: string, opts: ApplyOptions, which: 'incoming' | 'undo'): Promise<ApplyResult> {
  if (opts.turnRunning?.()) return { status: 'deferred', reason: 'turn-running' };
  const co = await inspectCheckout(path);
  // The staged blobs of this checkout live in its repository, not in the store: reads may borrow them, writes never go there.
  const store: GitCtx = { gitDir: opts.storePath, borrow: [join(co.commonDir, 'objects')] };
  const wantedId = await readRef(store, which === 'incoming' ? REFS.incoming : REFS.undo);
  if (!wantedId) return { status: 'failed', reason: which === 'incoming' ? 'no-incoming' : 'no-undo', detail: 'there is nothing to apply' };
  let incoming = await readSnapshot(store, wantedId);
  const project: GitCtx = { gitDir: co.commonDir };
  const restore = opts.restore === true;

  const missing = restore ? null : await missingCommit(project, store, incoming);
  if (missing) return { status: 'needs-commits', missing };
  // Read from the commit, not taken from the sender's word: it decides what is held.
  const theirTree = !restore && incoming.manifest.head ? await treeOf(project, incoming.manifest.head) : null;

  if (which === 'incoming' && !restore) noteLeftOut(opts.storePath, incoming.manifest.leftOut);
  // This side's own snapshot is taken by the rules the incoming one was: archive's save leaves `.context/` and env files out.
  // A restore has no limits either: the save had none, and a limit that left a file out would fail the check below.
  const limits = restore ? { maxFileBytes: Number.MAX_SAFE_INTEGER, maxSnapshotBytes: Number.MAX_SAFE_INTEGER } : opts.limits;
  const own = await snapshotLocked(co, { storePath: opts.storePath, keepIndex: true, limits, byName: !restore } satisfies TakeOptions);
  if (!own.ok) return { status: 'failed', reason: own.reason, detail: own.detail };
  const mine: Snap = { ...(await readSnapshot(store, own.snapshot.id)), workFull: own.snapshot.workFull, stagedFull: own.snapshot.stagedFull, unmergedFull: own.snapshot.unmergedFull };
  if (opts.ownBranch && incoming.manifest.branch === `refs/heads/${opts.ownBranch}`) incoming = { ...incoming, manifest: { ...incoming.manifest, branch: mine.manifest.branch } };
  try {
    if (which === 'undo' && !opts.force) {
      const post = await readRef(store, REFS.undoPost);
      const after = post ? await readSnapshot(store, post).catch(() => null) : null;
      if (!after || !sameState(after, mine)) {
        return { status: 'failed', reason: 'changed-since-apply', detail: 'files, the index or HEAD changed after the apply: undoing it would discard that work' };
      }
    }
    const baseSnap = await readBase(store);
    // What the peer told us it kept its own version of is not a change of the peer's: read it as it was in the shared snapshot.
    const peerKept = which === 'incoming' && !restore && baseSnap ? readPeerKept(opts.storePath) : [];
    const peerKeptLeft = peerKept.length ? await stillKept(store, incoming, peerKept) : peerKept;
    if (peerKept.length && baseSnap) incoming = await withoutPeerKept(store, incoming, baseSnap, peerKept);
    const hooksDirs = await hookGuardPaths(co);
    const allow: ReadonlySet<string> = opts.hold === false || restore ? ({ has: () => true } as unknown as ReadonlySet<string>) : new Set(opts.allowHeld ?? []);
    const released = new Set(opts.allowHeld ?? []);
    // What an earlier apply held back and that still differs from the shared snapshot stays this side's own, and is no change of its own.
    const dismissed = which === 'incoming' && !restore ? readDismissed(opts.storePath) : [];
    let heldBefore: HeldPath[] = [];
    if (which === 'incoming' && !restore && baseSnap) {
      const differs = new Set((await diffTrees(store, baseSnap.work, mine.work)).map((c) => c.path));
      const differsStaged = new Set((await diffTrees(store, baseSnap.staged, mine.staged)).map((c) => c.path));
      heldBefore = [...readHeldRecord(opts.storePath), ...dismissed.map((d) => ({ path: d.path, reason: d.reason }))].filter((h) => differs.has(h.path) || differsStaged.has(h.path));
    }
    // A path the person has just released is still this side's own until the apply writes it.
    const stillHeld = heldBefore.filter((h) => !released.has(h.path));
    const mineEff = baseSnap ? await withoutHeld(store, mine, baseSnap, heldBefore.map((h) => h.path)) : mine;
    if (which === 'incoming' && !restore) {
      if (incoming.id === mine.id || sameState(incoming, mine)) {
        await setRef(store, REFS.base, incoming.id);
        writeHeldRecord(opts.storePath, []);
        writeSharedHead(opts.storePath, mine.manifest);
        return { status: 'up-to-date', ack: incoming.id, kept: [], headKept: false };
      }
      // A snapshot whose stopped merge or rebase was not taken is never "already up to date", whatever the base says.
      // Nor one whose HEAD was not taken and now can be.
      const again = noted(opts.storePath, UNSHARED, incoming.id) || (await followsHead(project, readSharedHead(opts.storePath), mine, incoming));
      if (!again && baseSnap && incoming.id === baseSnap.id && heldBefore.length === 0 && dismissed.length === 0) {
        return { status: 'up-to-date', ack: incoming.id, kept: [], headKept: !sameHead(mine.manifest, incoming.manifest) };
      }
    }
    if (opts.turnRunning?.()) return { status: 'deferred', reason: 'turn-running' };

    const prefer: Prefer = opts.prefer ?? 'mine';
    const held: HeldItem[] = [];
    const conflicts: ConflictItem[] = [];
    const peer = (opts.peer ?? 'cloud').replace(/[^A-Za-z0-9._-]/g, '-');
    let mode: 'whole' | 'merged' = 'whole';
    let target: Target;
    /** Lines both sides changed, where the merge of two changed sides kept one. */
    let collided: string[] = [];

    const keepTheirCommits = async (blocked?: HeldItem[]): Promise<ApplyResult> => {
      // Commits that change a held file are what keeps HEAD from going there: that is said by name, not as divergence.
      const paths = blocked ?? (theirTree ? await heldByHeadMove(store, await forkTree(project, mine.manifest.head, incoming.manifest.head), theirTree, mine.workFull, [], allow, hooksDirs) : []);
      const branch = incoming.manifest.branch ?? mine.manifest.branch ?? (paths.length ? 'refs/heads/detached' : null);
      if (!branch || !incoming.manifest.head) return { status: 'failed', reason: 'diverged', detail: 'the histories differ and no branch names them' };
      // Compare-and-swap: a name a local commit sits on is never taken, and an existing one only moves forward.
      const { name, old } = await peerBranchFor(project, branch, peer, incoming.manifest.head);
      if (old !== incoming.manifest.head) await updateRef(co, ['-m', 'sideboard mirror', name, incoming.manifest.head, old ?? ZERO]);
      await setRef(store, REFS.theirs, incoming.id);
      const ours = mine.manifest.branch ?? branch;
      return paths.length ? { status: 'held', branch: ours, peerBranch: name, paths } : { status: 'diverged', branch: ours, peerBranch: name };
    };

    if (which === 'undo') {
      target = await wholeTarget(store, incoming, mine, [], true);
    } else if (restore) {
      // The saved work is a change measured from the commit it was saved on; put it on whatever is checked out now.
      // Whole only onto a clean checkout of the same commit; onto anything else (an earlier copy already back) it is a merge.
      if (!incoming.manifest.headTree || (mine.manifest.head === incoming.manifest.head && (await isCleanAtHead(project, mine)))) {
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
      const shared = readSharedHead(opts.storePath);
      const unchanged = !(await headIsOwn(project, shared, mine, incoming)) && (baseSnap ? sameState(baseSnap, mineEff) : await isCleanAtHead(project, mine));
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
        const follow = await followsHead(project, shared, mine, incoming);
        // Moving HEAD, as `git checkout` does: a path this side has not changed from its own HEAD takes the new HEAD's version,
        // whatever the shared snapshot had there (an aborted merge here resets files an earlier apply brought).
        const untouched = follow && mine.manifest.headTree && theirTree ? await unchangedFrom(store, mine.manifest.headTree, mine, theirTree) : [];
        const baseWork = await substitutePaths(store, baseTrees.work, mineEff.work, untouched);
        const w = await mergeTrees(store, baseWork, mineEff.work, incoming.work, allow, prefer, hooksDirs);
        // What the shared snapshot had conflicted was not installed here: the index entry this side kept for it, with nothing of
        // its own staged there, is no change of this side's. Only while HEAD is still the sender's from then: a version this side
        // committed since is its own.
        const ownOpen = new Set(mine.manifest.unmerged.map((u) => u.path));
        const ownStagedChanges = new Set(mine.manifest.headTree ? (await diffTrees(store, mine.manifest.headTree, mine.staged)).map((c) => c.path) : []);
        const notTaken = mine.manifest.op !== null || mine.manifest.head !== baseSnap?.manifest.head
          ? []
          : baseSnap.manifest.unmerged.map((u) => u.path).filter((p) => !ownOpen.has(p) && !ownStagedChanges.has(p));
        const baseStaged = await substitutePaths(store, baseTrees.staged, mineEff.staged, [...notTaken, ...untouched]);
        const s = await mergeTrees(store, baseStaged, mineEff.staged, incoming.staged, allow, prefer, hooksDirs);
        const keepOwn = [...new Set([...w.held, ...s.held, ...stillHeld.map((h) => h.path)])];
        for (const p of keepOwn) if (!held.some((h) => h.path === p)) held.push({ path: p, reason: stillHeld.find((h) => h.path === p)?.reason ?? heldReason(p, hooksDirs) ?? 'link' });
        collided = w.conflicts;
        target = {
          work: await substitutePaths(store, w.tree, mine.work, keepOwn),
          staged: await substitutePaths(store, s.tree, mine.staged, keepOwn),
          unmerged: mine.unmergedFull,
          state: 'keep',
          head: follow && incoming.manifest.head ? { sha: incoming.manifest.head, branch: incoming.manifest.branch } : 'keep',
        };
      }
      // What would replace something this side keeps outside what it mirrors stays as it is.
      let clashes = await incomingClashes(store, co, mine, target, released);
      // A cloud workspace has nobody to release a path, and HEAD cannot follow without it: a file the Mac committed replaces
      // what the cloud ignores there (its own build output). One not committed stays the cloud's.
      if (opts.hold === false && theirTree && clashes.some((c) => c.reason === 'ignored-here')) {
        const committed = new Set((await lsTree(store, theirTree)).map((e) => e.path));
        clashes = clashes.filter((c) => c.reason !== 'ignored-here' || !committed.has(c.path));
      }
      if (clashes.length) {
        const paths = clashes.map((c) => c.path);
        target.work = await substitutePaths(store, target.work, mine.work, paths);
        target.staged = await substitutePaths(store, target.staged, mine.staged, paths);
        for (const c of clashes) if (!held.some((h) => h.path === c.path)) held.push(c);
      }
    }
    if (which === 'incoming' && !restore) {
      // HEAD never goes to a commit whose held file is not on disk: any commit here could then record the old one.
      if (target.head !== 'keep' && theirTree) {
        const blocked = await heldByHeadMove(store, mine.manifest.headTree ?? EMPTY_TREE, theirTree, mine.workFull, held, allow, hooksDirs);
        if (blocked.length) return await keepTheirCommits(blocked);
      }
      // Finishing a stopped merge or rebase commits the index, so with a held file missing from it that records the old one.
      if (target.state !== 'keep' && incoming.manifest.stateFiles.length > 0) {
        const heldAt = new Set(held.map((h) => h.path));
        const differs = new Set((await diffTrees(store, target.staged, incoming.staged)).map((c) => c.path));
        // A conflicted path is in neither staged tree: it is looked for by name.
        const open = new Set(incoming.manifest.unmerged.map((u) => u.path));
        const left = [...heldAt].filter((p) => differs.has(p) || open.has(p)).sort();
        if (left.length) {
          held.push({ path: 'git state', reason: 'git-state', detail: `finishing it here would commit the old version of ${left.join(', ')}` });
          target = { ...target, state: 'keep', head: 'keep', unmerged: [] };
        }
      }
    }
    for (const p of collided) {
      const savedAs = prefer === 'mine' ? await saveCopy(co, store, incoming.work, p, peer) : await saveCopy(co, store, mine.work, p, 'local');
      conflicts.push({ path: p, savedAs });
    }
    // A path held back stays as it is in the index too: a conflict of this side's own at it is not dropped with the other side's.
    if (which === 'incoming' && !restore) {
      const heldAt = new Set(held.map((h) => h.path));
      target.unmerged =
        target.state === 'keep'
          ? mine.unmergedFull
          : [...target.unmerged.filter((u) => !heldAt.has(u.path)), ...mine.unmergedFull.filter((u) => heldAt.has(u.path))];
      // The other side's conflicted entries are not installed when this side's git state stays, and its staged tree lacks
      // them: without this side's own entry, the next commit here would record their deletion.
      if (target.state === 'keep') target.staged = await substitutePaths(store, target.staged, mine.staged, incoming.manifest.unmerged.map((u) => u.path));
    }
    // A held file that this side's disk already has as the new HEAD does (the other side has edited it further) lets HEAD
    // move: its index entry takes the new HEAD's too, unless this side had staged something of its own there.
    if (which === 'incoming' && !restore && target.head !== 'keep' && mine.manifest.headTree && theirTree) {
      const ownStaged = new Set((await diffTrees(store, mine.manifest.headTree, mine.stagedFull)).map((c) => c.path));
      const paths = held.filter((h) => h.reason !== 'git-state' && !ownStaged.has(h.path)).map((h) => h.path);
      target.staged = await substitutePaths(store, target.staged, theirTree, paths);
    }
    // Held items the person has dismissed, and the other side has not changed since, stay this side's own without being listed.
    let kept: KeptItem[] = [];
    if (which === 'incoming' && !restore) {
      const out = await partitionDismissed(store, incoming, mine, held, dismissed);
      kept = out.kept;
      const keep = [...out.held];
      held.length = 0;
      held.push(...keep);
      writeDismissed(opts.storePath, out.stillDismissed);
    }
    const restored = await restoreTokens(store, mine, target);
    if (which === 'undo') await restoreKept(store, incoming, target, mine);
    for (const p of restored.conflicts) conflicts.push({ path: p, savedAs: await saveCopy(co, store, restored.theirs, p, peer) });

    // The previous undo copy is kept until this apply is through, so a failed one does not cost it. The same snapshot
    // applied again keeps the copy from before the first time, or undo would no longer remove what it brought.
    const before = which === 'incoming' ? await readRef(store, REFS.undo) : null;
    const repeat = before !== null && noted(opts.storePath, UNDO_OF, wantedId);
    // Work done since the first time would be lost by going back that far: undo then refuses unless forced.
    let workSince = false;
    if (repeat) {
      const post = await readRef(store, REFS.undoPost);
      const last = post ? await readSnapshot(store, post).catch(() => null) : null;
      workSince = !last || !sameState(last, mine);
    }
    if (which === 'incoming' && !repeat) await keepUndoFull(store, mine, before).then(() => setRef(store, REFS.undo, mine.id));
    const done: InstallResult = await install({
      co,
      store,
      ownWork: mine.workFull,
      ownStaged: mine.stagedFull,
      indexDigest: own.indexDigest,
      index: own.index?.file ?? '',
      target,
    });
    if (!done.ok) {
      if (which === 'incoming' && !repeat) {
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
      return { status: 'applied', mode, changed: done.changed, held: [], conflicts: [], headMoved: done.headMoved, ack: null, kept: [], headKept: false, named: [] };
    }
    // Look again at what was written: a restore that did not produce the saved work is a failure, and its copy stays.
    const after = await snapshotLocked(co, { storePath: opts.storePath, limits, byName: !restore });
    if (restore) {
      if (!after.ok || after.snapshot.work !== target.work || after.snapshot.staged !== target.staged) {
        return { status: 'failed', reason: 'not-restored', detail: 'the saved work did not come back as it was saved' };
      }
      return { status: 'applied', mode, changed: done.changed, held, conflicts, headMoved: false, ack: null, kept: [], headKept: false, named: [] };
    }
    if (which === 'incoming') writeFileSync(join(opts.storePath, UNDO_OF), wantedId);
    if (after.ok && !workSince) await notePost(store, await readRef(store, REFS.undo), after.snapshot);
    else await dropRef(store, REFS.undoPost);
    const headKept = !(after.ok && sameHead(after.snapshot.manifest, incoming.manifest));
    if (!headKept) writeSharedHead(opts.storePath, incoming.manifest);
    if (held.length || conflicts.length) await setRef(store, REFS.theirs, incoming.id);
    else await dropRef(store, REFS.theirs);
    const heldPaths = held.filter((h): h is HeldItem & { reason: HeldPath['reason'] } => h.reason !== 'git-state');
    writeHeldRecord(opts.storePath, heldPaths.map((h) => ({ path: h.path, reason: h.reason })));
    // The shared snapshot moves on whatever is held: held paths are read against it as this side's own, so later
    // edits are no false conflicts. The acknowledgement says which paths were kept, so the sender reads this
    // side's version of them as no change instead of as a delete or a revert.
    // A stopped merge or rebase that was held, or left uninstalled, makes this a snapshot the two sides do not share: no
    // acknowledgement, or handing back would wipe the sender's operation.
    const incomingOp = incoming.manifest.stateFiles.length > 0 || incoming.manifest.unmerged.length > 0;
    const sameOp = JSON.stringify([mine.manifest.op, mine.manifest.stateFiles]) === JSON.stringify([incoming.manifest.op, incoming.manifest.stateFiles]);
    // Held, or left alone because this side kept its own files (a merge of two changed sides installs no git state).
    const gitStateHeld = held.some((h) => h.reason === 'git-state') || (target.state === 'keep' && incomingOp && !sameOp);
    // The shared snapshot moves on regardless: this side has the files, and against an older one they would look like its own
    // edits and overwrite the other side's later work. What was not shared is remembered instead, in the store.
    // The marker is written first and removed last, so a crash between the two cannot leave a repeat to be acknowledged.
    if (gitStateHeld) writeFileSync(join(opts.storePath, UNSHARED), incoming.id);
    await setRef(store, REFS.base, incoming.id);
    if (!gitStateHeld) rmSync(join(opts.storePath, UNSHARED), { force: true });
    if (peerKept.length) writePeerKept(opts.storePath, peerKeptLeft);
    kept = [...kept, ...(await keptItems(store, mine, [...heldPaths.map((h) => h.path), ...restored.own]))];
    return {
      status: 'applied',
      mode,
      changed: done.changed,
      held,
      conflicts,
      headMoved: done.headMoved,
      // A stopped merge or rebase this side did not take is not a state both sides share: handing back as if it were wipes it from the sender.
      ack: gitStateHeld ? null : incoming.id,
      kept,
      headKept,
      named: incoming.manifest.named,
    };
  } finally {
    own.index?.drop();
  }
}
