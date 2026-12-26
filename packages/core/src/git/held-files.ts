import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { execa } from 'execa';

/**
 * Files a workspace keeps at this Mac's versions after Run on a cloud note
 * (docs/system/self-hosted-cloud.md §25.9, C5): how they stay out of commits,
 * in that worktree only, and what its agent is told about them.
 */

/** In the worktree's own git folder, so both go when the worktree does. */
const RECORD = 'sideboard-held.json';
export const HELD_EXCLUDE = 'sideboard-exclude';

/** Git with no hooks and no file monitor: nothing of a checkout's runs here. */
export async function quietGit(cwd: string, args: string[], input?: string, env?: Record<string, string>): Promise<{ ok: boolean; out: string }> {
  const r = await execa('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { cwd, reject: false, stripFinalNewline: false, ...(input !== undefined ? { input } : {}), ...(env ? { env } : {}) });
  return { ok: r.exitCode === 0, out: String(r.stdout ?? '') };
}

const nulEnded = (paths: string[]) => paths.map((p) => `${p}\0`).join('');

/** A linked worktree's own git folder, read without running git; null for a main checkout. */
function linkedGitDir(worktree: string): string | null {
  try {
    const at = /^gitdir: (.+)$/m.exec(readFileSync(join(worktree, '.git'), 'utf8'))?.[1]?.trim();
    return at ? resolve(worktree, at) : null;
  } catch {
    return null;
  }
}

/** `kept` are marked skip-worktree; `removed` the branch deleted, and are ignored instead. */
type Held = { kept: string[]; removed: string[] };

function readRecord(gitDir: string): Held {
  try {
    const held = JSON.parse(readFileSync(join(gitDir, RECORD), 'utf8')) as Partial<Held>;
    return { kept: held.kept ?? [], removed: held.removed ?? [] };
  } catch {
    return { kept: [], removed: [] };
  }
}

const config = async (cwd: string, args: string[]) => {
  const r = await quietGit(cwd, ['config', ...args]);
  return r.ok ? r.out.replace(/\n$/, '') : null;
};

/** Turn on per-worktree config, the way `git sparse-checkout` does. */
async function enableWorktreeConfig(worktree: string): Promise<boolean> {
  if ((await config(worktree, ['--bool', '--get', 'extensions.worktreeConfig'])) === 'true') return true;
  const common = resolve(worktree, (await quietGit(worktree, ['rev-parse', '--git-common-dir'])).out.trim());
  const shared = join(common, 'config');
  // What is the main checkout's alone must not reach every worktree once the extension is on.
  for (const key of ['core.worktree', 'core.bare']) {
    const value = await config(worktree, ['--file', shared, '--get', key]);
    if (value === null || (key === 'core.bare' && value !== 'true')) continue;
    if ((await config(worktree, ['--file', join(common, 'config.worktree'), key, value])) === null) return false;
    await config(worktree, ['--file', shared, '--unset', key]);
  }
  return (await config(worktree, ['extensions.worktreeConfig', 'true'])) !== null;
}

/** A gitignore line for exactly this path. */
const excludeLine = (path: string) => `/${path.replace(/[*?[\]\\]/g, '\\$&').replace(/ $/, '\\ ')}`;

/**
 * Ignore `paths` in this worktree and no other. `info/exclude` is shared by
 * them all, so this is the worktree's own `core.excludesFile`, which carries
 * the file it stands in for.
 */
async function ignoreHere(worktree: string, gitDir: string, paths: string[]): Promise<boolean> {
  if (!(await enableWorktreeConfig(worktree))) return false;
  const ours = join(gitDir, HELD_EXCLUDE);
  let base = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'git', 'ignore');
  for (const scope of ['--worktree', '--local', '--global', '--system']) {
    const set = await config(worktree, [scope, '--includes', '--path', '--get', 'core.excludesFile']);
    if (set && set !== ours) {
      base = resolve(worktree, set);
      break;
    }
  }
  let theirs = '';
  try {
    theirs = readFileSync(base, 'utf8');
  } catch {
    /* none */
  }
  writeFileSync(ours, `${theirs && !theirs.endsWith('\n') ? `${theirs}\n` : theirs}# Sideboard kept these as this Mac has them (Run on a cloud note)\n${paths.map(excludeLine).join('\n')}\n`);
  return (await config(worktree, ['--worktree', 'core.excludesFile', ours])) !== null;
}

/**
 * Keep `paths` as they are on disk and out of commits in this worktree. The
 * index already holds the incoming versions. `env` keeps filters off.
 */
export async function holdFiles(worktree: string, paths: string[], env?: Record<string, string>): Promise<boolean> {
  if (!paths.length) return true;
  const gitDir = linkedGitDir(worktree);
  if (!gitDir) return false;
  const tracked = new Set((await quietGit(worktree, ['ls-files', '-z'])).out.split('\0'));
  const kept = paths.filter((p) => tracked.has(p));
  if (kept.length && !(await quietGit(worktree, ['update-index', '--skip-worktree', '-z', '--stdin'], nulEnded(kept), env)).ok) return false;
  const removed = paths.filter((p) => !tracked.has(p) && lstatSync(join(worktree, p), { throwIfNoEntry: false }) !== undefined);
  const before = readRecord(gitDir);
  const held: Held = { kept: [...new Set([...before.kept, ...kept])], removed: [...new Set([...before.removed, ...removed])] };
  writeFileSync(join(gitDir, RECORD), JSON.stringify(held));
  return removed.length ? ignoreHere(worktree, gitDir, held.removed) : true;
}

/**
 * For a turn in a workspace that holds files back: a merge can be refused there
 * with a clean `git status`. No path is named, since the branch chose them.
 */
export async function heldFilesReminder(worktree: string): Promise<string | null> {
  const gitDir = existsSync(worktree) ? linkedGitDir(worktree) : null;
  if (!gitDir) return null;
  const { kept } = readRecord(gitDir);
  if (!kept.length) return null;
  const listed = (await quietGit(worktree, ['--literal-pathspecs', 'ls-files', '-v', '-z', '--', ...kept])).out.split('\0');
  if (!listed.some((l) => l.startsWith('S '))) return null;
  return [
    'Held files: Sideboard keeps some files in this workspace as this Mac had them, because they run by themselves (settings, hooks, tool config). The index has the branch’s versions, marked skip-worktree, so `git status` does not show them.',
    'If a merge, pull or checkout is refused with "local changes would be overwritten" (or "not uptodate") while `git status` looks clean, this is why. `git ls-files -v | grep "^S"` lists them.',
    'Taking the branch’s version makes it run on this Mac: show the person what differs (`git show :<file> | diff <file> -`) and ask first. Once they agree: `git update-index --no-skip-worktree <file> && git restore <file>`, then merge. To keep this Mac’s copy, save it before and put it back after.',
  ].join('\n');
}
