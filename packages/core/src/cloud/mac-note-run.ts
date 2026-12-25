import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { execa } from 'execa';
import { fetchOriginForWorktree, resolveDefaultBranch, resolveGithubRepoSlug } from '../git/worktree.js';
import { loadRepoSettings, runsOn, type RunScript } from '../hook/settings.js';
import { heldAmong } from '../mirror/held.js';
import { hookGuardPaths } from '../mirror/hook-guard.js';
import { inspectCheckout } from '../mirror/inspect.js';
import { diffTrees } from '../mirror/tree-ops.js';
import { isGlobalRepoPath } from '../store/global-workspace.js';
import { getDefaultAgent } from '../store/thread-option-defaults.js';
import { listThreads } from '../store/thread-store.js';
import { isRemovedWorkspace, listWorkspaces } from '../store/workspaces.js';
import { threadsSharingWorktree } from '../threads/chat-tabs.js';
import { isCowboyThread, isPrimaryCheckoutThread } from '../threads/cowboy.js';
import type { Thread } from '../types/thread.js';
import { noteText, visibleText, type CloudNote, type NotePreview } from './mac-note-wire.js';

/**
 * What Run on a cloud agent's note may do on the Mac
 * (docs/system/self-hosted-cloud.md §25.9, C5). The person's rule: it runs a
 * script from this Mac's own settings, after their tap, and nothing else.
 *
 * - The command is the one the project folder's `settings.toml` has under the
 *   note's script name. Never the branch's, and nothing the note says.
 * - The branch's commit is brought into a workspace without writing any file
 *   that runs by itself (`mirror/held.ts`: `.sideboard/`, `.conductor/`,
 *   `.claude/`, `.mcp.json`, git hooks and the rest). Those stay as they are.
 * - No branch setup, no auto-run, and no text is sent to any agent.
 *
 * What runs is still the branch's code: the script builds and starts it.
 */

export type NotePlan = NotePreview & { repoPath: string | null; sha: string; script: string; pinned: RunScript | null };

/** Git with no hooks and no file monitor: nothing of a checkout's runs here. */
async function git(cwd: string, args: string[], input?: string, env?: Record<string, string>): Promise<{ ok: boolean; out: string }> {
  const r = await execa('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { cwd, reject: false, stripFinalNewline: false, ...(input !== undefined ? { input } : {}), ...(env ? { env } : {}) });
  return { ok: r.exitCode === 0, out: String(r.stdout ?? '') };
}

/**
 * Every filter the person has configured (LFS included) switched off, for the
 * commands that write the branch's files: a smudge command can be a script in
 * the checkout, which by then is the branch's. An LFS file arrives as its pointer.
 */
async function filtersOff(cwd: string): Promise<Record<string, string>> {
  const keys = (await git(cwd, ['config', '--name-only', '-z', '--get-regexp', '^filter\\.'])).out.split('\0');
  const names = [...new Set(keys.flatMap((k) => (k.lastIndexOf('.') > 6 ? [k.slice(7, k.lastIndexOf('.'))] : [])))];
  // Through the environment, not `-c`: a driver's name may hold any character.
  const env: Record<string, string> = {};
  let n = Number(process.env.GIT_CONFIG_COUNT) || 0;
  for (const name of names) {
    for (const [key, value] of [['smudge', ''], ['clean', ''], ['process', ''], ['required', 'false']] as const) {
      env[`GIT_CONFIG_KEY_${n}`] = `filter.${name}.${key}`;
      env[`GIT_CONFIG_VALUE_${n++}`] = value;
    }
  }
  return names.length ? { ...env, GIT_CONFIG_COUNT: String(n) } : {};
}
const line = async (cwd: string, args: string[]) => (await git(cwd, args)).out.trim();
const isAncestor = async (cwd: string, a: string, b: string) => (await git(cwd, ['merge-base', '--is-ancestor', a, b])).ok;

async function heldBetween(checkout: string, from: string, to: string) {
  const co = await inspectCheckout(checkout);
  const store = { gitDir: co.commonDir };
  const changes = await diffTrees(store, from, to);
  const held = await heldAmong(store, changes, new Set(), to, await hookGuardPaths(co));
  return { changes, held: new Set(held.map((h) => h.path)) };
}

/** `origin/<default>` where there is one, else the local default branch. */
async function defaultRefOf(cwd: string, main: string): Promise<string> {
  const remote = `refs/remotes/origin/${main}`;
  return (await git(cwd, ['rev-parse', '--verify', '--quiet', remote])).ok ? remote : main;
}

type Bring = { problem: string } | { done: true } | { write: { path: string; added: boolean }[]; keep: string[] };

/** What moving a checkout to `sha` takes, or why it must be left alone. */
async function bringPlan(worktree: string, sha: string, defaultRef: string): Promise<Bring> {
  const head = await line(worktree, ['rev-parse', 'HEAD']);
  if (head === sha || (await isAncestor(worktree, sha, head))) return { done: true };
  // Only a checkout with nothing of its own is moved.
  if (!(await isAncestor(worktree, head, sha)) && !(await isAncestor(worktree, head, defaultRef))) {
    return { problem: 'That workspace has commits of its own that the note’s branch does not. Bring the branch in by hand, then tap Run.' };
  }
  const { changes, held } = await heldBetween(worktree, head, sha);
  const write = changes.filter((c) => !held.has(c.path)).map((c) => ({ path: c.path, added: c.status === 'A' }));
  const dirty = new Set((await git(worktree, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=no'])).out.split('\0').map((l) => l.slice(3)));
  const removed = new Set(changes.filter((c) => c.status === 'D').map((c) => c.path));
  const inTheWay = (path: string) => {
    if (existsSync(join(worktree, path))) return true;
    // A file or link of the person's own where the branch has a folder.
    const parts = path.split('/');
    return parts.slice(0, -1).some((_, i) => {
      const up = parts.slice(0, i + 1).join('/');
      const at = lstatSync(join(worktree, up), { throwIfNoEntry: false });
      return at !== undefined && !at.isDirectory() && !removed.has(up);
    });
  };
  const clash = write.filter((c) => dirty.has(c.path) || (c.added && inTheWay(c.path)));
  if (clash.length) return { problem: `That workspace has its own changes in ${clash.slice(0, 3).map((c) => visibleText(c.path, 80)).join(', ')}. Commit or remove them, then tap Run.` };
  return { write, keep: [...held] };
}

/** A gitignore line for exactly this path. */
const excludeLine = (path: string) => `/${path.replace(/[*?[\]\\]/g, '\\$&').replace(/ $/, '\\ ')}`;

/** A file the branch removed and this Mac keeps is untracked now: keep it out of `git add -A` too. */
async function excludeKept(worktree: string, paths: string[]): Promise<void> {
  if (!paths.length) return;
  const file = resolve(worktree, await line(worktree, ['rev-parse', '--git-path', 'info/exclude']));
  const have = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const add = paths.map(excludeLine).filter((l) => !have.split('\n').includes(l));
  if (!add.length) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${have && !have.endsWith('\n') ? '\n' : ''}# Sideboard kept these as this Mac has them (Run on a cloud note)\n${add.join('\n')}\n`);
}

/**
 * Move `worktree` to `sha`. Files that run by themselves are never written, and
 * are left out of commits there (`skip-worktree`), so committing everything
 * does not undo the branch's changes to them.
 */
export async function bringCommit(worktree: string, sha: string, defaultRef: string): Promise<string | null> {
  const plan = await bringPlan(worktree, sha, defaultRef);
  if ('problem' in plan) return plan.problem;
  if ('done' in plan) return null;
  const names = (paths: string[]) => paths.map((p) => `${p}\0`).join('');
  const restore = ['--literal-pathspecs', 'restore', '--source=HEAD', '--pathspec-from-file=-', '--pathspec-file-nul'];
  const env = await filtersOff(worktree);
  const run = async (args: string[], paths: string[]) => !paths.length || (await git(worktree, args, names(paths), env)).ok;
  const listed = async () => (await git(worktree, ['ls-files', '-v', '-z'])).out.split('\0').filter(Boolean);
  const changed = [...plan.write.map((w) => w.path), ...plan.keep];
  // A file kept back last time is unmarked while git updates it.
  const marked = new Set((await listed()).filter((l) => l.startsWith('S ')).map((l) => l.slice(2)));
  if (!(await run(['update-index', '--no-skip-worktree', '-z', '--stdin'], changed.filter((path) => marked.has(path))))) return 'Git could not update that workspace.';
  if (!(await git(worktree, ['reset', '--soft', sha], undefined, env)).ok) return 'Git could not move that workspace to the note’s commit.';
  if (!(await run([...restore, '--staged', '--worktree'], plan.write.map((w) => w.path)))) return 'Git could not write the branch’s files.';
  if (!(await run([...restore, '--staged'], plan.keep))) return 'Git could not record the files left as they are.';
  const tracked = new Set((await listed()).map((l) => l.slice(2)));
  if (!(await run(['update-index', '--skip-worktree', '-z', '--stdin'], plan.keep.filter((path) => tracked.has(path))))) return 'Git could not keep the held files out of commits.';
  await excludeKept(worktree, plan.keep.filter((path) => !tracked.has(path) && existsSync(join(worktree, path))));
  return null;
}

/** The workspace a note's script runs in: the one made for it before, else the newest on its branch. Never the project folder. */
async function targetFor(repo: string, branch: string, remembered: string | undefined): Promise<{ thread: Thread | null; repoPath: string | null }> {
  const isRepo = async (path: string) => (await resolveGithubRepoSlug(path).catch(() => null))?.toLowerCase() === repo.toLowerCase();
  const open = listThreads()
    .filter((t) => t.status !== 'archived' && t.worktreePath && existsSync(t.worktreePath) && !isGlobalRepoPath(t.repoPath) && !isRemovedWorkspace(t.repoPath) && !isCowboyThread(t) && !isPrimaryCheckoutThread(t))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  for (const thread of [...open.filter((t) => t.id === remembered), ...open.filter((t) => t.branchName === branch)]) {
    if (await isRepo(thread.repoPath)) return { thread, repoPath: thread.repoPath };
  }
  for (const project of listWorkspaces()) {
    if (!isGlobalRepoPath(project.path) && existsSync(project.path) && (await isRepo(project.path))) return { thread: null, repoPath: project.path };
  }
  return { thread: null, repoPath: null };
}

export async function planNote(row: { repo?: string; title: string }, note: CloudNote, remembered?: string): Promise<NotePlan> {
  const plan: NotePlan = { script: note.script, pinned: null, command: null, setup: null, sha: '', commit: note.sha, repoPath: null, target: { threadId: null, title: `a new workspace from ${note.branch}` }, held: [], problem: null, seen: '' };
  const stop = (problem: string): NotePlan => ({ ...plan, problem });
  if (!row.repo || !note.branch || !note.sha) return stop('Sideboard does not know which commit this note is about.');
  const { thread, repoPath } = await targetFor(row.repo, note.branch, remembered);
  if (!repoPath) return stop(`No project on this Mac is ${row.repo}. Add it, then tap Run.`);
  plan.repoPath = repoPath;
  if (thread) plan.target = { threadId: thread.id, title: thread.title };

  const main = await resolveDefaultBranch(repoPath);
  await fetchOriginForWorktree(repoPath, note.branch);
  plan.sha = await line(repoPath, ['rev-parse', '--verify', '--quiet', `${note.sha}^{commit}`]);
  if (!plan.sha || !(await isAncestor(repoPath, plan.sha, `refs/remotes/origin/${note.branch}`))) return stop(`Commit ${note.sha} is not on ${note.branch} on GitHub.`);
  const defaultRef = await defaultRefOf(repoPath, main);
  // The project folder's settings are the trusted ones, so it must hold none of the branch's own commits: on it, detached at it, or merged into it.
  const shared = await line(repoPath, ['merge-base', 'HEAD', plan.sha]);
  if (shared && !(await isAncestor(repoPath, shared, defaultRef))) {
    return stop(`Your project folder has commits of ${note.branch} checked out, so its settings may be that branch’s. Switch it to ${main}, then tap Run.`);
  }
  // And it must be on the default branch, or at a commit that branch has: any other branch may be another cloud agent's.
  const on = await line(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (on !== main && !(await isAncestor(repoPath, 'HEAD', defaultRef)) && !(await isAncestor(repoPath, 'HEAD', `refs/heads/${main}`))) {
    return stop(`Your project folder is on ${on === 'HEAD' ? 'a commit that is not in ' + main : on}, so Sideboard does not trust its settings. Switch it to ${main}, then tap Run.`);
  }
  for (const half of ['MERGE_HEAD', 'CHERRY_PICK_HEAD']) {
    if ((await git(repoPath, ['rev-parse', '--verify', '--quiet', half])).ok) return stop('Your project folder is in the middle of a merge or cherry-pick, so its settings may not be yours. Finish it, then tap Run.');
  }
  const settings = loadRepoSettings(repoPath);
  const script = settings?.runScripts.find((s) => s.name === note.script && runsOn(s, 'local'));
  plan.pinned = script ? { ...script, pinned: true } : null;
  plan.command = script?.command ?? null;
  plan.setup = settings?.setup?.trim() || null;

  const base = await line(repoPath, ['merge-base', defaultRef, plan.sha]);
  if (base) plan.held = [...(await heldBetween(repoPath, base, plan.sha)).held].map((p) => visibleText(p, 120));
  if (thread) {
    const bring = await bringPlan(thread.worktreePath, plan.sha, defaultRef);
    if ('problem' in bring) return stop(bring.problem);
  }
  plan.seen = createHash('sha256').update(JSON.stringify([plan.target.threadId, plan.command, plan.setup, plan.sha, note.script])).digest('hex').slice(0, 32);
  return plan;
}

export type NoteHost = {
  /** A workspace on the default branch, with no setup run and no prompt. */
  create(repoPath: string, title: string, branch: string): Promise<Thread>;
  /** The chat asks before it acts from now on: its checkout holds the cloud's work. */
  ask(threadId: string): Promise<void>;
  running(threadId: string, script: string): boolean;
  /** A turn is running or about to in this checkout. */
  busy(worktreePath: string): boolean;
  start(threadId: string, script: RunScript): Promise<void>;
  setup(threadId: string, command: string): Promise<void>;
};

export const defaultNoteHost: NoteHost = {
  create: async (repoPath, title, branch) => {
    const { createThread } = await import('../threads/create.js');
    return createThread({ sourceType: 'branch', sourceRef: branch, repoPath, agent: getDefaultAgent(), autonomy: 'default', title, reuseExisting: false });
  },
  ask: async (threadId) => {
    const { updateThread } = await import('../store/thread-store.js');
    updateThread(threadId, { autonomy: 'default' });
  },
  running: (threadId, script) => listThreads().find((t) => t.id === threadId)?.activeRuns?.some((r) => r.scriptName === script) === true,
  busy: (worktreePath) => threadsSharingWorktree(worktreePath).some((t) => t.status === 'running' || t.status === 'queued'),
  start: async (threadId, script) => {
    const { getOrchestrator } = await import('../orchestrator/orchestrator.js');
    await getOrchestrator().startDev(threadId, script.name, script);
  },
  setup: async (threadId, command) => {
    const { getOrchestrator } = await import('../orchestrator/orchestrator.js');
    // Not awaited past its start: its output is the workspace's Setup log.
    const run = getOrchestrator().runSetup(threadId, { stampLastError: false, command });
    run.catch(() => {});
    await Promise.race([run, new Promise((resolve) => setTimeout(resolve, 500))]);
  },
};

export type NoteAction = 'run' | 'setup';

/** Act on a plan the person just saw. `remember` keeps a new workspace for the next note. */
export async function runNotePlan(plan: NotePlan, action: NoteAction, host: NoteHost, remember: (threadId: string) => void): Promise<{ ok: boolean; message: string }> {
  const fail = (message: string) => ({ ok: false, message });
  if (plan.problem || !plan.repoPath) return fail(plan.problem ?? 'Nothing can run here.');
  if (action === 'run' && !plan.pinned) return fail(`This project’s settings on your Mac have no script named “${plan.script}”.`);
  if (action === 'setup' && !plan.setup) return fail('This project’s settings on your Mac have no setup script.');
  const main = await resolveDefaultBranch(plan.repoPath);
  let threadId = plan.target.threadId;
  let title = plan.target.title;
  let worktree: string | undefined;
  if (threadId) worktree = listThreads().find((t) => t.id === threadId)?.worktreePath;
  else {
    const made = await host.create(plan.repoPath, noteText(`Cloud: ${plan.script}`), main);
    ({ id: threadId, title, worktreePath: worktree } = made);
    remember(threadId);
  }
  if (!worktree) return fail('That workspace is gone.');
  if (action === 'run' && host.running(threadId, plan.script)) return fail(`“${plan.script}” is already running in “${title}”. Stop it, then tap Run.`);
  // Not under an agent's feet: its files would change while it works.
  if (host.busy(worktree)) return fail(`A turn is running in “${title}”. Wait for it to finish or stop it, then tap ${action === 'run' ? 'Run' : 'Run setup'}.`);
  await host.ask(threadId);
  const problem = await bringCommit(worktree, plan.sha, await defaultRefOf(worktree, main));
  if (problem) return fail(problem);
  if (action === 'setup') {
    await host.setup(threadId, plan.setup!);
    return { ok: true, message: `Setup started in “${title}”.` };
  }
  await host.start(threadId, plan.pinned!);
  return { ok: true, message: `Started “${plan.script}” in “${title}”.` };
}
