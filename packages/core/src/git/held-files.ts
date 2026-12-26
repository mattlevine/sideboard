import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { execa } from 'execa';

/**
 * Files a workspace keeps at this Mac's versions after Run on a cloud note
 * (docs/system/self-hosted-cloud.md §25.9, C5): how they stay out of commits,
 * and what that workspace's agent is told about them.
 */

/** In the worktree's own git folder, so it goes when the worktree does. */
const RECORD = 'sideboard-held.json';
/** Around Sideboard's lines in the shared `info/exclude`; the rest of the file is the person's. */
const BEGIN = '# Sideboard held (Run on a cloud note), until its workspace is archived';
const END = '# Sideboard held end';
/** What v0.1.399 left in a worktree's git folder to ignore there alone. */
const OLD_EXCLUDE = 'sideboard-exclude';

/** Git with no hooks and no file monitor: nothing of a checkout's runs here. */
export async function quietGit(cwd: string, args: string[], input?: string, env?: Record<string, string>): Promise<{ ok: boolean; out: string }> {
  const r = await execa('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { cwd, reject: false, stripFinalNewline: false, ...(input !== undefined ? { input } : {}), ...(env ? { env } : {}) });
  return { ok: r.exitCode === 0, out: String(r.stdout ?? '') };
}

const nulEnded = (paths: string[]) => paths.map((p) => `${p}\0`).join('');

/** The configured filters that have a setting whose key matches. */
export async function filterNames(cwd: string, pattern = '^filter\\.'): Promise<string[]> {
  const keys = (await quietGit(cwd, ['config', '--name-only', '-z', '--get-regexp', pattern])).out.split('\0');
  return [...new Set(keys.flatMap((k) => (k.lastIndexOf('.') > 6 ? [k.slice(7, k.lastIndexOf('.'))] : [])))];
}

/**
 * Every filter the person has configured (LFS included) switched off, for the
 * commands that write the branch's files: a smudge command can be a script in
 * the checkout, which by then is the branch's. An LFS file arrives as its pointer.
 * `keep` names filters left on.
 */
export async function filtersOff(cwd: string, keep: string[] = []): Promise<Record<string, string>> {
  const names = await filterNames(cwd);
  // Through the environment, not `-c`: a driver's name may hold any character.
  const env: Record<string, string> = {};
  let n = Number(process.env.GIT_CONFIG_COUNT) || 0;
  for (const name of names.filter((name) => !keep.includes(name))) {
    for (const [key, value] of [['smudge', ''], ['clean', ''], ['process', ''], ['required', 'false']] as const) {
      env[`GIT_CONFIG_KEY_${n}`] = `filter.${name}.${key}`;
      env[`GIT_CONFIG_VALUE_${n++}`] = value;
    }
  }
  return Object.keys(env).length ? { ...env, GIT_CONFIG_COUNT: String(n) } : {};
}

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

/** A gitignore line for exactly this path. */
const excludeLine = (path: string) => `/${path.replace(/[*?[\]\\]/g, '\\$&').replace(/ $/, '\\ ')}`;

/** The git folder a repo's worktrees share, or null outside one. */
async function sharedGitDir(cwd: string): Promise<string | null> {
  if (!existsSync(cwd)) return null;
  const at = (await quietGit(cwd, ['rev-parse', '--git-common-dir'])).out.trim();
  return at ? resolve(cwd, at) : null;
}

function worktreeGitDirs(common: string): string[] {
  try {
    return readdirSync(join(common, 'worktrees')).map((name) => join(common, 'worktrees', name));
  } catch {
    return [];
  }
}

/** The deleted files a worktree still holds: on disk and untracked. Null where its folder cannot be read. */
async function stillHeld(gitDir: string, removed: string[]): Promise<string[] | null> {
  let worktree: string;
  try {
    worktree = dirname(resolve(gitDir, readFileSync(join(gitDir, 'gitdir'), 'utf8').trim()));
  } catch {
    return null;
  }
  if (!existsSync(join(worktree, '.git'))) return null;
  const listed = await quietGit(worktree, ['--literal-pathspecs', 'ls-files', '-z', '--', ...removed]);
  if (!listed.ok) return null;
  const tracked = new Set(listed.out.split('\0'));
  return removed.filter((p) => !tracked.has(p) && lstatSync(join(worktree, p), { throwIfNoEntry: false }) !== undefined);
}

/** The files a workspace holds now: still marked, or deleted by the branch and still here. */
export async function heldNow(worktree: string): Promise<string[]> {
  const gitDir = linkedGitDir(worktree);
  if (!gitDir) return [];
  const { kept, removed } = readRecord(gitDir);
  let marked: string[] = [];
  if (kept.length) {
    const listed = await quietGit(worktree, ['--literal-pathspecs', 'ls-files', '-v', '-z', '--', ...kept]);
    if (!listed.ok) throw new Error('Git could not list the files this workspace holds');
    marked = listed.out.split('\0').filter((l) => l.startsWith('S ')).map((l) => l.slice(2));
  }
  const untracked = removed.length ? await stillHeld(gitDir, removed) : [];
  if (!untracked) throw new Error('Git could not list the files this workspace holds');
  return [...marked, ...untracked];
}

/** Replace Sideboard's lines in the shared `info/exclude` with `paths`. */
function writeBlock(common: string, paths: string[]): void {
  const file = join(common, 'info', 'exclude');
  let body = '';
  try {
    body = readFileSync(file, 'utf8');
  } catch {
    /* none */
  }
  const lines = body.split('\n');
  const from = lines.lastIndexOf(BEGIN);
  const to = from < 0 ? -1 : lines.indexOf(END, from);
  const rest = to < 0 ? body : [...lines.slice(0, from), ...lines.slice(to + 1)].join('\n');
  // A name with a newline would be two lines, the second one any pattern at all.
  const names = paths.filter((p) => !/[\r\n]/.test(p)).map(excludeLine);
  const next = names.length ? `${rest && !rest.endsWith('\n') ? `${rest}\n` : rest}${[BEGIN, ...names, END, ''].join('\n')}` : rest;
  if (next === body) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, next);
}

/**
 * A deleted file a workspace holds is ignored through the shared
 * `info/exclude`, the only one git reads, for as long as some workspace holds
 * it: until it is archived, or the file is gone or tracked again there.
 */
async function syncExcludes(common: string): Promise<void> {
  const held = new Set<string>();
  for (const gitDir of worktreeGitDirs(common)) {
    const record = readRecord(gitDir);
    if (!record.removed.length) continue;
    const still = await stillHeld(gitDir, record.removed);
    if (!still) continue;
    if (still.length < record.removed.length) writeFileSync(join(gitDir, RECORD), JSON.stringify({ ...record, removed: still }));
    for (const path of still) held.add(path);
  }
  writeBlock(common, [...held].sort());
}

/** The keys of a config file; null where it cannot be read. */
async function keysOf(common: string, file: string): Promise<string[] | null> {
  if (!existsSync(file)) return [];
  const r = await quietGit(common, ['config', '--file', file, '--list', '--name-only', '-z']);
  return r.ok ? r.out.split('\0').filter(Boolean) : null;
}

/**
 * v0.1.399 ignored a held file through a per-worktree `core.excludesFile`,
 * which turns on `extensions.worktreeConfig`; go-git refuses to open such a
 * repo. Undone only where the file it left shows that Sideboard did it, and
 * only if nothing else uses per-worktree config by now.
 */
async function retireWorktreeConfig(common: string): Promise<void> {
  const marked = worktreeGitDirs(common).filter((dir) => existsSync(join(dir, OLD_EXCLUDE)));
  if (!marked.length) return;
  for (const gitDir of marked) {
    const file = join(gitDir, 'config.worktree');
    const set = await config(common, ['--file', file, '--get', 'core.excludesFile']);
    if (set?.endsWith(`/worktrees/${basename(gitDir)}/${OLD_EXCLUDE}`)) await config(common, ['--file', file, '--unset', 'core.excludesFile']);
  }
  const main = join(common, 'config.worktree');
  const mains = await keysOf(common, main);
  const others = await Promise.all(worktreeGitDirs(common).map((dir) => keysOf(common, join(dir, 'config.worktree'))));
  // The main checkout's own two were moved there to turn the extension on: they go back.
  if (mains?.every((k) => k === 'core.bare' || k === 'core.worktree') && others.every((keys) => keys?.length === 0)) {
    const shared = join(common, 'config');
    for (const key of mains) {
      const value = await config(common, ['--file', main, '--get', key]);
      if (value !== null && (await config(common, ['--file', shared, '--get', key])) === null) await config(common, ['--file', shared, key, value]);
      await config(common, ['--file', main, '--unset', key]);
    }
    await config(common, ['--file', shared, '--unset-all', 'extensions.worktreeConfig']);
  }
  for (const gitDir of marked) rmSync(join(gitDir, OLD_EXCLUDE), { force: true });
}

/** Put a repo's held-file state right. Never fails what it is called from. */
export async function tidyHeld(cwd: string): Promise<void> {
  try {
    const common = await sharedGitDir(cwd);
    if (!common) return;
    await retireWorktreeConfig(common);
    await syncExcludes(common);
  } catch {
    /* the next turn, commit or archive tries again */
  }
}

/**
 * Keep `paths` as they are on disk and out of commits in this worktree. The
 * index already holds the incoming versions. `env` keeps filters off.
 */
export async function holdFiles(worktree: string, paths: string[], env?: Record<string, string>): Promise<boolean> {
  if (!paths.length) return true;
  const gitDir = linkedGitDir(worktree);
  const common = await sharedGitDir(worktree);
  if (!gitDir || !common) return false;
  const tracked = new Set((await quietGit(worktree, ['ls-files', '-z'])).out.split('\0'));
  const kept = paths.filter((p) => tracked.has(p));
  if (kept.length && !(await quietGit(worktree, ['update-index', '--skip-worktree', '-z', '--stdin'], nulEnded(kept), env)).ok) return false;
  const removed = paths.filter((p) => !tracked.has(p) && lstatSync(join(worktree, p), { throwIfNoEntry: false }) !== undefined);
  const before = readRecord(gitDir);
  const held: Held = { kept: [...new Set([...before.kept, ...kept])], removed: [...new Set([...before.removed, ...removed])] };
  writeFileSync(join(gitDir, RECORD), JSON.stringify(held));
  await syncExcludes(common);
  return true;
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
