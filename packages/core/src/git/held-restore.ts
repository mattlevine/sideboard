import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { mgitBytes } from '../mirror/git.js';
import { heldAmong } from '../mirror/held.js';
import { hookGuardPaths } from '../mirror/hook-guard.js';
import { inspectCheckout } from '../mirror/inspect.js';
import { leftoverKey } from '../mirror/leftovers.js';
import { safeRel, safeWrite } from '../mirror/safe-write.js';
import { mirrorRoot } from '../mirror/store.js';
import { diffTrees, EMPTY_TREE, lsTree } from '../mirror/tree-ops.js';
import { filterNames, filtersOff, heldNow, holdFiles, quietGit } from './held-files.js';
import { git } from './run.js';
import { resolveDefaultBranch } from './worktree.js';

/**
 * Archive and restore of a workspace, for the files that run by themselves
 * (docs/system/self-hosted-cloud.md §25.9, C5). Restoring is a checkout of the
 * branch, which would write whatever the branch has now, a cloud's commits
 * included. So archive records this Mac's copies and the commit it was on, and
 * restore puts this Mac's on disk and leaves the branch's versions held. With
 * no record to go by, the default branch's versions stand in for this Mac's.
 */

type SavedFile = { path: string } & ({ kind: 'file'; mode: number; data: string } | { kind: 'link'; target: string } | { kind: 'absent' });
/** `files` is empty when the workspace held nothing; `head` is the commit it was on, `remote` where its branch is. */
type SavedRecord = { head: string; files: SavedFile[]; remote?: string };

/** Outside the repo and the worktree. */
const heldDir = () => join(mirrorRoot(), 'held');

/** What Sideboard keeps about one workspace's restore, without its extension. Another workspace on the branch has its own. */
export const workspaceSavePath = (repoPath: string, branch: string, worktree: string): string =>
  join(heldDir(), `${leftoverKey(repoPath, branch)}-${createHash('sha256').update(worktree).digest('hex').slice(0, 16)}`);

/** Every parent of `rel` is a real folder, or not there yet: nothing is reached through a link. */
function realParents(root: string, rel: string): boolean {
  const parts = rel.split('/').slice(0, -1);
  return parts.every((_, i) => lstatSync(join(root, ...parts.slice(0, i + 1)), { throwIfNoEntry: false })?.isDirectory() !== false);
}

function read(root: string, path: string): SavedFile {
  const at = join(root, path);
  const st = realParents(root, path) ? lstatSync(at, { throwIfNoEntry: false }) : undefined;
  if (st?.isSymbolicLink()) return { path, kind: 'link', target: readlinkSync(at) };
  if (st?.isFile()) return { path, kind: 'file', mode: st.mode & 0o777, data: readFileSync(at).toString('base64') };
  return { path, kind: 'absent' };
}

function write(root: string, file: SavedFile): void {
  const fail = () => new Error(`Could not put back ${JSON.stringify(file.path)} as this Mac had it`);
  if (!safeRel(file.path)) throw fail();
  const at = join(root, file.path);
  const reachable = realParents(root, file.path);
  const there = reachable ? lstatSync(at, { throwIfNoEntry: false }) : undefined;
  if (file.kind === 'absent') {
    if (there && !there.isDirectory()) rmSync(at);
    return;
  }
  if (!reachable || there?.isDirectory()) throw fail();
  if (there?.isSymbolicLink()) rmSync(at);
  if (!safeWrite(root, file.path, file.kind === 'file' ? Buffer.from(file.data, 'base64') : Buffer.alloc(0))) throw fail();
  if (file.kind === 'file') return chmodSync(at, file.mode);
  rmSync(at);
  symlinkSync(file.target, at);
}

/** The files that run by themselves on this Mac and differ between two commits of the checkout's repository. */
async function heldBetween(checkout: string, from: string, to: string): Promise<string[]> {
  const co = await inspectCheckout(checkout);
  const store = { gitDir: co.commonDir };
  const held = await heldAmong(store, await diffTrees(store, from, to), new Set(), to, await hookGuardPaths(co));
  return held.map((h) => h.path);
}

const commitAt = async (cwd: string, rev: string): Promise<string | null> => {
  const r = await quietGit(cwd, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
  return r.ok ? r.out.trim() : null;
};

/** Each path as a commit has it. */
async function readAt(checkout: string, commit: string, paths: string[]): Promise<SavedFile[]> {
  if (!paths.length) return [];
  const store = { gitDir: (await inspectCheckout(checkout)).commonDir };
  const tree = new Map((commit === EMPTY_TREE ? [] : await lsTree(store, commit)).map((e) => [e.path, e]));
  return Promise.all(
    paths.map(async (path): Promise<SavedFile> => {
      const entry = tree.get(path);
      if (!entry || entry.mode === '160000') return { path, kind: 'absent' };
      const blob = await mgitBytes(store, ['cat-file', 'blob', entry.sha]);
      if (entry.mode === '120000') return { path, kind: 'link', target: blob.toString() };
      return { path, kind: 'file', mode: entry.mode === '100755' ? 0o755 : 0o644, data: blob.toString('base64') };
    }),
  );
}

/** The remote holding this branch's own copy, where git's config still says. It goes when the branch is deleted. */
async function ownRemote(cwd: string, branch: string): Promise<string | undefined> {
  const get = async (key: string) => (await quietGit(cwd, ['config', '--get', `branch.${branch}.${key}`])).out.trim();
  const remote = (await get('pushRemote')) || ((await get('merge')) === `refs/heads/${branch}` ? await get('remote') : '');
  return remote && remote !== '.' ? remote : undefined;
}

/**
 * The branch's commit. A deleted local branch is made again from its remote
 * copy first: `git worktree add` would do that unasked, and write the copy's
 * files with nothing held.
 */
async function localTip(repoPath: string, branch: string, recorded: string | undefined): Promise<string> {
  const local = `refs/heads/${branch}`;
  const there = await commitAt(repoPath, local);
  if (there) return there;
  const refuse = (why: string) => new Error(`Not restored: the branch ${branch} is no longer in this repository, and ${why}. Create the branch again, then Restore.`);
  const having: string[] = [];
  for (const name of (await git(['remote'], repoPath)).stdout.split('\n').filter(Boolean)) {
    if (await commitAt(repoPath, `refs/remotes/${name}/${branch}`)) having.push(name);
  }
  const wanted = (await ownRemote(repoPath, branch)) ?? recorded;
  const remote = wanted ? having.find((name) => name === wanted) : having.length === 1 ? having[0] : undefined;
  if (!remote) {
    if (wanted) throw refuse(`there is no copy of it from its remote, ${wanted}, here`);
    throw refuse(having.length ? `more than one remote has it (${having.join(', ')})` : 'no remote has a copy of it here');
  }
  await quietGit(repoPath, ['branch', '--track', branch, `refs/remotes/${remote}/${branch}`]);
  const made = await commitAt(repoPath, local);
  if (!made) throw refuse(`git could not make it again from the copy on ${remote}`);
  return made;
}

/** Of `paths`, those the branch changed itself. The rest are only behind the default branch, as they were where it forked. */
async function changedByBranch(repoPath: string, base: string, tip: string, paths: string[]): Promise<string[]> {
  const fork = base === EMPTY_TREE ? { ok: false, out: '' } : await quietGit(repoPath, ['merge-base', base, tip]);
  if (!fork.ok) return paths;
  const store = { gitDir: (await inspectCheckout(repoPath)).commonDir };
  const changed = new Set((await diffTrees(store, fork.out.trim(), tip)).map((c) => c.path));
  return paths.filter((p) => changed.has(p));
}

/** The default branch's commit, origin's first. An empty tree where there is none to trust. */
async function defaultCommit(repoPath: string): Promise<string> {
  const main = await resolveDefaultBranch(repoPath, { network: false });
  return (await commitAt(repoPath, `refs/remotes/origin/${main}`)) ?? (await commitAt(repoPath, `refs/heads/${main}`)) ?? EMPTY_TREE;
}

/** Before a workspace is removed for archive. Always records, so a restore can tell nothing held from nothing saved. */
export async function saveHeld(repoPath: string, worktree: string, branch: string): Promise<void> {
  const head = (await commitAt(worktree, 'HEAD')) ?? '';
  const held = await heldNow(worktree);
  // With something held, every such file in the commit is saved too: they are this Mac's as they stand.
  const paths = held.length ? [...new Set([...held, ...(await heldBetween(worktree, EMPTY_TREE, head))])] : [];
  const record: SavedRecord = { head, files: paths.map((path) => read(worktree, path)), remote: await ownRemote(worktree, branch) };
  const saved = `${workspaceSavePath(repoPath, branch, worktree)}.json`;
  mkdirSync(dirname(saved), { recursive: true, mode: 0o700 });
  writeFileSync(`${saved}.tmp`, JSON.stringify(record), { mode: 0o600 });
  renameSync(`${saved}.tmp`, saved);
}

/** Null when nothing was saved. A saved file that cannot be read stops the restore. */
function load(repoPath: string, branch: string, worktree: string): SavedRecord | null {
  const saved = `${workspaceSavePath(repoPath, branch, worktree)}.json`;
  if (!existsSync(saved)) return null;
  const record = JSON.parse(readFileSync(saved, 'utf8')) as SavedRecord;
  if (typeof record.head !== 'string' || !Array.isArray(record.files)) throw new Error('The saved copies of this Mac’s files cannot be read');
  return record;
}

/** Everything kept for the restores of a branch's workspaces. */
export function deleteSavedHeld(repoPath: string, branch: string): void {
  const dir = heldDir();
  const prefix = `${leftoverKey(repoPath, branch)}-`;
  for (const name of existsSync(dir) ? readdirSync(dir) : []) if (name.startsWith(prefix)) rmSync(join(dir, name), { force: true });
}

const listed = async (worktree: string, args: string[]) => (await quietGit(worktree, args)).out.split('\0').filter(Boolean);
const literal = (paths: string[]) => paths.map((p) => `${p}\0`).join('');

/**
 * With this Mac's copies on disk, hold each file where the branch's version
 * differs from the copy.
 */
async function applyHeld(worktree: string, files: SavedFile[], env: Record<string, string>): Promise<string[]> {
  const index = new Set(await listed(worktree, ['ls-files', '-z']));
  const tracked = files.map((f) => f.path).filter((p) => index.has(p));
  await quietGit(worktree, ['update-index', '-q', '--refresh'], undefined, env);
  const differing = tracked.length ? await listed(worktree, ['--literal-pathspecs', 'diff-files', '--name-only', '-z', '--', ...tracked]) : [];
  // A file the branch removed and this Mac keeps is untracked here.
  const removed = files.filter((f) => f.kind !== 'absent' && !index.has(f.path)).map((f) => f.path);
  const held = [...differing, ...removed];
  if (!(await holdFiles(worktree, held, env))) throw new Error('Git could not hold the files back again');
  return held;
}

/**
 * git-lfs reads the index's `.lfsconfig` where the folder has none, and that is
 * the branch's. It stays on only where what it would read is what this Mac
 * trusts: its own copy, or one that has not changed since.
 */
async function lfsReadsMine(worktree: string, files: SavedFile[]): Promise<boolean> {
  const mine = files.find((f) => f.path === '.lfsconfig');
  if (!mine) return true;
  const theirs = await quietGit(worktree, ['cat-file', 'blob', ':.lfsconfig']);
  return !theirs.ok || (mine.kind === 'file' && Buffer.from(mine.data, 'base64').toString() === theirs.out);
}

/** How many of the files written each switched-off filter would have rewritten. */
async function writtenAsStored(worktree: string, paths: string[], keep: string[]): Promise<Record<string, number>> {
  const off = new Set((await filterNames(worktree, '^filter\\..*\\.(smudge|process)$')).filter((name) => !keep.includes(name)));
  const counts: Record<string, number> = {};
  if (!off.size || !paths.length) return counts;
  const out = (await quietGit(worktree, ['check-attr', '-z', '--stdin', 'filter'], literal(paths))).out.split('\0');
  for (let i = 0; i + 2 < out.length; i += 3) {
    const name = out[i + 2]!;
    if (off.has(name)) counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}

/** What a restore did that the person should hear about. */
export type Restored = {
  /** Files whose version on the branch is held back. */
  held: string[];
  /** No record of this Mac's copies, so the default branch's stand in for them. */
  fromDefault: boolean;
  /** Files each switched-off filter left as git stores them. */
  asStored: Record<string, number>;
};

/**
 * `git worktree add` for a restore. Where a file that runs by itself on the
 * branch is not the one this Mac had, the branch's is never written, and
 * nothing of the checkout runs while it is made.
 */
export async function addRestoredWorktree(repoPath: string, dest: string, branch: string): Promise<Restored> {
  const record = load(repoPath, branch, dest);
  const tip = await localTip(repoPath, branch, record?.remote);
  const known = record && (await commitAt(repoPath, record.head));
  const base = known ?? (await defaultCommit(repoPath));
  // This Mac's copies, plus, for what has changed since the record (or what the branch changed, against the default branch), the file as it was there.
  const saved = record?.files ?? [];
  const have = new Set(saved.map((f) => f.path));
  const differ = (await heldBetween(repoPath, base, tip)).filter((p) => !have.has(p));
  const changed = known ? differ : await changedByBranch(repoPath, base, tip, differ);
  const files = [...saved, ...(await readAt(repoPath, base, changed))];
  const restored: Restored = { held: [], fromDefault: !known, asStored: {} };
  if (!files.length) {
    await git(['worktree', 'add', dest, branch], repoPath);
    return restored;
  }
  await git(['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--no-checkout', dest, branch], repoPath);
  try {
    await git(['read-tree', 'HEAD'], dest);
    // LFS is git-lfs, not a script in the checkout, so it may stay on.
    const keep = (await lfsReadsMine(dest, files)) ? ['lfs'] : [];
    const env = await filtersOff(dest, keep);
    // This Mac's copies first: the other files are written by its `.gitattributes`.
    for (const file of files) write(dest, file);
    const aside = new Set(files.map((f) => f.path));
    const rest = (await listed(dest, ['ls-files', '-z'])).filter((p) => !aside.has(p));
    const restore = ['--literal-pathspecs', 'restore', '--worktree', '--source=HEAD', '--pathspec-from-file=-', '--pathspec-file-nul'];
    if (rest.length && !(await quietGit(dest, restore, literal(rest), env)).ok) throw new Error('Git could not write the workspace’s files');
    // Once more: git-lfs writes hooks as it runs, which may be into a folder of the checkout.
    for (const file of files) write(dest, file);
    restored.held = await applyHeld(dest, files, env);
    restored.asStored = await writtenAsStored(dest, rest, keep);
    return restored;
  } catch (err) {
    await quietGit(repoPath, ['worktree', 'remove', '--force', dest]);
    throw err;
  }
}
