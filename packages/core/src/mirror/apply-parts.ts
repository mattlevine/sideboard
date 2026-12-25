import { mgit, mgitBytes, isSha, type GitCtx } from './git.js';
import { heldAmong } from './held.js';
import type { Checkout } from './inspect.js';
import type { Target } from './install.js';
import { readStateFile, type readSnapshot } from './read.js';
import { safeWrite } from './safe-write.js';
import { checkStateFile } from './state-files.js';
import { diffTrees, EMPTY_TREE, lsTree, substitutePaths } from './tree-ops.js';
import type { HeldItem } from './apply.js';

export type Snap = Awaited<ReturnType<typeof readSnapshot>>;

export function sameState(a: Snap, b: Snap): boolean {
  return a.work === b.work && a.staged === b.staged && a.manifest.head === b.manifest.head && a.manifest.branch === b.manifest.branch;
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

/** The snapshot names a branch this checkout is not on, and moving to it would take a branch from somewhere else. */
export async function branchConflict(project: GitCtx, co: Checkout, incoming: Snap): Promise<boolean> {
  const branch = incoming.manifest.branch;
  const head = incoming.manifest.head;
  if (!branch || !head || co.branch === branch) return false;
  const list = (await mgit(project, ['worktree', 'list', '--porcelain'], { reject: false })).stdout;
  if (list.split('\n').some((l) => l.trim() === `branch ${branch}`)) return true;
  const local = (await mgit(project, ['rev-parse', '--verify', '-q', branch], { reject: false })).stdout.trim();
  return Boolean(local) && !(await isAncestor(project, local, head));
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
): Promise<Target> {
  let work = s.work;
  let staged = s.staged;
  if (!trusted) {
    const heldWork = await heldAmong(store, await diffTrees(store, mine.work, s.work), allow);
    const heldStaged = await heldAmong(store, await diffTrees(store, mine.staged, s.staged), allow);
    work = await substitutePaths(store, s.work, mine.work, heldWork.map((h) => h.path));
    staged = await substitutePaths(store, s.staged, mine.staged, heldStaged.map((h) => h.path));
    const seen = new Set<string>();
    for (const h of [...heldWork, ...heldStaged]) {
      if (!seen.has(h.path)) held.push(h);
      seen.add(h.path);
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
    unmerged: s.manifest.unmerged,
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
