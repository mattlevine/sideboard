import { mgit, mgitBytes, isSha, type GitCtx } from './git.js';
import { writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { heldAmong, heldReason, type HeldPath } from './held.js';
import { envLines, scrubEnvText, withTokensBack } from './env-scrub.js';
import { mergeTrees } from './merge.js';
import type { Checkout } from './inspect.js';
import type { Target } from './install.js';
import { readStateFile, type readSnapshot } from './read.js';
import { safeWrite } from './safe-write.js';
import { REFS, setRef } from './store.js';
import { checkStateFile } from './state-files.js';
import { diffTrees, EMPTY_TREE, lsTree, setIndexEntries, substitutePaths, withTempIndex } from './tree-ops.js';
import { foldName } from './safe-write.js';
import type { HeldItem } from './apply.js';

export type Snap = Awaited<ReturnType<typeof readSnapshot>>;

export function sameState(a: Snap, b: Snap): boolean {
  // A stopped merge or rebase is part of the state: the same files with and without one are not the same.
  const op = (s: Snap) => JSON.stringify([s.manifest.op, s.manifest.stateFiles, s.manifest.unmerged.map((u) => [u.stage, u.path])]);
  return (
    a.work === b.work && a.staged === b.staged && a.manifest.head === b.manifest.head && a.manifest.branch === b.manifest.branch && op(a) === op(b)
  );
}

export async function isCleanAtHead(project: GitCtx, mine: Snap): Promise<boolean> {
  if (!mine.manifest.head) return false;
  const tree = (await mgit(project, ['rev-parse', `${mine.manifest.head}^{tree}`])).stdout.trim();
  return mine.work === tree && mine.staged === tree && !mine.manifest.op;
}

const TIP_FILES = /^(MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|REBASE_HEAD|rebase-merge\/(onto|orig-head|stopped-sha))$/;

/** A commit the snapshot points at that this repository lacks: the unpushed commits have not all arrived. */
export async function missingCommit(project: GitCtx, store: GitCtx, s: Snap): Promise<string | null> {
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

export async function isAncestor(project: GitCtx, a: string | null, b: string): Promise<boolean> {
  if (!a) return true;
  return (await mgit(project, ['merge-base', '--is-ancestor', a, b], { reject: false })).exitCode === 0;
}

/** Both sides committed from different points. */
export async function divergence(project: GitCtx, mine: string | null, theirs: string | null): Promise<boolean> {
  if (!mine || !theirs || mine === theirs) return false;
  if (await isAncestor(project, mine, theirs)) return false;
  if (await isAncestor(project, theirs, mine)) return false;
  return true;
}

const foldRef = (ref: string) => ref.split('/').map(foldName).join('/');

/**
 * The snapshot names a branch this checkout is not on, and moving to it would take a branch from somewhere else:
 * one another worktree holds, one that would have to move backwards, or one that is the same file as a local
 * branch on a disk that ignores case (`Main` and `main`).
 */
export async function branchConflict(project: GitCtx, co: Checkout, incoming: Snap): Promise<boolean> {
  const branch = incoming.manifest.branch;
  const head = incoming.manifest.head;
  if (!branch || !head || co.branch === branch) return false;
  const folded = foldRef(branch);
  const list = (await mgit(project, ['worktree', 'list', '--porcelain'], { reject: false })).stdout;
  if (list.split('\n').some((l) => l.startsWith('branch ') && foldRef(l.slice(7).trim()) === folded)) return true;
  const refs = (await mgit(project, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'], { reject: false })).stdout
    .split('\n')
    .map((l) => l.trim().split(' '))
    .filter((p) => p[0]);
  if (co.branch && foldRef(co.branch) === folded) return true;
  for (const [name, sha] of refs) {
    if (foldRef(name ?? '') !== folded) continue;
    if (name !== branch) return true;
    if (!(await isAncestor(project, sha ?? null, head))) return true;
  }
  return false;
}

/**
 * Where the other side's commits go when they cannot take this side's branch: `<branch>-<peer>`, or the first
 * `<branch>-<peer>-2`, `-3` … that is free or that only moves forward. Never a name that a local commit sits on.
 */
export async function peerBranchFor(project: GitCtx, base: string, peer: string, head: string): Promise<{ name: string; old: string | null }> {
  const refs = new Map(
    (await mgit(project, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'], { reject: false })).stdout
      .split('\n')
      .map((l) => l.trim().split(' '))
      .filter((p) => p[0])
      .map((p) => [foldRef(p[0] ?? ''), { name: p[0] ?? '', sha: p[1] ?? '' }] as const),
  );
  // A branch some worktree has checked out is never moved from under it.
  const held = new Set(
    (await mgit(project, ['worktree', 'list', '--porcelain'], { reject: false })).stdout
      .split('\n')
      .filter((l) => l.startsWith('branch '))
      .map((l) => foldRef(l.slice(7).trim())),
  );
  for (let i = 1; i < 100; i++) {
    const name = i === 1 ? `${base}-${peer}` : `${base}-${peer}-${i}`;
    if (held.has(foldRef(name))) continue;
    const have = refs.get(foldRef(name));
    if (!have) return { name, old: null };
    if (have.name === name && (have.sha === head || (await isAncestor(project, have.sha, head)))) return { name, old: have.sha };
  }
  throw new Error('no free name for the other side’s branch');
}

/** What a merge of two changed sides is measured from when no snapshot was ever shared. */
export async function fallbackBase(project: GitCtx, mine: Snap, theirs: Snap): Promise<{ work: string; staged: string }> {
  let tree = EMPTY_TREE;
  if (mine.manifest.head && theirs.manifest.head) {
    const mb = await mgit(project, ['merge-base', mine.manifest.head, theirs.manifest.head], { reject: false });
    if (mb.exitCode === 0 && mb.stdout.trim()) tree = (await mgit(project, ['rev-parse', `${mb.stdout.trim()}^{tree}`])).stdout.trim();
  }
  return { work: tree, staged: tree };
}

/** `null` when the carried git state may be installed; otherwise why not. */
export async function stateProblem(store: GitCtx, s: Snap): Promise<string | null> {
  for (const name of s.manifest.stateFiles) {
    const bytes = await readStateFile(store, s.metaCommit, name);
    if (!bytes) return `${name} is missing from the snapshot`;
    const problem = checkStateFile(name, bytes);
    if (problem) return problem;
  }
  return null;
}

/** The whole snapshot, except what is held back. */
export async function wholeTarget(
  store: GitCtx,
  s: Snap,
  mine: Snap,
  held: HeldItem[],
  trusted: boolean,
  allow: ReadonlySet<string> = new Set(),
  stateIssue: string | null = null,
  leaveHead = false,
  hooksDirs: readonly string[] = [],
): Promise<Target> {
  let work = s.work;
  let staged = s.staged;
  const unmerged = s.manifest.unmerged;
  if (!trusted) {
    const heldWork = await heldAmong(store, await diffTrees(store, mine.work, s.work), allow, s.work, hooksDirs);
    const heldStaged = await heldAmong(store, await diffTrees(store, mine.staged, s.staged), allow, s.staged, hooksDirs);
    work = await substitutePaths(store, s.work, mine.work, heldWork.map((h) => h.path));
    staged = await substitutePaths(store, s.staged, mine.staged, heldStaged.map((h) => h.path));
    const seen = new Set<string>();
    for (const h of [...heldWork, ...heldStaged]) {
      if (!seen.has(h.path)) held.push(h);
      seen.add(h.path);
    }
    // A conflicted entry is a path the other side wrote too, even where neither tree shows it. The apply drops it.
    for (const u of unmerged) {
      const reason = allow.has(u.path) ? null : heldReason(u.path, hooksDirs);
      if (reason && !seen.has(u.path)) held.push({ path: u.path, reason });
      if (reason) seen.add(u.path);
    }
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
    unmerged,
    state: files,
    head: s.manifest.head && !leaveHead ? { sha: s.manifest.head, branch: s.manifest.branch } : 'keep',
  };
}

/**
 * The version of a conflicted path that did not stay, saved where it cannot be
 * mistaken for the real one. A directory that took a file's place is saved
 * file by file. Returns where it went, or null when nothing was saved.
 */
export async function saveCopy(co: Checkout, store: GitCtx, tree: string, path: string, label: string): Promise<string | null> {
  const entries = (await lsTree(store, tree)).filter((e) => (e.path === path || e.path.startsWith(`${path}/`)) && e.mode !== '160000');
  let saved: string | null = null;
  for (const e of entries) {
    const rel = `.context/mirror/${label}/${e.path}`;
    if (safeWrite(co.path, rel, await mgitBytes(store, ['cat-file', 'blob', e.sha]))) saved ??= entries.length === 1 ? rel : `.context/mirror/${label}/${path}`;
  }
  return saved;
}

/**
 * Token lines this side left out of an env file when it took its own snapshot are still in the file on disk (and
 * in the index). An apply works from the sent form, so what it writes must carry them back: untouched where the
 * target did not change the file, and appended to the other side's version where it did. Done for the on-disk
 * tree and the staged one.
 */
export async function restoreTokens(store: GitCtx, mine: Snap, target: Target): Promise<Restored> {
  // Kept back whole (§25.9): the other side never saw this side's version, so no line of it can be taken from theirs.
  const whole = new Set(mine.manifest.named.flatMap((n) => (n.kind === 'not-carried' ? [n.name] : [])));
  const theirs = target.work;
  const work = await restoreIn(store, mine.work, mine.workFull, target.work, whole);
  const staged = await restoreIn(store, mine.staged, mine.stagedFull, target.staged, whole);
  target.work = work.tree;
  target.staged = staged.tree;
  // A conflicted env file that is not committed was not sent either: its entries stay in the index.
  const sent = new Set(mine.manifest.unmerged.map((u) => u.path));
  const taken = new Set(target.unmerged.map((u) => u.path));
  target.unmerged = [...target.unmerged, ...mine.unmergedFull.filter((u) => !sent.has(u.path) && !taken.has(u.path))];
  const own = [...new Set([...work.merged, ...staged.merged])];
  return { own, conflicts: [...new Set([...work.conflicts, ...staged.conflicts])], theirs };
}

export interface Restored {
  /** Paths whose content here was brought together with the other side's: this side's own version. */
  own: string[];
  /** Those where both changed the same lines, or the other side deleted the file: this side's stayed. */
  conflicts: string[];
  /** The on-disk tree as it was before anything was put back: the other side's versions. */
  theirs: string;
}

async function restoreIn(store: GitCtx, sent: string, full: string, target: string, whole: ReadonlySet<string>): Promise<{ tree: string; merged: string[]; conflicts: string[] }> {
  const left = await diffTrees(store, sent, full);
  const merged: string[] = [];
  if (left.length === 0) return { tree: target, merged, conflicts: [] };
  const targetEntries = new Map((await lsTree(store, target)).map((e) => [e.path, e]));
  const set: { path: string; entry: { mode: string; sha: string } }[] = [];
  for (const c of left) {
    if (!c.b) continue;
    const got = targetEntries.get(c.path);
    // A staged env file that is not committed was not sent at all: it stays staged.
    if (!c.a) {
      if (!got) set.push({ path: c.path, entry: { mode: c.b.mode, sha: c.b.sha } });
      continue;
    }
    if (got?.sha === c.a.sha) {
      set.push({ path: c.path, entry: { mode: c.b.mode, sha: c.b.sha } });
      continue;
    }
    // Deleted over there, or changed and never seen whole: merged below, so this side's lines are not lost.
    if (!got || whole.has(c.path)) {
      merged.push(c.path);
      continue;
    }
    const fullText = (await mgit(store, ['cat-file', 'blob', c.b.sha])).stdout;
    const text = (await mgit(store, ['cat-file', 'blob', got.sha])).stdout;
    // Only the lines that were left out go back: those the committed version has were never left out.
    const dropped = scrubEnvText(fullText, envLines(text)).droppedLines;
    const sha = (await mgit(store, ['hash-object', '-w', '--stdin', '--no-filters'], { input: withTokensBack(text, dropped) })).stdout.trim();
    set.push({ path: c.path, entry: { mode: got.mode, sha } });
  }
  let tree = set.length
    ? await withTempIndex(store, async (t) => {
        await mgit(t, ['read-tree', target]);
        await setIndexEntries(t, set);
        return (await mgit(t, ['write-tree'])).stdout.trim();
      })
    : target;
  if (merged.length === 0) return { tree, merged, conflicts: [] };
  // What was sent is the base; this side's whole file and the other side's version are the two changes to it.
  const mineWhole = await substitutePaths(store, sent, full, merged);
  const both = await mergeTrees(store, sent, mineWhole, tree, EVERY_PATH, 'mine');
  tree = await substitutePaths(store, tree, both.tree, merged);
  return { tree, merged, conflicts: both.conflicts.filter((p) => merged.includes(p)) };
}

/** Nothing is held here: what reaches this merge was already let through. */
const EVERY_PATH = { has: () => true } as unknown as ReadonlySet<string>;

/** In the store, beside an undo copy: the checkout as it was on disk and in the index, with what is never sent. */
const UNDO_FULL = 'refs/mirror/undo-full';

/** Keep them for the apply about to run; `previous` is the undo copy that stays if it does not go through. */
export async function keepUndoFull(store: GitCtx, mine: Snap, previous: string | null): Promise<void> {
  const refs = (await mgit(store, ['for-each-ref', '--format=%(refname)', UNDO_FULL], { reject: false })).stdout.split('\n').filter(Boolean);
  for (const ref of refs) if (!previous || !ref.startsWith(`${UNDO_FULL}/${previous}/`)) await mgit(store, ['update-ref', '-d', ref], { reject: false });
  await mgit(store, ['update-ref', `${UNDO_FULL}/${mine.id}/work`, mine.workFull]);
  await mgit(store, ['update-ref', `${UNDO_FULL}/${mine.id}/staged`, mine.stagedFull]);
}

/** After an apply: the checkout as it left it, beside its undo copy, and the snapshot of it that undo checks against. */
export async function notePost(store: GitCtx, undoId: string | null, after: { id: string; workFull: string; stagedFull: string }): Promise<void> {
  await setRef(store, REFS.undoPost, after.id);
  if (!undoId) return;
  await mgit(store, ['update-ref', `${UNDO_FULL}/${undoId}/post-work`, after.workFull]);
  await mgit(store, ['update-ref', `${UNDO_FULL}/${undoId}/post-staged`, after.stagedFull]);
}

const fullRef = async (store: GitCtx, ref: string) => (await mgit(store, ['rev-parse', '--verify', '-q', `${ref}^{tree}`], { reject: false })).stdout.trim();

/**
 * Undo only. A snapshot holds the sent form: a file with a private key in it is HEAD's version there, and merging
 * this side's lines back over it would keep what the apply brought. So where the two differed before the apply, the
 * file goes back exactly as it was on disk, unless the person changed it after the apply: then it stays as it is now.
 */
export async function restoreKept(store: GitCtx, before: Snap, target: Target, now: Snap): Promise<void> {
  for (const side of ['work', 'staged'] as const) {
    const full = await fullRef(store, `${UNDO_FULL}/${before.id}/${side}`);
    if (!full) continue;
    let paths = (await diffTrees(store, before[side], full)).map((c) => c.path);
    const post = await fullRef(store, `${UNDO_FULL}/${before.id}/post-${side}`);
    if (post) {
      const current = side === 'work' ? now.workFull : now.stagedFull;
      const since = new Set((await diffTrees(store, post, current)).map((c) => c.path));
      const later = paths.filter((p) => since.has(p));
      paths = paths.filter((p) => !since.has(p));
      target[side] = await substitutePaths(store, target[side], current, later);
    }
    target[side] = await substitutePaths(store, target[side], full, paths);
  }
}

/** Paths that differ between two HEAD trees and that this side has as its own HEAD does, on disk and in the index. */
export async function unchangedFrom(store: GitCtx, headTree: string, mine: Snap, otherHeadTree: string): Promise<string[]> {
  const own = new Set([...(await diffTrees(store, headTree, mine.work)), ...(await diffTrees(store, headTree, mine.staged))].map((c) => c.path));
  return (await diffTrees(store, headTree, otherHeadTree)).map((c) => c.path).filter((p) => !own.has(p));
}

/**
 * Held files that moving HEAD from one tree to the other would leave behind: changed between the two, not on disk as
 * the new one has them, and either held by this apply already or held by rule. With HEAD there and the old file on
 * disk, `git add -A` would commit the old one over the other side's change.
 */
export async function heldByHeadMove(
  store: GitCtx,
  from: string,
  to: string,
  disk: string,
  held: HeldItem[],
  allow: ReadonlySet<string>,
  hooksDirs: readonly string[],
): Promise<HeldItem[]> {
  const differs = new Set((await diffTrees(store, to, disk)).map((c) => c.path));
  const unwritten = (await diffTrees(store, from, to)).filter((c) => differs.has(c.path));
  const paths = new Set(unwritten.map((c) => c.path));
  const out = new Map<string, HeldItem>();
  for (const h of held) if (h.reason !== 'git-state' && paths.has(h.path)) out.set(h.path, h);
  for (const h of await heldAmong(store, unwritten, allow, to, hooksDirs)) if (!out.has(h.path)) out.set(h.path, h);
  return [...out.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** The tree the two histories part from: what the other side's commits are measured against. */
export async function forkTree(project: GitCtx, mine: string | null, theirs: string | null): Promise<string> {
  if (!mine || !theirs) return EMPTY_TREE;
  const base = (await mgit(project, ['merge-base', mine, theirs], { reject: false })).stdout.trim();
  return base ? treeOf(project, base) : EMPTY_TREE;
}

export const treeOf = async (project: GitCtx, commit: string): Promise<string> => (await mgit(project, ['rev-parse', `${commit}^{tree}`])).stdout.trim();

/** Paths held back by an earlier apply that still differ from the shared snapshot: they stay this side's own. */
export function readHeldRecord(storePath: string): HeldPath[] {
  try {
    const raw = JSON.parse(readFileSync(join(storePath, 'held.json'), 'utf8')) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter((h): h is HeldPath => typeof h?.path === 'string' && typeof h?.reason === 'string');
  } catch {
    return [];
  }
}

export function writeHeldRecord(storePath: string, held: Iterable<HeldPath>): void {
  const byPath = new Map<string, HeldPath>();
  for (const h of held) byPath.set(h.path, h);
  const file = join(storePath, 'held.json');
  if (byPath.size === 0) {
    if (existsSync(file)) rmSync(file, { force: true });
    return;
  }
  writeFileSync(file, JSON.stringify([...byPath.values()].sort((a, b) => a.path.localeCompare(b.path))));
}

/** `mine` with the held paths read as they are in the shared snapshot, so holding them is not a change of this side's. */
export async function withoutHeld(store: GitCtx, mine: Snap, base: Snap, held: string[]): Promise<Snap> {
  if (held.length === 0) return mine;
  return {
    ...mine,
    work: await substitutePaths(store, mine.work, base.work, held),
    staged: await substitutePaths(store, mine.staged, base.staged, held),
  };
}

export type { HeldPath };

/** A path one side kept its own version of, with the (sent-form) blob that version is. */
export interface KeptItem {
  path: string;
  mine: string | null;
}

async function entryShas(store: GitCtx, tree: string, paths: Set<string>): Promise<Map<string, string>> {
  if (paths.size === 0) return new Map();
  return new Map((await lsTree(store, tree)).filter((e) => paths.has(e.path)).map((e) => [e.path, e.sha]));
}

export async function keptItems(store: GitCtx, mine: Snap, paths: string[]): Promise<KeptItem[]> {
  const set = new Set(paths);
  const have = await entryShas(store, mine.work, set);
  return [...set].sort().map((path) => ({ path, mine: have.get(path) ?? null }));
}

function readJson<T>(storePath: string, name: string, ok: (x: unknown) => x is T): T[] {
  try {
    const raw = JSON.parse(readFileSync(join(storePath, name), 'utf8')) as unknown;
    return Array.isArray(raw) ? raw.filter(ok) : [];
  } catch {
    return [];
  }
}

function writeJson(storePath: string, name: string, list: unknown[]): void {
  const file = join(storePath, name);
  if (list.length === 0) {
    if (existsSync(file)) rmSync(file, { force: true });
    return;
  }
  writeFileSync(file, JSON.stringify(list));
}

const isKept = (x: unknown): x is KeptItem => typeof (x as KeptItem)?.path === 'string' && (typeof (x as KeptItem).mine === 'string' || (x as KeptItem).mine === null);

/** On the sender: the paths the receiver said it kept, as the receiver's own versions then were. */
export const readPeerKept = (storePath: string): KeptItem[] => readJson(storePath, 'peer-kept.json', isKept);
export const writePeerKept = (storePath: string, kept: KeptItem[]): void => writeJson(storePath, 'peer-kept.json', kept);

/**
 * The incoming snapshot with the receiver's kept paths read as they were in the shared snapshot, wherever the
 * receiver still has the version it said it kept. If it has changed such a path since, that is its change and stands.
 */
export async function withoutPeerKept(store: GitCtx, incoming: Snap, base: Snap, kept: KeptItem[]): Promise<Snap> {
  if (kept.length === 0) return incoming;
  const have = await entryShas(store, incoming.work, new Set(kept.map((k) => k.path)));
  const same = kept.filter((k) => (have.get(k.path) ?? null) === k.mine).map((k) => k.path);
  if (same.length === 0) return incoming;
  return { ...incoming, work: await substitutePaths(store, incoming.work, base.work, same), staged: await substitutePaths(store, incoming.staged, base.staged, same) };
}

/** The kept paths whose version the peer still has: one it has changed since is its own change, and no longer kept. */
export async function stillKept(store: GitCtx, incoming: Snap, kept: KeptItem[]): Promise<KeptItem[]> {
  if (kept.length === 0) return kept;
  const have = await entryShas(store, incoming.work, new Set(kept.map((k) => k.path)));
  return kept.filter((k) => (have.get(k.path) ?? null) === k.mine);
}

/** On the receiver: held paths the person dismissed, as the other side's version was when they did. */
export interface Dismissed {
  path: string;
  sha: string | null;
  reason: HeldPath['reason'];
}
const isDismissed = (x: unknown): x is Dismissed => typeof (x as Dismissed)?.path === 'string' && typeof (x as Dismissed).reason === 'string' && (typeof (x as Dismissed).sha === 'string' || (x as Dismissed).sha === null);
export const readDismissed = (storePath: string): Dismissed[] => readJson(storePath, 'dismissed.json', isDismissed);
export const writeDismissed = (storePath: string, list: Dismissed[]): void => writeJson(storePath, 'dismissed.json', list);

/** Held items whose incoming version is the one the person dismissed are kept silently; the rest stay held. */
export async function partitionDismissed<H extends { path: string }>(
  store: GitCtx,
  incoming: Snap,
  mine: Snap,
  held: H[],
  dismissed: Dismissed[],
): Promise<{ held: H[]; kept: KeptItem[]; stillDismissed: Dismissed[] }> {
  if (dismissed.length === 0) return { held, kept: [], stillDismissed: [] };
  const have = await entryShas(store, incoming.work, new Set(dismissed.map((d) => d.path)));
  const active = new Set(dismissed.filter((d) => (have.get(d.path) ?? null) === d.sha).map((d) => d.path));
  const silent = held.filter((h) => active.has(h.path));
  return {
    held: held.filter((h) => !active.has(h.path)),
    kept: await keptItems(store, mine, silent.map((h) => h.path)),
    stillDismissed: dismissed.filter((d) => active.has(d.path)),
  };
}
