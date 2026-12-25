import { copyFileSync, lstatSync, readFileSync, utimesSync, accessSync, constants, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { mgit, mgitLine, MIRROR_IDENTITY, isSha, splitNul, type GitCtx } from './git.js';
import { collectByName, CONTEXT_EXCLUDES } from './by-name.js';
import { scrubEnvText } from './env-scrub.js';
import { findBaseSource, inspectCheckout, readGitState, storeInitFor, type Checkout } from './inspect.js';
import { CARRIED_STATE_FILES, opFromFiles } from './state-files.js';
import { compact, ensureStore, packCount, packInto, readMirrorRefs, REFS, setRef, withStore } from './store.js';
import { commitTree, dropIndex, EMPTY_TREE, setIndexEntries, tempIndexPath, treeBytes, withTempIndex } from './tree-ops.js';
import { DEFAULT_LIMITS, type MirrorLimits, type MirrorManifest, type NamedItem, type SnapshotInfo, type UnmergedEntry } from './types.js';

export type SnapshotResult =
  | {
      ok: true;
      snapshot: SnapshotInfo;
      /** The same snapshot as the last one: nothing was written. */
      unchanged: boolean;
      /** The temp index of the on-disk tree, kept for an apply; release it with `drop`. */
      index?: { file: string; drop: () => void };
    }
  | { ok: false; reason: 'too-large' | 'git-failed' | 'head-moved'; detail: string };

export interface TakeOptions {
  limits?: Partial<MirrorLimits>;
  /** Keep the temp index of the on-disk tree (an apply starts from it). */
  keepIndex?: boolean;
  /** The store to use: one per workspace; the archive's leftovers have their own. */
  storePath: string;
  /** Add `.context/` and root env files by name (default). Off: only what git does not ignore. */
  byName?: boolean;
}

const MAX_ATTEMPTS = 3;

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
 * - the staged tree, then `add -A` (plus `.context/` and env files by name) and
 *   the tree of what is on disk;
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
    const realIndex = join(co.gitDir, 'index');
    if (existsSync(realIndex)) {
      copyFileSync(realIndex, index);
      const st = statSync(realIndex);
      utimesSync(index, st.atime, st.mtime);
    }
    const c: GitCtx = { ...ctx, indexFile: index };
    const named: NamedItem[] = [];

    // Conflicted entries: write-tree refuses them, so they are sent beside the trees.
    const unmerged = await readUnmerged(c);
    if (unmerged.length) {
      const paths = [...new Set(unmerged.map((u) => u.path))];
      await setIndexEntries(c, paths.map((path) => ({ path })));
    }
    const staged = (await mgit(c, ['write-tree'])).stdout.trim();

    // What goes into `add`: what git lists as changed, minus nested repos, oversized and unreadable files,
    // `.context/` and env files (those go in by name, below). Listed one by one, so an ignored file is never named.
    const byName = opts.byName === false ? { env: [], context: [], named: [] } : collectByName(co.path, limits.maxFileBytes);
    named.push(...byName.named);
    const include = await classifyCandidates(c, co.path, limits, named, opts.byName === false ? [] : [...byName.env, ...CONTEXT_EXCLUDES]);
    if (include.length) {
      await mgit(c, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], {
        input: include.map((p) => `:(literal)${p}`).join('\0') + '\0',
      });
    }

    if (byName.context.length) {
      await mgit(c, ['add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], {
        input: byName.context.map((p) => `:(literal)${p}`).join('\0') + '\0',
      });
    }
    for (const name of byName.env) await addScrubbedEnv(c, co.path, name);

    await resolveGitlinks(c, co, staged, named);

    const work = (await mgit(c, ['write-tree'])).stdout.trim();
    const bytes = await treeBytes(c, work);
    if (bytes > limits.maxSnapshotBytes) {
      return { ok: false, reason: 'too-large', detail: `${bytes} bytes passes the ${limits.maxSnapshotBytes} byte limit` };
    }

    const state = readGitState(co, limits.maxStateFileBytes);
    named.push(...state.named);
    const baseSource = await findBaseSource(co);
    const baseTree = baseSource ? await mgitLine({ gitDir: co.commonDir }, ['rev-parse', `${baseSource}^{tree}`]) : EMPTY_TREE;
    const base = await commitTree(ctx, baseTree, [], 'sideboard mirror base', MIRROR_IDENTITY);

    const stateNames = [...state.files.keys()].filter((n) => CARRIED_STATE_FILES.includes(n)).sort();
    const manifest: MirrorManifest = {
      v: 1,
      head: co.head,
      branch: co.branch,
      baseSource,
      staged,
      op: opFromFiles(stateNames),
      stateFiles: stateNames,
      unmerged: unmerged.sort((a, b) => a.path.localeCompare(b.path) || a.stage - b.stage),
      named: sortNamed(named),
    };
    const meta = await buildMetaTree(ctx, manifest, state.files);
    const stagedCommit = await commitTree(ctx, staged, [base], 'sideboard mirror staged', MIRROR_IDENTITY);
    const metaCommit = await commitTree(ctx, meta, [base], 'sideboard mirror meta', MIRROR_IDENTITY);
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
    const snapshot: SnapshotInfo = { id, work, staged, manifest };
    if (opts.keepIndex) {
      return { ok: true, snapshot, unchanged, index: { file: index, drop: cleanup } };
    }
    cleanup();
    return { ok: true, snapshot, unchanged };
  } catch (err) {
    cleanup();
    return { ok: false, reason: 'git-failed', detail: err instanceof Error ? err.message : String(err) };
  }
}

function sortNamed(named: NamedItem[]): NamedItem[] {
  const key = (n: NamedItem) => `${n.kind}:${'path' in n ? n.path : n.name}`;
  return [...named].sort((a, b) => key(a).localeCompare(key(b)));
}

async function readUnmerged(c: GitCtx): Promise<UnmergedEntry[]> {
  const r = await mgit(c, ['ls-files', '-u', '-z']);
  return splitNul(r.stdout).flatMap((rec) => {
    const tab = rec.indexOf('\t');
    const [mode = '', sha = '', stage = ''] = rec.slice(0, tab).split(' ');
    return [{ stage: Number(stage) as 1 | 2 | 3, mode, sha, path: rec.slice(tab + 1) }];
  });
}

/** Modified, deleted and untracked paths for `add`, with the ones to leave out named. */
async function classifyCandidates(c: GitCtx, root: string, limits: MirrorLimits, named: NamedItem[], byNameOnly: string[]): Promise<string[]> {
  const [modified, deleted, others] = await Promise.all([
    mgit(c, ['ls-files', '-m', '-z']),
    mgit(c, ['ls-files', '-d', '-z']),
    mgit(c, ['ls-files', '-o', '--exclude-standard', '-z']),
  ]);
  const out = new Set<string>();
  const left = (path: string) => byNameOnly.some((n) => path === n || path.startsWith(`${n}/`));
  const check = (path: string, tracked: boolean) => {
    if (left(path)) return;
    if (path.endsWith('/')) {
      if (!tracked) named.push({ kind: 'nested-repo', path: path.slice(0, -1) });
      return;
    }
    const st = lstatSync(join(root, path), { throwIfNoEntry: false });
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
  for (const p of splitNul(deleted.stdout)) if (!left(p)) out.add(p);
  return [...out].sort();
}

async function addScrubbedEnv(c: GitCtx, root: string, name: string): Promise<void> {
  const full = join(root, name);
  const st = lstatSync(full, { throwIfNoEntry: false });
  if (!st?.isFile()) return;
  const { text } = scrubEnvText(readFileSync(full, 'utf8'));
  const sha = await blob(c, text);
  const mode = st.mode & 0o111 ? '100755' : '100644';
  await setIndexEntries(c, [{ path: name, entry: { mode, sha } }]);
}

/**
 * Submodules are tracked pointers: only the commit travels. One with edits or
 * unpushed commits is named and keeps the pointer the index already had.
 */
async function resolveGitlinks(c: GitCtx, co: Checkout, staged: string, named: NamedItem[]): Promise<void> {
  const r = await mgit(c, ['ls-files', '-s', '-z']);
  const links = splitNul(r.stdout).flatMap((rec) => {
    const tab = rec.indexOf('\t');
    const [mode = '', sha = '', stage = ''] = rec.slice(0, tab).split(' ');
    return mode === '160000' && stage === '0' ? [{ sha, path: rec.slice(tab + 1) }] : [];
  });
  for (const link of links) {
    const dir = join(co.path, link.path);
    if (!existsSync(join(dir, '.git'))) continue;
    const dirty = await submoduleProblem(dir);
    if (!dirty) continue;
    named.push({ kind: 'submodule-dirty', path: link.path, reason: dirty });
    const before = (await mgit(c, ['ls-tree', '-z', staged, '--', link.path])).stdout;
    const m = /^160000 commit ([0-9a-f]+)\t/.exec(before);
    await setIndexEntries(c, [{ path: link.path, entry: m?.[1] ? { mode: '160000', sha: m[1] } : undefined }]);
  }
}

async function submoduleProblem(dir: string): Promise<string | null> {
  const sub: GitCtx = { gitDir: '', workTree: undefined };
  const run = (args: string[]) => mgit(sub, ['-c', 'core.fsmonitor=false', ...args], { cwd: dir, reject: false, env: { GIT_CEILING_DIRECTORIES: dir + '/..' } });
  const status = await run(['status', '--porcelain']);
  if (status.exitCode === 0 && status.stdout.trim()) return 'it has uncommitted changes';
  const ahead = await run(['rev-list', '-n', '1', 'HEAD', '--not', '--remotes']);
  if (ahead.exitCode === 0 && isSha(ahead.stdout.trim())) return 'it has commits that GitHub does not have';
  return null;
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
