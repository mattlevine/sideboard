import { type Stats, accessSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { mgit, mgitLine, MIRROR_IDENTITY, isSha, splitNul, type GitCtx } from './git.js';
import { collectByName, CONTEXT_EXCLUDES } from './by-name.js';
import { envPaths, secretsKeptBack, type KeptBack } from './env-paths.js';
import { isScrubName, scrubEnvText } from './env-scrub.js';
import { clearStaleMirrorLock } from './lock.js';
import { findBaseSource, inspectCheckout, readGitState, storeInitFor, type Checkout } from './inspect.js';
import { CARRIED_STATE_FILES, opFromFiles } from './state-files.js';
import { compact, ensureStore, packCount, packInto, readMirrorRefs, REFS, setRef, withStore } from './store.js';
import { commitTree, dropIndex, EMPTY_TREE, setIndexEntries, tempIndexPath, treeBytes, withTempIndex, type TreeEntry } from './tree-ops.js';
import { DEFAULT_LIMITS, type MirrorLimits, type MirrorManifest, type NamedItem, type SnapshotInfo, type UnmergedEntry } from './types.js';

export type SnapshotResult =
  | {
      ok: true;
      snapshot: SnapshotInfo;
      /** The same snapshot as the last one: nothing was written. */
      unchanged: boolean;
      /** The temp index of the on-disk tree, kept for an apply; release it with `drop`. */
      index?: { file: string; drop: () => void };
      /** Digest of the real index at the moment it was copied. */
      indexDigest: string;
    }
  | { ok: false; reason: 'too-large' | 'git-failed' | 'head-moved'; detail: string };

export interface TakeOptions {
  limits?: Partial<MirrorLimits>;
  /** Keep the temp index of the on-disk tree (an apply starts from it). */
  keepIndex?: boolean;
  /** The store to use: one per workspace; the archive's leftovers have their own. */
  storePath: string;
  /**
   * A mirror snapshot (default): `.context/` is added by name, and env files that are not committed are left out.
   * Off (archive's save): only what git does not ignore, env files and all.
   */
  byName?: boolean;
}

const MAX_ATTEMPTS = 3;

/** `lstat`, with a path under something that stopped being a folder (ENOTDIR) or cannot be read as absent too. */
export function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function isFileWithin(root: string, path: string, maxBytes: number): boolean {
  const st = lstatOrNull(join(root, path));
  return Boolean(st?.isFile() && st.size <= maxBytes);
}

/** A split index leans on a `sharedindex.<hash>` file beside it; the copy of the index lives in the store, so those go there too. */
function syncSharedIndexes(gitDir: string, storeDir: string): void {
  for (const name of readdirSync(gitDir)) {
    if (/^sharedindex\.[0-9a-f]{40,64}$/.test(name) && !existsSync(join(storeDir, name))) copyFileSync(join(gitDir, name), join(storeDir, name));
  }
  for (const name of readdirSync(storeDir)) {
    if (/^sharedindex\./.test(name) && !existsSync(join(gitDir, name))) rmSync(join(storeDir, name), { force: true });
  }
}

export const META = {
  manifest: 'manifest.json',
  state: 'state/',
  unmerged: 'unmerged/',
} as const;

/** Stable JSON: keys in the order written, arrays sorted by the caller. */
function manifestJson(m: MirrorManifest): string {
  return `${JSON.stringify(m, null, 2)}\n`;
}

async function blob(ctx: GitCtx, content: string | Buffer): Promise<string> {
  const r = await mgit(ctx, ['hash-object', '-w', '--stdin', '--no-filters'], { input: content });
  return r.stdout.trim();
}

/**
 * Take a snapshot of the checkout without touching its HEAD, index, stash or
 * repository (docs/system/self-hosted-cloud.md §25.1):
 *
 * - git runs with the store as its repository and the checkout as its work
 *   tree, on a copy of the index that keeps its modification time;
 * - the staged tree, then `add -A` (plus `.context/` by name, and never an env
 *   file that is not committed) and the tree of what is on disk;
 * - a snapshot is a commit of the second tree whose parents are a commit of the
 *   first and a meta commit, each on a parentless base commit.
 */
export function takeSnapshot(co: Checkout, opts: TakeOptions): Promise<SnapshotResult> {
  return withStore(opts.storePath, () => snapshotLocked(co, opts));
}

/** For a caller that already holds the store (`withStore`). */
export async function snapshotLocked(co: Checkout, opts: TakeOptions): Promise<SnapshotResult> {
  const limits = { ...DEFAULT_LIMITS, ...opts.limits };
  let last: SnapshotResult = { ok: false, reason: 'git-failed', detail: 'not tried' };
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    last = await attemptSnapshot(co, opts, limits);
    if (last.ok || (last.reason !== 'head-moved' && last.reason !== 'git-failed')) return last;
  }
  return last;
}

async function attemptSnapshot(co0: Checkout, opts: TakeOptions, limits: MirrorLimits): Promise<SnapshotResult> {
  const co = await inspectCheckout(co0.path);
  const init = await storeInitFor(co);
  const store = await ensureStore(opts.storePath, init);
  const ctx: GitCtx = { ...store, workTree: co.path, borrow: [join(co.commonDir, 'objects')] };
  const index = tempIndexPath(store.gitDir);
  const cleanup = () => dropIndex(index);
  try {
    clearStaleMirrorLock(co.gitDir);
    const realIndex = join(co.gitDir, 'index');
    syncSharedIndexes(co.gitDir, store.gitDir);
    let digest = '';
    if (existsSync(realIndex)) {
      copyFileSync(realIndex, index);
      digest = createHash('sha256').update(readFileSync(index)).digest('hex');
      const st = statSync(realIndex);
      utimesSync(index, st.atime, st.mtime);
    }
    const c: GitCtx = { ...ctx, indexFile: index };
    const named: NamedItem[] = [];

    // Conflicted entries: write-tree refuses them, so they are sent beside the trees.
    const pre = await readEntries(c);
    const unmergedFull: UnmergedEntry[] = pre.filter((e) => e.stage > 0).map((e) => ({ stage: e.stage as 1 | 2 | 3, mode: e.mode, sha: e.sha, path: e.path }));
    if (unmergedFull.length) {
      const paths = [...new Set(unmergedFull.map((u) => u.path))];
      await setIndexEntries(c, paths.map((path) => ({ path })));
    }
    // Env files that are not committed travel on their own path (§25.5): in neither tree, nor among the conflicts.
    const env = opts.byName === false ? null : await envPaths(co.path, opts.storePath, pre.map((e) => e.path));
    const off = (path: string) => env?.has(path) ?? false;
    const offIndexed = [...new Set(pre.map((e) => e.path).filter(off))].map((path) => ({ path }));
    // A stash popped into a conflict leaves a stage with a token in it: those blobs are scrubbed like any env file.
    const unmerged = env ? await sentUnmerged(c, unmergedFull.filter((u) => !off(u.path)), co.head) : unmergedFull;
    const stagedFull = (await mgit(c, ['write-tree'])).stdout.trim();
    // A VPN config or private key that is not committed stays too (§25.9).
    const keptStaged = env ? await secretsKeptBack(c, co.path, co.head, stagedFull) : [];
    const staged = env ? await treeWith(ctx, stagedFull, [...(await sentEntries(c, pre.filter((e) => !off(e.path)), co.head)), ...offIndexed, ...keptStaged]) : stagedFull;
    // Out of the index before `add`, so nothing hashes what is on disk there.
    await setIndexEntries(c, offIndexed);

    // What goes into `add`: what git lists as changed, minus nested repos, oversized and unreadable files,
    // `.context/` (it goes in by name, below) and env files. Listed one by one, so an ignored file is never named.
    const byName = env ? collectByName(co.path, limits.maxFileBytes) : { context: [], named: [] };
    named.push(...byName.named);
    const include = await classifyCandidates(c, co.path, limits, named, env ? CONTEXT_EXCLUDES : [], off);
    if (include.length) {
      await mgit(c, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], {
        input: include.map((p) => `:(literal)${p}`).join('\0') + '\0',
      });
    }

    // A conflicted file left the index above, and `add` passes over an ignored one: a committed env file goes by name.
    const conflicted = env ? unmergedFull.map((u) => u.path).filter((p) => isScrubName(p) && !off(p) && isFileWithin(co.path, p, limits.maxFileBytes)) : [];
    const forced = [...byName.context.filter((p) => !off(p)), ...new Set(conflicted)];
    if (forced.length) {
      await mgit(c, ['add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], {
        input: forced.map((p) => `:(literal)${p}`).join('\0') + '\0',
      });
    }

    // Entries whose file was touched but not changed keep a stale stat, which an apply would take for an edit.
    await mgit(c, ['update-index', '-q', '--refresh'], { reject: false });
    const post = await readEntries(c);
    await resolveGitlinks(c, co, staged, named, post);

    // `workFull` is what is on disk; `work` is what is sent: the same but for token lines in untracked env files.
    const workFull = (await mgit(c, ['write-tree'])).stdout.trim();
    const keptWork = env ? await secretsKeptBack(c, co.path, co.head, workFull) : [];
    const work = env ? await treeWith(ctx, workFull, [...(await sentEntries(c, post, co.head)), ...keptWork]) : workFull;
    named.push(...namedKeptBack([...keptStaged, ...keptWork]));
    const bytes = await treeBytes(c, workFull);
    if (bytes > limits.maxSnapshotBytes) {
      return { ok: false, reason: 'too-large', detail: `${bytes} bytes passes the ${limits.maxSnapshotBytes} byte limit` };
    }

    const state = readGitState(co, limits.maxStateFileBytes);
    named.push(...state.named);
    const baseSource = await findBaseSource(co);
    const baseTree = baseSource ? await mgitLine({ gitDir: co.commonDir }, ['rev-parse', `${baseSource}^{tree}`]) : EMPTY_TREE;
    const base = await commitTree(ctx, baseTree, [], 'sideboard mirror base', MIRROR_IDENTITY);

    const headTree = co.head ? await mgitLine({ gitDir: co.commonDir }, ['rev-parse', `${co.head}^{tree}`]) : null;
    const stateNames = [...state.files.keys()].filter((n) => CARRIED_STATE_FILES.includes(n)).sort();
    const manifest: MirrorManifest = {
      v: 1,
      head: co.head,
      branch: co.branch,
      baseSource,
      headTree,
      staged,
      op: opFromFiles(stateNames),
      stateFiles: stateNames,
      unmerged: unmerged.sort((a, b) => a.path.localeCompare(b.path) || a.stage - b.stage),
      named: sortNamed(named),
      ...(env?.named.length ? { leftOut: env.named } : {}),
    };
    const meta = await buildMetaTree(ctx, manifest, state.files);
    const stagedCommit = await commitTree(ctx, staged, [base], 'sideboard mirror staged', MIRROR_IDENTITY);
    // The tree of HEAD rides along (a second parent of the meta commit) so a restore on a branch that moved can measure against it.
    const headCommit = headTree ? await commitTree(ctx, headTree, [base], 'sideboard mirror head', MIRROR_IDENTITY) : null;
    const metaCommit = await commitTree(ctx, meta, headCommit ? [base, headCommit] : [base], 'sideboard mirror meta', MIRROR_IDENTITY);
    const id = await commitTree(ctx, work, [stagedCommit, metaCommit], 'sideboard mirror snapshot', MIRROR_IDENTITY);

    // HEAD moved while the snapshot was being taken: take it again.
    const after = await inspectCheckout(co.path);
    if (after.head !== co.head || after.branch !== co.branch) {
      return { ok: false, reason: 'head-moved', detail: 'HEAD moved during the snapshot' };
    }

    const refs = await readMirrorRefs(store);
    const unchanged = refs[REFS.latest] === id;
    if (!unchanged) {
      const known = Object.values(refs);
      // Copies in everything the kept snapshot needs: nothing is left borrowed from the project.
      await packInto(ctx, [id], known);
      await setRef(store, REFS.latest, id);
      if ((await packCount(store)) > 12) await compact(store);
    }
    const snapshot: SnapshotInfo = { id, work, workFull, staged, stagedFull, unmergedFull, manifest };
    if (opts.keepIndex) {
      return { ok: true, snapshot, unchanged, index: { file: index, drop: cleanup }, indexDigest: digest };
    }
    cleanup();
    return { ok: true, snapshot, unchanged, indexDigest: digest };
  } catch (err) {
    cleanup();
    return { ok: false, reason: 'git-failed', detail: err instanceof Error ? err.message : String(err) };
  }
}

function namedKeptBack(kept: KeptBack[]): NamedItem[] {
  const byPath = new Map(kept.map((k) => [k.path, k.why]));
  return [...byPath].map(([name, why]) => ({ kind: 'not-carried', name, reason: why === 'vpn' ? 'a VPN config' : 'a private key' }));
}

function sortNamed(named: NamedItem[]): NamedItem[] {
  const key = (n: NamedItem) => `${n.kind}:${'path' in n ? n.path : n.name}`;
  return [...named].sort((a, b) => key(a).localeCompare(key(b)));
}

interface IndexEntry {
  mode: string;
  sha: string;
  stage: number;
  path: string;
}

async function readEntries(c: GitCtx): Promise<IndexEntry[]> {
  const r = await mgit(c, ['ls-files', '-s', '-z']);
  return splitNul(r.stdout).map((rec) => {
    const tab = rec.indexOf('\t');
    const [mode = '', sha = '', stage = ''] = rec.slice(0, tab).split(' ');
    return { mode, sha, stage: Number(stage), path: rec.slice(tab + 1) };
  });
}

/**
 * Token lines are left out of env files (`.env`, `.env.*`, `.envrc`, at any depth), tracked or not: those that the
 * committed version does not already have, since what is committed is public already. A file never committed has
 * none, so every token line goes. Returns the replacement entries.
 */
async function sentEntries(c: GitCtx, entries: IndexEntry[], head: string | null): Promise<{ path: string; entry: TreeEntry }[]> {
  const cand = entries.filter((e) => e.stage === 0 && isScrubName(e.path) && /^100(644|755)$/.test(e.mode));
  if (cand.length === 0) return [];
  const headShas = new Map<string, string>();
  if (head) {
    const r = await mgit(c, ['cat-file', '--batch-check'], { input: `${cand.map((e) => `${head}:${e.path}`).join('\n')}\n` });
    r.stdout.split('\n').forEach((line, i) => {
      const [sha, type] = line.split(' ');
      const e = cand[i];
      if (e && type === 'blob' && sha) headShas.set(e.path, sha);
    });
  }
  const out: { path: string; entry: TreeEntry }[] = [];
  for (const e of cand) {
    const headSha = headShas.get(e.path);
    if (headSha === e.sha) continue;
    const text = (await mgit(c, ['cat-file', 'blob', e.sha])).stdout;
    const headLines = headSha ? new Set((await mgit(c, ['cat-file', 'blob', headSha])).stdout.split('\n')) : new Set<string>();
    const scrubbed = scrubEnvText(text, headLines);
    if (scrubbed.dropped.length === 0) continue;
    out.push({ path: e.path, entry: { mode: e.mode, sha: await blob(c, scrubbed.text), path: e.path } });
  }
  return out;
}

async function sentUnmerged(c: GitCtx, entries: UnmergedEntry[], head: string | null): Promise<UnmergedEntry[]> {
  const out: UnmergedEntry[] = [];
  for (const u of entries) {
    if (!isScrubName(u.path) || !/^100(644|755)$/.test(u.mode)) {
      out.push(u);
      continue;
    }
    const text = (await mgit(c, ['cat-file', 'blob', u.sha])).stdout;
    const headSha = head ? (await mgit(c, ['rev-parse', '--verify', '-q', `${head}:${u.path}`], { reject: false })).stdout.trim() : '';
    const headLines = headSha ? new Set((await mgit(c, ['cat-file', 'blob', headSha])).stdout.split('\n')) : new Set<string>();
    const scrubbed = scrubEnvText(text, headLines);
    out.push(scrubbed.dropped.length ? { ...u, sha: await blob(c, scrubbed.text) } : u);
  }
  return out;
}

async function treeWith(ctx: GitCtx, tree: string, entries: { path: string; entry?: TreeEntry }[]): Promise<string> {
  if (entries.length === 0) return tree;
  return withTempIndex(ctx, async (t) => {
    await mgit(t, ['read-tree', tree]);
    await setIndexEntries(t, entries);
    return (await mgit(t, ['write-tree'])).stdout.trim();
  });
}

/** Modified, deleted and untracked paths for `add`, with the ones to leave out named. */
async function classifyCandidates(c: GitCtx, root: string, limits: MirrorLimits, named: NamedItem[], byNameOnly: string[], off: (path: string) => boolean): Promise<string[]> {
  const [modified, deleted, others] = await Promise.all([
    mgit(c, ['ls-files', '-m', '-z']),
    mgit(c, ['ls-files', '-d', '-z']),
    mgit(c, ['ls-files', '-o', '--exclude-standard', '-z']),
  ]);
  const out = new Set<string>();
  const left = (path: string) => byNameOnly.some((n) => path === n || path.startsWith(`${n}/`));
  const check = (path: string, tracked: boolean) => {
    if (left(path) || off(path)) return;
    if (path.endsWith('/')) {
      if (!tracked) named.push({ kind: 'nested-repo', path: path.slice(0, -1) });
      return;
    }
    const st = lstatOrNull(join(root, path));
    if (st?.isFile()) {
      if (st.size > limits.maxFileBytes) {
        named.push({ kind: 'oversized', path, bytes: st.size, tracked });
        return;
      }
      try {
        accessSync(join(root, path), constants.R_OK);
      } catch {
        named.push({ kind: 'unreadable', path });
        return;
      }
    }
    out.add(path);
  };
  for (const p of splitNul(modified.stdout)) check(p, true);
  for (const p of splitNul(others.stdout)) check(p, false);
  for (const p of splitNul(deleted.stdout)) if (!left(p) && !off(p)) out.add(p);
  return [...out].sort();
}

/**
 * Submodules are tracked pointers: only the commit travels. One with edits or
 * unpushed commits is named and keeps the pointer the index already had.
 */
async function resolveGitlinks(c: GitCtx, co: Checkout, staged: string, named: NamedItem[], entries: IndexEntry[]): Promise<void> {
  const links = entries.filter((e) => e.mode === '160000' && e.stage === 0);
  for (const link of links) {
    const dir = join(co.path, link.path);
    if (!lstatOrNull(join(dir, '.git'))) continue;
    const dirty = await submoduleProblem(dir, c.gitDir);
    if (!dirty) continue;
    named.push({ kind: 'submodule-dirty', path: link.path, reason: dirty });
    const before = (await mgit(c, ['ls-tree', '-z', staged, '--', link.path])).stdout;
    const m = /^160000 commit ([0-9a-f]+)\t/.exec(before);
    await setIndexEntries(c, [{ path: link.path, entry: m?.[1] ? { mode: '160000', sha: m[1] } : undefined }]);
  }
}

/**
 * Does a submodule have edits or commits GitHub lacks? Asked without running
 * anything the submodule configured: its HEAD and history are read with plumbing
 * that runs no program, and its files are compared in a throwaway repository
 * with no config, so no filter or monitor of its own can run (on the cloud this
 * step has the privileges the agent lacks).
 */
async function submoduleProblem(dir: string, storeDir: string): Promise<string | null> {
  const subGit = subGitDir(dir);
  if (!subGit) return null;
  const sub: GitCtx = { gitDir: subGit };
  const head = (await mgit(sub, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'], { reject: false })).stdout.trim();
  if (!isSha(head)) return null;
  const ahead = await mgit(sub, ['rev-list', '-n', '1', head, '--not', '--remotes'], { reject: false });
  if (ahead.exitCode === 0 && isSha(ahead.stdout.trim())) return 'it has commits that GitHub does not have';
  const tmp = join(storeDir, 'tmp', `sm.${randomBytes(6).toString('hex')}`);
  try {
    mkdirSync(join(tmp, 'info'), { recursive: true });
    await mgit({ gitDir: '' }, ['init', '--bare', '-q', tmp], { cwd: storeDir });
    const exclude = join(subGit, 'info', 'exclude');
    if (existsSync(exclude)) copyFileSync(exclude, join(tmp, 'info', 'exclude'));
    const index = join(tmp, 'sub-index');
    if (existsSync(join(subGit, 'index'))) copyFileSync(join(subGit, 'index'), index);
    const ctx: GitCtx = { gitDir: tmp, workTree: dir, indexFile: index, borrow: [join(subGit, 'objects')] };
    await mgit(ctx, ['update-index', '-q', '--refresh'], { reject: false });
    if ((await mgit(ctx, ['diff-files', '--quiet'], { reject: false })).exitCode !== 0) return 'it has uncommitted changes';
    if ((await mgit(ctx, ['diff-index', '--cached', '--quiet', head], { reject: false })).exitCode !== 0) return 'it has uncommitted changes';
    const other = await mgit(ctx, ['ls-files', '-o', '--exclude-standard', '-z'], { reject: false });
    if (other.stdout.length > 0) return 'it has uncommitted changes';
    return null;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The submodule's git directory: `.git` is a folder, or a file naming one. */
function subGitDir(dir: string): string | null {
  const dot = join(dir, '.git');
  const st = lstatOrNull(dot);
  if (!st) return null;
  if (st.isDirectory()) return dot;
  if (!st.isFile()) return null;
  const m = /^gitdir:\s*(.+)\s*$/m.exec(readFileSync(dot, 'utf8'));
  return m?.[1] ? join(dir, m[1].trim()) : null;
}

async function buildMetaTree(ctx: GitCtx, manifest: MirrorManifest, state: Map<string, Buffer>): Promise<string> {
  return withTempIndex(ctx, async (c) => {
    const entries: { path: string; entry: { mode: string; sha: string } }[] = [];
    entries.push({ path: META.manifest, entry: { mode: '100644', sha: await blob(c, manifestJson(manifest)) } });
    for (const name of manifest.stateFiles) {
      const content = state.get(name);
      if (content) entries.push({ path: `${META.state}${name}`, entry: { mode: '100644', sha: await blob(c, content) } });
    }
    // The conflicted blobs are in the meta tree too, so the snapshot keeps them alive.
    manifest.unmerged.forEach((u, i) => {
      if (u.mode !== '160000') entries.push({ path: `${META.unmerged}${i}`, entry: { mode: '100644', sha: u.sha } });
    });
    await setIndexEntries(c, entries);
    return (await mgit(c, ['write-tree'])).stdout.trim();
  });
}
