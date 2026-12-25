import { copyFileSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { mgit, MIRROR_IDENTITY, type GitCtx } from './git.js';
import { inspectCheckout, type Checkout } from './inspect.js';
import { takeIndexLock } from './lock.js';
import { safeWrite, unsafeTreePath } from './safe-write.js';
import { CARRIED_STATE_FILES } from './state-files.js';
import { diffTrees, setIndexEntries } from './tree-ops.js';
import type { UnmergedEntry } from './types.js';

/**
 * Write a target state into a checkout: the files, the index, the stopped
 * operation, and where HEAD points. Only paths that differ are written, and
 * what goes into the repository is what `git add` or a fetch would write
 * (docs/system/self-hosted-cloud.md §25.1, "How R1 holds when one is applied"):
 * the blobs the index needs, and commits that were really made. Never a
 * snapshot commit, and never a ref for one.
 */

export interface Target {
  work: string;
  staged: string;
  unmerged: UnmergedEntry[];
  /** Git state files to install, replacing the carried ones; `keep` leaves this checkout's own. */
  state: Map<string, Buffer> | 'keep';
  head: { sha: string; branch: string | null } | 'keep';
}

export interface InstallInput {
  co: Checkout;
  store: GitCtx;
  ownWork: string;
  ownStaged: string;
  /** Digest of the real index as the snapshot saw it: another `git add` or commit since means the snapshot is stale. */
  indexDigest: string;
  /** The temp index of the on-disk tree that the snapshot kept. */
  index: string;
  target: Target;
}

export type InstallResult =
  | { ok: true; changed: string[]; headMoved: boolean }
  | { ok: false; reason: 'index-locked' | 'blocked' | 'changed'; detail: string };

const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
const COMMITTER = { GIT_COMMITTER_NAME: MIRROR_IDENTITY.GIT_COMMITTER_NAME, GIT_COMMITTER_EMAIL: MIRROR_IDENTITY.GIT_COMMITTER_EMAIL };

export function indexDigest(gitDir: string): string {
  const path = join(gitDir, 'index');
  return existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : '';
}

/** Run `git update-ref` (or a dry run of it) without any hook of the repository. */
export async function updateRef(co: Checkout, args: string[]): Promise<void> {
  await mgit({ gitDir: '' }, [...NO_HOOKS, 'update-ref', ...args], { cwd: co.path, env: COMMITTER });
}

/**
 * Would this ref update go through? Locks it and checks the old value and any
 * directory/file clash, then abandons the transaction: so a failure shows
 * before a single file is written.
 */
export async function refUpdateWouldWork(co: Checkout, ref: string, sha: string, old: string | null): Promise<string | null> {
  const input = `start\nupdate ${ref} ${sha} ${old ?? '0'.repeat(40)}\nprepare\nabort\n`;
  const r = await mgit({ gitDir: '' }, [...NO_HOOKS, 'update-ref', '--stdin'], { cwd: co.path, input, reject: false, env: COMMITTER });
  return r.exitCode === 0 ? null : r.stderr.trim() || 'the branch cannot be updated';
}

export async function install(inp: InstallInput): Promise<InstallResult> {
  const { co, store, target } = inp;
  const incoming = [...(await diffTrees(store, inp.ownWork, target.work)), ...(await diffTrees(store, inp.ownStaged, target.staged))];
  const bad = incoming.find((c) => unsafeTreePath(c.path));
  if (bad) return { ok: false, reason: 'blocked', detail: `the snapshot names a path that must not be written: ${JSON.stringify(bad.path)}` };
  const badLink = target.unmerged.find((u) => unsafeTreePath(u.path));
  if (badLink) return { ok: false, reason: 'blocked', detail: `the snapshot names a path that must not be written: ${JSON.stringify(badLink.path)}` };
  const lockPath = join(co.gitDir, 'index.lock');
  // The lock says whose it is: one left by a crashed apply is removed by the next run instead of blocking git for good.
  if (!takeIndexLock(co.gitDir)) return { ok: false, reason: 'index-locked', detail: 'git is using the index right now' };
  let installed = false;
  try {
    // Under the lock, nothing may have changed since the snapshot: a `git add` or a commit in the gap is not lost.
    if (indexDigest(co.gitDir) !== inp.indexDigest) return { ok: false, reason: 'changed', detail: 'the index changed since the snapshot' };
    const now = await inspectCheckout(co.path);
    if (now.head !== co.head || now.branch !== co.branch) return { ok: false, reason: 'changed', detail: 'HEAD moved since the snapshot' };
    const refProblem = await preflightRefs(co, target);
    if (refProblem) return { ok: false, reason: 'blocked', detail: refProblem };
    await giveBlobs(inp);
    const wt: GitCtx = { ...store, workTree: co.path, indexFile: inp.index };
    const read = await mgit(wt, ['read-tree', '-m', '-u', inp.ownWork, target.work], { reject: false });
    if (read.exitCode !== 0) return { ok: false, reason: 'blocked', detail: read.stderr.trim() };

    // The index: the staged tree, with the conflicted entries put back.
    const toStaged = await diffTrees(store, target.work, target.staged);
    await setIndexEntries(
      wt,
      toStaged.map((c) => ({ path: c.path, entry: c.b ? { mode: c.b.mode, sha: c.b.sha } : undefined })),
    );
    await setIndexEntries(
      wt,
      target.unmerged.map((u) => ({ path: u.path, entry: { mode: u.mode, sha: u.sha }, stage: u.stage })),
    );
    copyFileSync(inp.index, lockPath);
    renameSync(lockPath, join(co.gitDir, 'index'));
    installed = true;

    if (target.state !== 'keep') {
      installState(co.gitDir, target.state);
      await ensureRebaseBranch(co, target.state);
    }
    const headMoved = target.head !== 'keep' ? await moveHead(co, target.head) : false;
    const changed = (await diffTrees(store, inp.ownWork, target.work)).map((c) => c.path);
    return { ok: true, changed, headMoved };
  } finally {
    if (!installed) rmSync(lockPath, { force: true });
  }
}

/** Blobs the index will hold that the repository lacks go in the way `git add` writes them. */
async function giveBlobs(inp: InstallInput): Promise<void> {
  const project: GitCtx = { gitDir: inp.co.commonDir };
  const changes = await diffTrees(inp.store, inp.ownStaged, inp.target.staged);
  const shas = new Set<string>();
  for (const c of changes) if (c.b && c.b.mode !== '160000') shas.add(c.b.sha);
  for (const u of inp.target.unmerged) if (u.mode !== '160000') shas.add(u.sha);
  if (shas.size === 0) return;
  const check = await mgit(project, ['cat-file', '--batch-check'], { input: `${[...shas].join('\n')}\n` });
  const missing = check.stdout
    .split('\n')
    .filter((l) => l.endsWith(' missing'))
    .map((l) => l.split(' ')[0] ?? '');
  if (missing.length === 0) return;
  const out = join(inp.store.gitDir, 'tmp', `give-${randomBytes(4).toString('hex')}`);
  const hash = (await mgit(inp.store, ['pack-objects', '-q', out], { input: `${missing.join('\n')}\n` })).stdout.trim();
  const pack = `${out}-${hash}.pack`;
  try {
    await mgit(project, ['unpack-objects', '-q'], { inputFile: pack });
  } finally {
    rmSync(pack, { force: true });
    rmSync(`${out}-${hash}.idx`, { force: true });
  }
}

/** Replace the carried git state files; the checkout's other files in `rebase-merge/` are left alone. */
function installState(gitDir: string, files: Map<string, Buffer>): void {
  for (const name of CARRIED_STATE_FILES) {
    if (!files.has(name)) rmSync(join(gitDir, name), { force: true });
  }
  const dir = join(gitDir, 'rebase-merge');
  if (!files.size && existsSync(dir)) {
    try {
      if (readdirSync(dir).length === 0) rmdirSync(dir);
    } catch {
      /* not empty: something git wrote that is not carried */
    }
  }
  for (const [name, bytes] of files) safeWrite(gitDir, name, bytes);
}

/** What `moveHead` and `ensureRebaseBranch` will do, tried first without writing. */
async function preflightRefs(co: Checkout, target: Target): Promise<string | null> {
  if (target.head !== 'keep' && target.head.branch) {
    const have = (await mgit({ gitDir: co.commonDir }, ['rev-parse', '--verify', '-q', target.head.branch], { reject: false })).stdout.trim();
    if (have !== target.head.sha) {
      const problem = await refUpdateWouldWork(co, target.head.branch, target.head.sha, have || null);
      if (problem) return problem;
    }
  }
  if (target.state !== 'keep') {
    const name = target.state.get('rebase-merge/head-name')?.toString('utf8').trim();
    const orig = target.state.get('rebase-merge/orig-head')?.toString('utf8').trim();
    if (name?.startsWith('refs/heads/') && orig) {
      const have = (await mgit({ gitDir: co.commonDir }, ['rev-parse', '--verify', '-q', name], { reject: false })).stdout.trim();
      if (!have) return refUpdateWouldWork(co, name, orig, null);
    }
  }
  return null;
}

async function moveHead(co: Checkout, head: { sha: string; branch: string | null }): Promise<boolean> {
  if (head.branch) {
    const have = (await mgit({ gitDir: co.commonDir }, ['rev-parse', '--verify', '-q', head.branch], { reject: false })).stdout.trim();
    const same = have === head.sha;
    // Compare-and-swap on the value just read: a commit made in between is not overwritten.
    if (!same) await updateRef(co, ['-m', 'sideboard mirror', head.branch, head.sha, ...(have ? [have] : [])]);
    if (co.branch !== head.branch) await mgit({ gitDir: '' }, [...NO_HOOKS, 'symbolic-ref', 'HEAD', head.branch], { cwd: co.path, env: COMMITTER });
    return !same || co.branch !== head.branch;
  }
  if (co.head === head.sha && co.branch === null) return false;
  // `git status` words "HEAD detached at …" from this very reflog message, so it is the one a checkout writes.
  const from = co.branch ? co.branch.replace(/^refs\/heads\//, '') : (co.head ?? head.sha);
  await updateRef(co, ['-m', `checkout: moving from ${from} to ${head.sha}`, '--no-deref', 'HEAD', head.sha, ...(co.head ? [co.head] : [])]);
  return true;
}

/**
 * A rebase ends by moving the branch it started on from its old tip. That
 * branch is a real one the other side has, and this checkout may never have
 * had it: it goes where the rebase says it was.
 */
async function ensureRebaseBranch(co: Checkout, files: Map<string, Buffer>): Promise<void> {
  const name = files.get('rebase-merge/head-name')?.toString('utf8').trim();
  const orig = files.get('rebase-merge/orig-head')?.toString('utf8').trim();
  if (!name?.startsWith('refs/heads/') || !orig) return;
  const have = await mgit({ gitDir: co.commonDir }, ['rev-parse', '--verify', '-q', name], { reject: false });
  if (have.stdout.trim()) return;
  await updateRef(co, ['-m', 'sideboard mirror', name, orig]);
}
