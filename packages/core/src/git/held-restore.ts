import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { heldAmong } from '../mirror/held.js';
import { hookGuardPaths } from '../mirror/hook-guard.js';
import { inspectCheckout } from '../mirror/inspect.js';
import { leftoverKey } from '../mirror/leftovers.js';
import { safeRel, safeWrite } from '../mirror/safe-write.js';
import { mirrorRoot } from '../mirror/store.js';
import { diffTrees, EMPTY_TREE } from '../mirror/tree-ops.js';
import { filtersOff, heldNow, holdFiles, quietGit } from './held-files.js';
import { git } from './run.js';

/**
 * Archive and restore of a workspace that holds files back after Run on a
 * cloud note (docs/system/self-hosted-cloud.md §25.9, C5). Restoring is a
 * checkout of the branch, which would write the cloud's versions of files that
 * run by themselves. So archive saves this Mac's copies, and restore puts
 * those on disk and leaves the branch's versions held, as they were.
 */

type SavedFile = { path: string } & ({ kind: 'file'; mode: number; data: string } | { kind: 'link'; target: string } | { kind: 'absent' });

/** Outside the repo and the worktree: both a restore's own, and kept until the chat is deleted. */
const savedAt = (repoPath: string, branch: string) => join(mirrorRoot(), 'held', `${leftoverKey(repoPath, branch)}.json`);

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

/** The files of the checkout's commit that run by themselves on this Mac. */
async function heldInHead(worktree: string): Promise<string[]> {
  const co = await inspectCheckout(worktree);
  const store = { gitDir: co.commonDir };
  const head = (await git(['rev-parse', 'HEAD'], worktree)).stdout.trim();
  const held = await heldAmong(store, await diffTrees(store, EMPTY_TREE, head), new Set(), head, await hookGuardPaths(co));
  return held.map((h) => h.path);
}

/** Before a workspace is removed for archive. Throws rather than lose this Mac's copies. */
export async function saveHeld(repoPath: string, worktree: string, branch: string): Promise<void> {
  const saved = savedAt(repoPath, branch);
  const held = await heldNow(worktree);
  // Nothing held, or all of it since accepted: this restores like any workspace.
  if (!held.length) return rmSync(saved, { force: true });
  const files = [...new Set([...held, ...(await heldInHead(worktree))])].map((path) => read(worktree, path));
  mkdirSync(dirname(saved), { recursive: true, mode: 0o700 });
  writeFileSync(`${saved}.tmp`, JSON.stringify({ files }), { mode: 0o600 });
  renameSync(`${saved}.tmp`, saved);
}

/** Null when nothing was saved. A saved file that cannot be read stops the restore. */
function load(repoPath: string, branch: string): SavedFile[] | null {
  const saved = savedAt(repoPath, branch);
  return existsSync(saved) ? (JSON.parse(readFileSync(saved, 'utf8')) as { files: SavedFile[] }).files : null;
}

export function deleteSavedHeld(repoPath: string, branch: string): void {
  rmSync(savedAt(repoPath, branch), { force: true });
}

const listed = async (worktree: string, args: string[]) => (await quietGit(worktree, args)).out.split('\0').filter(Boolean);
const literal = (paths: string[]) => paths.map((p) => `${p}\0`).join('');

/**
 * With this Mac's copies on disk, hold each file where the branch's version
 * differs. `paths` are every file in question, saved or in the commit.
 */
async function applyHeld(worktree: string, files: SavedFile[], paths: string[], env: Record<string, string>): Promise<string[]> {
  const index = new Set(await listed(worktree, ['ls-files', '-z']));
  const tracked = paths.filter((p) => index.has(p));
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
 * the branch's. It stays on only where what it would read is this Mac's copy.
 */
async function lfsReadsMine(worktree: string, files: SavedFile[]): Promise<boolean> {
  const theirs = await quietGit(worktree, ['cat-file', 'blob', ':.lfsconfig']);
  const mine = files.find((f) => f.path === '.lfsconfig');
  return !theirs.ok || (mine?.kind === 'file' && Buffer.from(mine.data, 'base64').toString() === theirs.out);
}

/**
 * `git worktree add` for a restore. Returns the files held back. Where the
 * workspace held any, the branch's versions of them are never written, and
 * nothing of the checkout runs while it is made.
 */
export async function addRestoredWorktree(repoPath: string, dest: string, branch: string): Promise<string[]> {
  const files = load(repoPath, branch);
  if (!files) {
    await git(['worktree', 'add', dest, branch], repoPath);
    return [];
  }
  await git(['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--no-checkout', dest, branch], repoPath);
  try {
    await git(['read-tree', 'HEAD'], dest);
    // LFS is git-lfs, not a script in the checkout, so it may stay on.
    const env = await filtersOff(dest, (await lfsReadsMine(dest, files)) ? ['lfs'] : []);
    const paths = [...new Set([...files.map((f) => f.path), ...(await heldInHead(dest))])];
    // This Mac's copies first: the other files are written by its `.gitattributes`.
    for (const file of files) write(dest, file);
    const aside = new Set(paths);
    const rest = (await listed(dest, ['ls-files', '-z'])).filter((p) => !aside.has(p));
    const restore = ['--literal-pathspecs', 'restore', '--worktree', '--source=HEAD', '--pathspec-from-file=-', '--pathspec-file-nul'];
    if (rest.length && !(await quietGit(dest, restore, literal(rest), env)).ok) throw new Error('Git could not write the workspace’s files');
    // Once more: git-lfs writes hooks as it runs, which may be into a folder of the checkout.
    for (const file of files) write(dest, file);
    return await applyHeld(dest, files, paths, env);
  } catch (err) {
    await quietGit(repoPath, ['worktree', 'remove', '--force', dest]);
    throw err;
  }
}
