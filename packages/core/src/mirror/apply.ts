import { mgit, mgitBytes, isSha, type GitCtx } from './git.js';
import { heldReason, isHeldPath, type HeldReason } from './held.js';
import { install, type Target, type InstallResult } from './install.js';
import { inspectCheckout, type Checkout } from './inspect.js';
import { mergeTrees } from './merge.js';
import { readSnapshot, readStateFile } from './read.js';
import { receiveCommits } from './bundle.js';
import { safeWrite } from './safe-write.js';
import { snapshotLocked, type TakeOptions } from './snapshot.js';
import { checkStateFile } from './state-files.js';
import { dropRef, readRef, REFS, setRef, withStore } from './store.js';
import { diffTrees, lsTree, substitutePaths } from './tree-ops.js';
import type { MirrorLimits, NamedItem } from './types.js';

type Snap = Awaited<ReturnType<typeof readSnapshot>>;

export interface HeldItem {
  /** A path, or `git state` for a stopped merge or rebase that was not installed. */
  path: string;
  reason: HeldReason | 'git-state';
  detail?: string;
}

export interface ConflictItem {
  path: string;
  /** Where the other side's version was saved, relative to the checkout; null when it deleted the file. */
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
  /** Names the other side in saved copies and in `<branch>-<peer>`. */
  peer?: string;
  /** Unpushed commits that came with the snapshot. */
  commitBundle?: string | null;
  /** Never applies while a turn runs in this checkout. */
  turnRunning?: () => boolean;
  /** Hold back what runs by itself on this machine (default). Off for a cloud workspace, which has no such files of the Mac's to protect. */
  hold?: boolean;
  /** Held paths the person has released. */
  allowHeld?: string[];
  /** Leave HEAD and the branch where they are (restoring an archive's leftovers). */
  leaveHead?: boolean;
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
    let last: ApplyResult = { status: 'failed', reason: 'retry', detail: 'a file changed while applying' };
    for (let i = 0; i < ATTEMPTS; i++) {
      const r = await guarded(() => attempt(path, opts, 'incoming'));
      if (!(r.status === 'failed' && r.reason === 'changed-meanwhile')) return r;
      last = r;
    }
    return last;
  });
}

/** Put the checkout back to what it was before the last apply. */
export function undoLastApply(path: string, opts: ApplyOptions): Promise<ApplyResult> {
  return withStore(opts.storePath, async () => {
    let last: ApplyResult = { status: 'failed', reason: 'retry', detail: 'a file changed while undoing' };
    for (let i = 0; i < ATTEMPTS; i++) {
      const r = await guarded(() => attempt(path, opts, 'undo'));
      if (!(r.status === 'failed' && r.reason === 'changed-meanwhile')) return r;
      last = r;
    }
    return last;
  });
}

/** An unexpected failure is a result, not a throw: the undo copy is still there. */
async function guarded(run: () => Promise<ApplyResult>): Promise<ApplyResult> {
  try {
    return await run();
  } catch (err) {
    return { status: 'failed', reason: 'error', detail: err instanceof Error ? err.message : String(err) };
  }
}

/** The sender hears the receiver took a snapshot: it is now the last one both sides hold. */
export function acknowledge(storePath: string, snapshotId: string): Promise<boolean> {
  return withStore(storePath, async () => {
    const store: GitCtx = { gitDir: storePath };
    if (!isSha(snapshotId) || !(await readRef(store, snapshotId))) return false;
    await setRef(store, REFS.base, snapshotId);
    return true;
  });
}

async function attempt(path: string, opts: ApplyOptions, which: 'incoming' | 'undo'): Promise<ApplyResult> {
  const store: GitCtx = { gitDir: opts.storePath };
  if (opts.turnRunning?.()) return { status: 'deferred', reason: 'turn-running' };
  const co = await inspectCheckout(path);
  const wantedId = await readRef(store, which === 'incoming' ? REFS.incoming : REFS.undo);
  if (!wantedId) return { status: 'failed', reason: which === 'incoming' ? 'no-incoming' : 'no-undo', detail: 'there is nothing to apply' };
  const incoming = await readSnapshot(store, wantedId);
  const project: GitCtx = { gitDir: co.commonDir };

  const missing = await missingCommit(project, store, incoming);
  if (missing) return { status: 'needs-commits', missing };

  const own = await snapshotLocked(co, { storePath: opts.storePath, keepIndex: true, limits: opts.limits } satisfies TakeOptions);
  if (!own.ok) return { status: 'failed', reason: own.reason, detail: own.detail };
  const mine = await readSnapshot(store, own.snapshot.id);
  const dropIndex = () => own.index?.drop();
  try {
    const base = await readRef(store, REFS.base);
    const baseSnap = base ? await readSnapshot(store, base) : null;
    if (which === 'incoming') {
      if (incoming.id === mine.id || sameState(incoming, mine)) {
        await setRef(store, REFS.base, incoming.id);
        return { status: 'up-to-date', ack: incoming.id };
      }
      if (baseSnap && incoming.id === baseSnap.id) return { status: 'up-to-date', ack: incoming.id };
    }
    if (opts.turnRunning?.()) return { status: 'deferred', reason: 'turn-running' };

    const allow: ReadonlySet<string> = opts.hold === false ? ({ has: () => true } as unknown as ReadonlySet<string>) : new Set(opts.allowHeld ?? []);
    const held: HeldItem[] = [];
    const conflicts: ConflictItem[] = [];
    const peer = (opts.peer ?? 'cloud').replace(/[^A-Za-z0-9._-]/g, '-');
    let mode: 'whole' | 'merged' = 'whole';
    let target: Target;

    if (which === 'undo') {
      target = await wholeTarget(store, incoming, mine, [], true);
    } else {
      const unchanged = baseSnap ? sameState(baseSnap, mine) : await isCleanAtHead(project, mine);
      if (unchanged) {
        const stateIssue = await stateProblem(store, incoming);
        target = await wholeTarget(store, incoming, mine, held, false, allow, stateIssue, opts.leaveHead === true);
      } else {
        // Both changed: the commits first.
        const diverged = await divergence(project, mine.manifest.head, incoming.manifest.head);
        if (diverged && mine.manifest.branch && incoming.manifest.head) {
          const peerBranch = `${mine.manifest.branch}-${peer}`;
          await mgit(project, ['update-ref', peerBranch, incoming.manifest.head], { env: committer() });
          await setRef(store, REFS.theirs, incoming.id);
          return { status: 'diverged', branch: mine.manifest.branch, peerBranch };
        }
        mode = 'merged';
        const baseTrees = baseSnap ?? (await fallbackBase(project, mine, incoming));
        const w = await mergeTrees(store, baseTrees.work, mine.work, incoming.work, allow);
        const s = await mergeTrees(store, baseTrees.staged, mine.staged, incoming.staged, allow);
        for (const p of w.held) held.push({ path: p, reason: heldReason(p) ?? 'runs-by-itself' });
        for (const p of w.conflicts) conflicts.push({ path: p, savedAs: await saveTheirs(co, store, incoming.work, p, peer) });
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

    const keepRef = which === 'incoming' ? REFS.undo : null;
    if (keepRef) await setRef(store, keepRef, mine.id);
    const done: InstallResult = await install({
      co,
      store,
      ownWork: mine.work,
      ownStaged: mine.staged,
      index: own.index?.file ?? '',
      target,
    });
    if (!done.ok) {
      if (keepRef) await dropRef(store, keepRef);
      if (done.reason === 'index-locked') return { status: 'deferred', reason: 'index-locked', detail: done.detail };
      return { status: 'failed', reason: /not uptodate|overwritten|untracked/i.test(done.detail) ? 'changed-meanwhile' : 'blocked', detail: done.detail };
    }
    if (which === 'undo') {
      await dropRef(store, REFS.undo);
      return {
        status: 'applied', mode, changed: done.changed, held: [], conflicts: [], headMoved: done.headMoved,
        ack: null, named: [],
      };
    }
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
    dropIndex();
  }
}

const committer = () => ({
  GIT_COMMITTER_NAME: 'sideboard mirror',
  GIT_COMMITTER_EMAIL: 'mirror@sideboard.invalid',
});

function sameState(a: Snap, b: Snap): boolean {
  return a.work === b.work && a.staged === b.staged && a.manifest.head === b.manifest.head && a.manifest.branch === b.manifest.branch;
}

async function isCleanAtHead(project: GitCtx, mine: Snap): Promise<boolean> {
  if (!mine.manifest.head) return false;
  const tree = (await mgit(project, ['rev-parse', `${mine.manifest.head}^{tree}`])).stdout.trim();
  return mine.work === tree && mine.staged === tree && !mine.manifest.op;
}

const TIP_FILES = /^(MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|REBASE_HEAD|rebase-merge\/(onto|orig-head|stopped-sha))$/;

/** A commit the snapshot points at that this repository lacks: the unpushed commits have not all arrived. */
async function missingCommit(project: GitCtx, store: GitCtx, s: Snap): Promise<string | null> {
  const wanted = new Set<string>();
  if (s.manifest.head) wanted.add(s.manifest.head);
  for (const name of s.manifest.stateFiles.filter((n) => TIP_FILES.test(n))) {
    const bytes = await readStateFile(store, s.metaCommit, name);
    for (const line of (bytes?.toString('utf8') ?? '').split('\n')) if (isSha(line.trim())) wanted.add(line.trim());
  }
  for (const sha of wanted) {
    const r = await mgit(project, ['cat-file', '-e', `${sha}^{commit}`], { reject: false });
    if (r.exitCode !== 0) return sha;
  }
  return null;
}

async function isAncestor(project: GitCtx, a: string | null, b: string): Promise<boolean> {
  if (!a) return true;
  return (await mgit(project, ['merge-base', '--is-ancestor', a, b], { reject: false })).exitCode === 0;
}

/** Both sides committed from different points. */
async function divergence(project: GitCtx, mine: string | null, theirs: string | null): Promise<boolean> {
  if (!mine || !theirs || mine === theirs) return false;
  if (await isAncestor(project, mine, theirs)) return false;
  if (await isAncestor(project, theirs, mine)) return false;
  return true;
}

async function fallbackBase(project: GitCtx, mine: Snap, theirs: Snap): Promise<{ work: string; staged: string }> {
    let tree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
  if (mine.manifest.head && theirs.manifest.head) {
    const mb = await mgit(project, ['merge-base', mine.manifest.head, theirs.manifest.head], { reject: false });
    if (mb.exitCode === 0 && mb.stdout.trim()) tree = (await mgit(project, ['rev-parse', `${mb.stdout.trim()}^{tree}`])).stdout.trim();
  }
  return { work: tree, staged: tree };
}

/** `null` when the carried git state may be installed; otherwise why not. */
async function stateProblem(store: GitCtx, s: Snap): Promise<string | null> {
  for (const name of s.manifest.stateFiles) {
    const bytes = await readStateFile(store, s.metaCommit, name);
    if (!bytes) return `${name} is missing from the snapshot`;
    const problem = checkStateFile(name, bytes);
    if (problem) return problem;
  }
  return null;
}

/** The whole snapshot, except what is held back. */
async function wholeTarget(
  store: GitCtx,
  s: Snap,
  mine: Snap,
  held: HeldItem[],
  trusted: boolean,
  allow: ReadonlySet<string> = new Set(),
  stateIssue: string | null = null,
  leaveHead = false,
): Promise<Target> {
  let work = s.work;
  let staged = s.staged;
  if (!trusted) {
    const heldWork = (await diffTrees(store, mine.work, s.work)).map((c) => c.path).filter((p) => isHeldPath(p) && !allow.has(p));
    const heldStaged = (await diffTrees(store, mine.staged, s.staged)).map((c) => c.path).filter((p) => isHeldPath(p) && !allow.has(p));
    work = await substitutePaths(store, s.work, mine.work, heldWork);
    staged = await substitutePaths(store, s.staged, mine.staged, heldStaged);
    for (const p of new Set([...heldWork, ...heldStaged])) held.push({ path: p, reason: heldReason(p) ?? 'runs-by-itself' });
  }
  if (stateIssue) {
    held.push({ path: 'git state', reason: 'git-state', detail: stateIssue });
    return { work, staged, unmerged: [], state: 'keep', head: 'keep' };
  }
  const files = new Map<string, Buffer>();
  for (const name of s.manifest.stateFiles) {
    const bytes = await readStateFile(store, s.metaCommit, name);
    if (bytes) files.set(name, bytes);
  }
  return {
    work,
    staged,
    unmerged: s.manifest.unmerged,
    state: files,
    head: s.manifest.head && !leaveHead ? { sha: s.manifest.head, branch: s.manifest.branch } : 'keep',
  };
}

/** The other side's version of a conflicted file, saved where it cannot be mistaken for the real one. */
async function saveTheirs(co: Checkout, store: GitCtx, theirsWork: string, path: string, peer: string): Promise<string | null> {
  const entry = (await lsTree(store, theirsWork)).find((e) => e.path === path);
  if (!entry || entry.mode === '160000') return null;
  const buf = await mgitBytes(store, ['cat-file', 'blob', entry.sha]);
  const rel = `.context/mirror/${peer}/${path}`;
  return safeWrite(co.path, rel, buf) ? rel : null;
}

