import { dirname } from 'node:path';
import { maskTokens } from '../github/credentials.js';
import type { AgentSpawner } from './agent-spawner.js';
import { DEFAULT_GIT_BASE, gitHelperConfig } from './checkout.js';

/**
 * Before a prompt automation fires, its workspace's checkout goes back to the
 * repository's default branch (docs/system/cloud-automations-prompts.md).
 *
 * The kept checkout is not trusted: an earlier run's agent had a shell in it.
 * `.git` is made again, so no setting, hook, exclude or attributes file, index
 * flag, replaced ref or rewritten remote of the old one is read again, and no
 * object is used under a name its content does not have: commits, tags and
 * stashes are fetched out of the old one, which names each by what it holds.
 * The agent's own git settings are not read either.
 *
 * Nothing of the person's is thrown away: uncommitted and untracked files are
 * stashed, a commit that only that checkout holds gets a `sideboard/kept-…`
 * branch, and what cannot be stashed is moved to `.sideboard-left` in the
 * agent's home. Files the repository itself ignores (dependencies, env files)
 * stay where they are, except those a tool would run or obey on its own, and
 * all of them for a run with a command inside the checkout (`clean`).
 *
 * It runs as uid `agent`, with that user's own reach into the checkout. Source
 * text because it is handed to `node -e`: it uses only Node.
 */
export const RESET = String.raw`
const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process');
const root = process.argv[1], job = JSON.parse(process.argv[2]);
const done = (out) => { process.stdout.write(JSON.stringify(out) + '\n'); process.exit(0); };
const fail = (step, r) => {
  const lines = String((r && (r.stderr || (r.error && r.error.message))) || '').trim().split('\n');
  const why = lines.filter((l) => /^(fatal|error):/.test(l)).pop() || lines.pop();
  done({ ok: false, error: step + (why ? ': ' + why.slice(0, 250) : '') });
};
// The agent's own settings, excludes and replaced refs are not obeyed here.
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', XDG_CONFIG_HOME: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1' };
const git = (args, cwd = root) => cp.spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'user.name=Sideboard', '-c', 'user.email=sideboard@localhost', ...args], { cwd, env, encoding: 'utf8', maxBuffer: 134217728 });
const ok = (args) => git(args).status === 0;
const need = (step, args, cwd) => { const r = git(args, cwd); if (r.status !== 0) fail(step, r); return r.stdout.trim(); };
const list = (args) => { const r = git(args); return r.status === 0 ? r.stdout.split('\0').filter(Boolean) : []; };
const at = (p) => { try { return fs.lstatSync(p); } catch { return null; } };
const rm = (p) => fs.rmSync(p, { recursive: true, force: true });

// Where what cannot be stashed goes: the agent's home, so it is not in the run's way.
const left = path.join(env.HOME || path.dirname(root), '.sideboard-left', job.stamp);
let moved = 0;
const moveAside = (rel) => {
  const from = path.join(root, rel), to = path.join(left, rel);
  if (!at(from)) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  rm(to);
  try { fs.renameSync(from, to); } catch (e) {
    if (e.code !== 'EXDEV') fail('a file left there could not be moved aside', { stderr: e.message });
    fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    rm(from);
  }
  moved++;
};

if (!at(root)) done({ ok: false, error: 'this workspace has no checkout' });
const dot = path.join(root, '.git'), old = path.join(root, '.git-before-run'), next = path.join(root, '.git-next');
// A rebuild the machine stopped in: the old one is still the real one.
if (!at(dot) && at(old)) fs.renameSync(old, dot);
rm(old); rm(next);
// A .git that is a file or a link points somewhere else.
if (at(dot) && !at(dot).isDirectory()) rm(dot);
let had = Boolean(at(dot));
const read = (key) => { const r = git(['config', '--file', path.join(dot, 'config'), '--get', key], path.dirname(root)); return r.status === 0 ? r.stdout.trim() : ''; };
const url = job.url || (had ? read('remote.origin.url') : '');
if (!url) done({ ok: false, error: 'this workspace has no record of its repository' });
const identity = had ? ['user.name', 'user.email'].map((key) => [key, read(key)]).filter(([, value]) => value) : [];

need('a new repository could not be made', ['init', '-q', '--bare', '--template=', next], path.dirname(root));
const nextGit = (args) => git(['--git-dir=' + next, ...args], path.dirname(root));
let head = '', stashes = [];
if (had) {
  // Only what is written here is read from the old one while it is fetched from.
  rm(path.join(dot, 'config'));
  fs.writeFileSync(path.join(dot, 'config'), '[core]\n\trepositoryformatversion = 0\n[uploadpack]\n\tallowAnySHA1InWant = true\n');
  rm(path.join(dot, 'objects', 'info', 'alternates'));
  rm(path.join(dot, 'info', 'grafts'));
  try { head = fs.readFileSync(path.join(dot, 'HEAD'), 'utf8').trim(); } catch {}
  const log = git(['--git-dir=' + dot, 'log', '-g', '--format=%H%x09%gs', 'refs/stash'], path.dirname(root));
  stashes = log.status === 0 ? log.stdout.split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('\t')), l.slice(l.indexOf('\t') + 1)]) : [];
  const detached = /^[0-9a-f]{40,64}$/.test(head) ? [head] : [];
  const fetched = nextGit(['fetch', '-q', '--no-tags', dot, '+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*', ...stashes.map(([sha]) => sha), ...detached]);
  if (fetched.status !== 0) {
    // It holds something that is not what it says. Kept whole, and not read again.
    moveAside('.git');
    had = false; head = ''; stashes = [];
    rm(next);
    need('a new repository could not be made', ['init', '-q', '--bare', '--template=', next], path.dirname(root));
  }
}
const branchRef = head.startsWith('ref: refs/heads/') ? head.slice(5) : '';
if (branchRef) nextGit(['symbolic-ref', 'HEAD', branchRef]);
else if (/^[0-9a-f]{40,64}$/.test(head)) nextGit(['update-ref', '--no-deref', 'HEAD', head]);
nextGit(['config', 'core.bare', 'false']);
nextGit(['config', 'core.logallrefupdates', 'true']);
if (at(dot)) fs.renameSync(dot, old);
fs.renameSync(next, dot);
rm(old);
need('the repository could not be set up', ['config', 'remote.origin.url', url]);
need('the repository could not be set up', ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
for (const [key, value] of identity) need('the repository could not be set up', ['config', key, value]);
// A new index: every file is compared by what it holds.
git(['read-tree', 'HEAD']);
for (const [sha, subject] of stashes.reverse()) git(['stash', 'store', '-m', subject, sha]);

// What the last run's folder laid here is the Mac's, not work of the run's.
for (const rel of job.laid || []) if (!ok(['checkout', '-q', 'HEAD', '--', ':(literal)' + rel])) rm(path.join(root, rel));

let stashed = false;
const stash = () => {
  if (!need('the checkout could not be read', ['status', '--porcelain', '--untracked-files=all'])) return;
  // One nothing can be stashed from (only a repository inside it) is left for the move below.
  const r = git(['stash', 'push', '-q', '--include-untracked', '-m', job.message]);
  if (r.status !== 0 && ok(['rev-parse', '-q', '--verify', 'HEAD'])) fail('the files left there could not be stashed', r);
  stashed = stashed || r.status === 0;
};
if (ok(['rev-parse', '-q', '--verify', 'HEAD'])) stash();

const remote = ['-c', 'credential.helper=', '-c', job.helper];
need('the repository could not be fetched', [...remote, 'fetch', '-q', '--prune', 'origin']);
git([...remote, 'remote', 'set-head', 'origin', '--auto']);
const originHead = need('the default branch is not known', ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']);
const branch = originHead.replace(/^origin\//, '');
const kept = [];
const keep = (from) => {
  // Named for the commit too, so one already kept under that name is this one.
  const name = 'sideboard/kept-' + job.stamp + '-' + need('a commit left there could not be read', ['rev-parse', '--short=10', from]);
  need('a commit left there could not be kept', ['branch', '-f', name, from]);
  kept.push(name);
};
// A detached commit that no branch or tag holds. Only those: the stash just made holds HEAD too, and it can be dropped.
if (!ok(['symbolic-ref', '-q', 'HEAD']) && ok(['rev-parse', '-q', '--verify', 'HEAD']) && !git(['for-each-ref', '--count=1', '--contains', 'HEAD', 'refs/heads', 'refs/remotes', 'refs/tags']).stdout.trim()) keep('HEAD');
// Commits on the default branch that GitHub does not have.
const local = 'refs/heads/' + branch, theirs = 'refs/remotes/origin/' + branch;
if (ok(['rev-parse', '-q', '--verify', local]) && !ok(['merge-base', '--is-ancestor', local, theirs])) keep(local);
need('the default branch could not be checked out', ['checkout', '-q', '-f', '-B', branch, theirs]);
git(['branch', '-q', '--set-upstream-to=origin/' + branch, branch]);

// An untracked .gitignore can hide itself and what is beside it. The shallowest first: one may hide another.
const ignores = list(['ls-files', '-o', '-z', '--', ':(glob)**/.gitignore']).sort((a, b) => a.split('/').length - b.split('/').length);
for (const rel of ignores) {
  const dir = path.dirname(rel);
  if (dir === '.' || !ok(['check-ignore', '-q', '--', dir])) moveAside(rel);
}
// What a submodule's folder holds is read by nothing above. Setup, which may have filled it, then runs again.
let resetup = false;
for (const line of list(['ls-files', '-s', '-z'])) {
  if (!line.startsWith('160000 ')) continue;
  const rel = line.slice(line.indexOf('\t') + 1);
  if (!at(path.join(root, rel))?.isDirectory() || fs.readdirSync(path.join(root, rel)).length === 0) continue;
  moveAside(rel);
  fs.mkdirSync(path.join(root, rel));
  resetup = true;
}
stash();
// A repository inside the checkout is not stashed.
for (const line of list(['status', '--porcelain', '-z', '--untracked-files=all'])) if (line.startsWith('?? ')) moveAside(line.slice(3).replace(/\/$/, ''));
// Ignored by the repository, and still run or obeyed by a tool without being asked.
const AUTO = /(^|\/)(\.claude|\.codex)\/|(^|\/)(CLAUDE\.local\.md|AGENTS\.override\.md|\.mcp\.json|\.envrc)$/;
for (const rel of list(['ls-files', '-o', '-i', '--exclude-standard', '-z'])) {
  if (/(^|\/)__pycache__\/|\.pyc$/.test(rel)) rm(path.join(root, rel));
  else if (AUTO.test(rel) && !/(^|\/)node_modules\//.test(rel)) moveAside(rel);
}
if (job.clean) for (const rel of list(['ls-files', '-o', '-i', '--exclude-standard', '--directory', '-z'])) moveAside(rel.replace(/\/$/, ''));
if (need('the checkout could not be read', ['status', '--porcelain', '--untracked-files=all'])) done({ ok: false, error: 'files left there could not be cleared' });
done({ ok: true, branch, stashed, kept, ...(moved ? { moved, left } : {}), ...(resetup ? { resetup } : {}) });
`;

export type ResetAnswer = { ok: true; branch: string; stashed: boolean; kept: string[]; moved?: number; left?: string; resetup?: boolean } | { ok: false; error: string };

export const RESET_STASH_MESSAGE = 'sideboard: left by the previous run of this automation';
export const RESET_TIMEOUT_MS = 5 * 60_000;

export type ResetInput = {
  spawner: AgentSpawner;
  checkoutDir: string;
  /** Base env, the launch's GitHub placeholder and the proxy's trust. */
  env: Record<string, string>;
  gitBase?: string | undefined;
  /** `owner/name`: the remote is set to it, whatever the kept checkout says. */
  repo?: string | undefined;
  /** Files the last run's folder laid in the checkout, relative to it. */
  laid?: string[] | undefined;
  /** Move aside what the repository ignores too: a command there must not run on it. */
  clean?: boolean | undefined;
  now: number;
  timeoutMs?: number | undefined;
};

export async function resetCheckout(input: ResetInput): Promise<ResetAnswer> {
  const base = input.gitBase ?? DEFAULT_GIT_BASE;
  const job = {
    message: RESET_STASH_MESSAGE,
    stamp: new Date(input.now).toISOString().replace(/\D/g, '').slice(0, 14),
    helper: gitHelperConfig(base),
    ...(input.repo ? { url: `${base}${input.repo}.git` } : {}),
    ...(input.laid?.length ? { laid: input.laid } : {}),
    ...(input.clean ? { clean: true } : {}),
  };
  const proc = input.spawner.spawn({
    argv: [process.execPath, '-e', RESET, input.checkoutDir, JSON.stringify(job)],
    env: { ...input.env, GIT_TERMINAL_PROMPT: '0' },
    cwd: dirname(input.checkoutDir),
  });
  let out = '';
  proc.stdout.on('data', (d: Buffer) => (out = `${out}${d.toString('utf8')}`.slice(-10_000)));
  proc.stderr.resume();
  const read = new Promise<void>((resolve) => void proc.stdout.once('end', resolve).once('close', resolve).once('error', () => resolve()));
  let timer: NodeJS.Timeout | undefined;
  const slow = await Promise.race([
    Promise.all([proc.exit, read]).then(() => false),
    new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(true), input.timeoutMs ?? RESET_TIMEOUT_MS))),
  ]);
  clearTimeout(timer);
  if (slow) {
    proc.kill('SIGKILL');
    return { ok: false, error: 'it took too long' };
  }
  try {
    const answer = JSON.parse(out.trim().split('\n').at(-1)!) as ResetAnswer;
    return answer.ok ? answer : { ok: false, error: maskTokens(answer.error) };
  } catch {
    return { ok: false, error: 'git could not be run there' };
  }
}

/** What the run's agent is told of what the reset set aside, or null when nothing was. */
export function resetNote(answer: ResetAnswer & { ok: true }): string | null {
  const parts = [
    answer.stashed ? 'uncommitted files an earlier run left here are stashed (`git stash list`)' : '',
    answer.kept.length ? `its unpushed commits are on ${answer.kept.join(', ')}` : '',
    answer.moved ? `what could not be stashed is in ${answer.left}` : '',
  ].filter(Boolean);
  return parts.length ? `[Sideboard: the checkout is back on ${answer.branch}; ${parts.join(', and ')}. Leave them unless the task asks for them.]` : null;
}
