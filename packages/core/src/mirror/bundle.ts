import { mkdirSync, rmSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { mgit, mgitLine, MIRROR_IDENTITY, isSha, type GitCtx } from './git.js';
import { storeInitFor, type Checkout } from './inspect.js';
import { ensureStore, packInto, readMirrorRefs, readRef, REFS, setRef, withStore, dropRef } from './store.js';
import { commitTree, EMPTY_TREE } from './tree-ops.js';
import { readSnapshot } from './read.js';
import type { SnapshotInfo, MirrorManifest } from './types.js';

/**
 * Two bundles, each of only what the other side lacks (docs/system/
 * self-hosted-cloud.md §25.1, "Transfer"): the unpushed commits, read from the
 * project repository without writing to it, and the snapshot, wrapped in a
 * throwaway child of the last snapshot both hold so git can delta against it.
 */

export interface BundleHeader {
  v: 1;
  snapshotId: string;
  /** The throwaway child that the bundle holds. */
  throwawayId: string;
  /** What the receiver must hold already: the base, or the last acknowledged snapshot. */
  prerequisite: { kind: 'base' | 'snapshot'; id: string };
  baseSource: string | null;
  head: string | null;
  /** Whether a commit bundle goes with it. */
  commits: boolean;
}

export interface BundleFile {
  header: BundleHeader;
  snapshotBundle: string;
  commitBundle: string | null;
  bytes: number;
}

export type ReceiveResult =
  | { ok: true; snapshotId: string; manifest: MirrorManifest }
  | { ok: false; reason: 'missing-base' | 'missing-prerequisite' | 'mismatch' | 'bad-bundle'; need?: string; detail: string };

async function parents(ctx: GitCtx, commit: string): Promise<string[]> {
  const line = await mgitLine(ctx, ['rev-list', '--parents', '-n', '1', commit]);
  return line.split(' ').slice(1);
}

export interface CreateBundleOptions {
  storePath: string;
  outDir: string;
  /** The last snapshot both sides hold (the receiver acknowledged it). Absent: against the base. */
  acked?: string | null;
  /** Send all unpushed history and no prerequisite commits: for a receiver that lacked one. */
  fullCommits?: boolean;
  /**
   * Count only each remote's default branch as already there: for a receiver
   * that clones afresh (F11). Another branch's ref can outlive the branch, as
   * after a squash merge that deleted it on GitHub.
   */
  lastingOnly?: boolean;
  /**
   * Commits the receiver is known to have, instead of this side's remotes: for one that may not have fetched what
   * this side pushed (a Mac taking its work back from a cloud that pushed, F11).
   */
  have?: string[];
}

/** Each remote's default branch, and `main` or `master`: what a fresh clone can be counted on to have. */
export async function lastingTips(project: GitCtx): Promise<string[]> {
  const rows = (await mgit(project, ['for-each-ref', '--format=%(refname) %(objectname) %(symref)', 'refs/remotes'])).stdout.split('\n').map((l) => l.trim().split(' '));
  const defaults = new Set(rows.flatMap(([name, , symref]) => (name?.endsWith('/HEAD') && symref ? [symref] : [])));
  return rows.flatMap(([name, sha]) => (name && sha && isSha(sha) && (defaults.has(name) || /^refs\/remotes\/[^/]+\/(main|master)$/.test(name)) ? [sha] : []));
}

export function createBundles(co: Checkout, snapshot: SnapshotInfo, opts: CreateBundleOptions): Promise<BundleFile> {
  return withStore(opts.storePath, async () => {
    const store: GitCtx = { gitDir: opts.storePath };
    mkdirSync(opts.outDir, { recursive: true, mode: 0o700 });
    const [stagedCommit, metaCommit] = await parents(store, snapshot.id);
    if (!stagedCommit || !metaCommit) throw new Error('snapshot is not a mirror snapshot');
    const base = (await parents(store, stagedCommit))[0];
    if (!base) throw new Error('snapshot has no base');
    const ackedOk = opts.acked && (await readRef(store, REFS.base)) === opts.acked;
    await setRef(store, REFS.sent, snapshot.id);
    const prerequisite = ackedOk && opts.acked ? { kind: 'snapshot' as const, id: opts.acked } : { kind: 'base' as const, id: base };
    const throwawayId = await commitTree(store, snapshot.work, [stagedCommit, metaCommit, prerequisite.id], 'sideboard mirror throwaway', MIRROR_IDENTITY);
    const stamp = randomBytes(4).toString('hex');
    const snapshotBundle = join(opts.outDir, `snapshot-${snapshot.id.slice(0, 12)}-${stamp}.bundle`);
    await setRef(store, REFS.send, throwawayId);
    try {
      await mgit(store, ['bundle', 'create', snapshotBundle, REFS.send, '--not', prerequisite.id]);
    } finally {
      await dropRef(store, REFS.send);
    }
    const commitBundle = await createCommitBundle(co, snapshot, join(opts.outDir, `commits-${snapshot.id.slice(0, 12)}-${stamp}.bundle`), store, opts);
    const header: BundleHeader = {
      v: 1,
      snapshotId: snapshot.id,
      throwawayId,
      prerequisite,
      baseSource: snapshot.manifest.baseSource,
      head: snapshot.manifest.head,
      commits: commitBundle !== null,
    };
    const bytes = statSync(snapshotBundle).size + (commitBundle ? statSync(commitBundle).size : 0);
    return { header, snapshotBundle, commitBundle, bytes };
  });
}

/** Commits a stopped merge or rebase points at, so the other side can finish it. */
const TIP_FILES = /^(MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|REBASE_HEAD|rebase-merge\/(onto|orig-head|stopped-sha))$/;

async function createCommitBundle(co: Checkout, snapshot: SnapshotInfo, path: string, store: GitCtx, opts: CreateBundleOptions): Promise<string | null> {
  const full = opts.fullCommits === true;
  const project: GitCtx = { gitDir: co.commonDir };
  const tipShas: string[] = [];
  for (const name of snapshot.manifest.stateFiles.filter((n) => TIP_FILES.test(n))) {
    const text = (await mgit(store, ['cat-file', 'blob', `${snapshot.id}^2:state/${name}`], { reject: false })).stdout;
    tipShas.push(...text.split('\n').map((l) => l.trim()).filter(isSha));
  }
  const wanted = [...new Set([...(snapshot.manifest.head ? [snapshot.manifest.head] : []), ...tipShas])];
  // A throwaway repository that reads the project's objects and holds the refs: the project gets none.
  const tmp = join(store.gitDir, 'tmp', `cb.${randomBytes(6).toString('hex')}`);
  try {
    await mgit({ gitDir: '' }, ['init', '--bare', '-q', tmp], { cwd: store.gitDir });
    const ctx: GitCtx = { gitDir: tmp, borrow: [join(co.commonDir, 'objects')] };
    const known = async () => opts.have?.join('\n') ?? (await mgit(project, ['for-each-ref', '--format=%(objectname)', 'refs/remotes'])).stdout;
    const tips = (opts.lastingOnly ? await lastingTips(project) : (await known()).split('\n').map((l) => l.trim()).filter(isSha)).slice(0, 500);
    const refs: string[] = [];
    for (const sha of wanted) {
      // Already on a remote: GitHub has it and so does the other side's clone.
      const unpushed = full || (await mgit(project, ['rev-list', '-n', '1', sha, '--not', ...tips], { reject: false })).stdout.trim() !== '';
      if (!unpushed) continue;
      const ref = `refs/mirror/c${refs.length}`;
      await mgit(ctx, ['update-ref', ref, sha]);
      refs.push(ref);
    }
    if (refs.length === 0) return null;
    const args = ['bundle', 'create', path, ...refs, ...(full || tips.length === 0 ? [] : ['--not', ...tips])];
    const r = await mgit(ctx, args, { reject: false });
    return r.exitCode === 0 && existsSync(path) ? path : null;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Build the base on this side from its own clone: the same id as the sender's, from the same tree. */
async function ensureBase(co: Checkout, store: GitCtx, baseSource: string | null): Promise<{ ok: true; base: string } | { ok: false; need: string }> {
  const project: GitCtx = { gitDir: co.commonDir };
  const ctx: GitCtx = { ...store, borrow: [join(co.commonDir, 'objects')] };
  let tree = EMPTY_TREE;
  if (baseSource) {
    const t = await mgit(project, ['rev-parse', '--verify', '-q', `${baseSource}^{tree}`], { reject: false });
    if (t.exitCode !== 0) return { ok: false, need: baseSource };
    tree = t.stdout.trim();
  }
  const base = await commitTree(ctx, tree, [], 'sideboard mirror base', MIRROR_IDENTITY);
  const known = Object.values(await readMirrorRefs(store));
  await packInto(ctx, [base], known);
  return { ok: true, base };
}

export interface ReceiveOptions {
  storePath: string;
  bundlePath: string;
  header: BundleHeader;
}

export function receiveSnapshot(co: Checkout, opts: ReceiveOptions): Promise<ReceiveResult> {
  return withStore(opts.storePath, async () => {
    const { header } = opts;
    const shas = [header.snapshotId, header.throwawayId, header.prerequisite?.id, ...(header.baseSource ? [header.baseSource] : [])];
    if (header.v !== 1 || !shas.every((x) => typeof x === 'string' && isSha(x)) || !['base', 'snapshot'].includes(header.prerequisite?.kind)) {
      return { ok: false, reason: 'bad-bundle', detail: 'the bundle’s header is not well formed' };
    }
    const store = await ensureStore(opts.storePath, await storeInitFor(co));
    if (header.prerequisite.kind === 'base') {
      const b = await ensureBase(co, store, header.baseSource);
      if (!b.ok) return { ok: false, reason: 'missing-base', need: b.need, detail: `commit ${b.need} is not in this checkout: fetch it first` };
      if (b.base !== header.prerequisite.id) return { ok: false, reason: 'mismatch', detail: 'the base is not the same on both sides' };
    }
    if (header.prerequisite.kind === 'snapshot' && (await mgit(store, ['cat-file', '-e', `${header.prerequisite.id}^{commit}`], { reject: false })).exitCode !== 0) {
      return { ok: false, reason: 'missing-prerequisite', need: header.prerequisite.id, detail: 'the last snapshot both sides held is gone here: send a fuller bundle' };
    }
    const verify = await mgit(store, ['bundle', 'verify', opts.bundlePath], { reject: false });
    if (verify.exitCode !== 0) return { ok: false, reason: 'missing-prerequisite', need: header.prerequisite.id, detail: verify.stderr.trim() };
    const un = await mgit(store, ['bundle', 'unbundle', opts.bundlePath], { reject: false });
    if (un.exitCode !== 0 || !un.stdout.includes(header.throwawayId)) return { ok: false, reason: 'bad-bundle', detail: un.stderr.trim() || 'the bundle does not hold the snapshot it names' };
    const raw = (await mgit(store, ['cat-file', 'commit', header.throwawayId], { reject: false })).stdout;
    const tree = /^tree ([0-9a-f]+)/m.exec(raw)?.[1];
    const ps = [...raw.matchAll(/^parent ([0-9a-f]+)/gm)].map((m) => m[1] as string);
    if (!tree || ps.length !== 3 || ps[2] !== header.prerequisite.id) return { ok: false, reason: 'bad-bundle', detail: 'the throwaway commit is malformed' };
    const id = await commitTree(store, tree, [ps[0] as string, ps[1] as string], 'sideboard mirror snapshot', MIRROR_IDENTITY);
    if (id !== header.snapshotId) return { ok: false, reason: 'mismatch', detail: 'the snapshot rebuilt here is not the one that was sent' };
    // Everything the snapshot reaches must be here, or a hostile or cut bundle is refused.
    const complete = await mgit(store, ['rev-list', '--objects', '--quiet', id], { reject: false });
    if (complete.exitCode !== 0) return { ok: false, reason: 'bad-bundle', detail: 'the bundle is missing objects the snapshot needs' };
    await setRef(store, REFS.incoming, id);
    const read = await readSnapshot(store, id);
    return { ok: true, snapshotId: id, manifest: read.manifest };
  });
}

/** Unpushed commits go into the repository the way a fetch's would: objects, and no ref. */
export async function receiveCommits(co: Checkout, bundlePath: string): Promise<{ ok: boolean; heads: string[]; detail?: string }> {
  const project: GitCtx = { gitDir: co.commonDir };
  const verify = await mgit(project, ['bundle', 'verify', bundlePath], { reject: false });
  if (verify.exitCode !== 0) return { ok: false, heads: [], detail: verify.stderr.trim() };
  const un = await mgit(project, ['bundle', 'unbundle', bundlePath], { reject: false });
  if (un.exitCode !== 0) return { ok: false, heads: [], detail: un.stderr.trim() };
  const heads = un.stdout.split('\n').map((l) => l.trim().split(' ')[0] ?? '').filter(isSha);
  return { ok: true, heads };
}

