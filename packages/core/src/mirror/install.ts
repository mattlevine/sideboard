import { closeSync, copyFileSync, existsSync, openSync, readdirSync, renameSync, rmSync, rmdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { mgit, MIRROR_IDENTITY, type GitCtx } from './git.js';
import type { Checkout } from './inspect.js';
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
  /** The temp index of the on-disk tree that the snapshot kept. */
  index: string;
  target: Target;
}

export type InstallResult =
  | { ok: true; changed: string[]; headMoved: boolean }
  | { ok: false; reason: 'index-locked' | 'blocked'; detail: string };

const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];

export async function install(inp: InstallInput): Promise<InstallResult> {
  const { co, store, target } = inp;
  const incoming = [...(await diffTrees(store, inp.ownWork, target.work)), ...(await diffTrees(store, inp.ownStaged, target.staged))];
  const bad = incoming.find((c) => unsafeTreePath(c.path));
  if (bad) return { ok: false, reason: 'blocked', detail: `the snapshot names a path that must not be written: ${JSON.stringify(bad.path)}` };
  const badLink = target.unmerged.find((u) => unsafeTreePath(u.path));
  if (badLink) return { ok: false, reason: 'blocked', detail: `the snapshot names a path that must not be written: ${JSON.stringify(badLink.path)}` };
  const lockPath = join(co.gitDir, 'index.lock');
  let fd: number;
  try {
    fd = openSync(lockPath, 'wx');
  } catch {
    return { ok: false, reason: 'index-locked', detail: 'git is using the index right now' };
  }
  closeSync(fd);
  let installed = false;
  try {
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

async function moveHead(co: Checkout, head: { sha: string; branch: string | null }): Promise<boolean> {
  const run = (args: string[]) =>
    mgit({ gitDir: '' }, [...NO_HOOKS, ...args], {
      cwd: co.path,
      env: { GIT_COMMITTER_NAME: MIRROR_IDENTITY.GIT_COMMITTER_NAME, GIT_COMMITTER_EMAIL: MIRROR_IDENTITY.GIT_COMMITTER_EMAIL },
    });
  if (head.branch) {
    const have = await mgit({ gitDir: co.commonDir }, ['rev-parse', '--verify', '-q', head.branch], { reject: false });
    const same = have.stdout.trim() === head.sha;
    if (!same) await run(['update-ref', '-m', 'sideboard mirror', head.branch, head.sha, ...(have.stdout.trim() ? [have.stdout.trim()] : [])]);
    if (co.branch !== head.branch) await run(['symbolic-ref', 'HEAD', head.branch]);
    return !same || co.branch !== head.branch;
  }
  if (co.head === head.sha && co.branch === null) return false;
  // `git status` words "HEAD detached at …" from this very reflog message, so it is the one a checkout writes.
  const from = co.branch ? co.branch.replace(/^refs\/heads\//, '') : (co.head ?? head.sha);
  await run(['update-ref', '-m', `checkout: moving from ${from} to ${head.sha}`, '--no-deref', 'HEAD', head.sha]);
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
  await mgit({ gitDir: '' }, [...NO_HOOKS, 'update-ref', '-m', 'sideboard mirror', name, orig], {
    cwd: co.path,
    env: { GIT_COMMITTER_NAME: MIRROR_IDENTITY.GIT_COMMITTER_NAME, GIT_COMMITTER_EMAIL: MIRROR_IDENTITY.GIT_COMMITTER_EMAIL },
  });
}
