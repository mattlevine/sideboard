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
 * No uncommitted work or commit is lost: modified, staged and untracked files
 * are stashed (against the default branch when no commit is checked out), a
 * commit that only that checkout holds gets a `sideboard/kept-…` branch, what a
 * stash cannot hold is moved to `.sideboard-left` in the agent's home, and an
 * old `.git` with anything that could not be carried over goes there whole. The
 * last two such folders are kept. Files the repository itself ignores
 * (dependencies, env files) stay where they are, except those a tool would run
 * or obey on its own, and all of them for a run with a command inside the
 * checkout (`clean`). Local git settings, hooks and reflogs are not kept.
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
const git = (args, cwd = root, more = {}) => cp.spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'user.name=Sideboard', '-c', 'user.email=sideboard@localhost', ...args], { cwd, env: { ...env, ...more }, encoding: 'utf8', maxBuffer: 134217728 });
const ok = (args) => git(args).status === 0;
const need = (step, args, cwd) => { const r = git(args, cwd); if (r.status !== 0) fail(step, r); return r.stdout.trim(); };
const list = (args) => { const r = git(args); return r.status === 0 ? r.stdout.split('\0').filter(Boolean) : []; };
const at = (p) => { try { return fs.lstatSync(p); } catch { return null; } };
const rm = (p) => fs.rmSync(p, { recursive: true, force: true });

// Where what cannot be stashed goes: the agent's home, so it is not in the run's way.
const leftRoot = path.join(env.HOME || path.dirname(root), '.sideboard-left');
const left = path.join(leftRoot, job.stamp);
// A link a turn left in its place would send what is moved, and the pruning below, somewhere else.
for (const p of [leftRoot, left]) if (at(p) && !at(p).isDirectory()) rm(p);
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

// A folder without write permission cannot be emptied or moved: its owner's is given back. No link is followed.
const unlock = (dir) => {
  const stat = at(dir);
  if (!stat?.isDirectory()) return;
  if ((stat.mode & 0o700) !== 0o700) try { fs.chmodSync(dir, (stat.mode & 0o7777) | 0o700); } catch { return; }
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch {}
  for (const entry of entries) if (entry.isDirectory()) unlock(path.join(dir, entry.name));
};

if (!at(root)) done({ ok: false, error: 'this workspace has no checkout' });
unlock(root);
unlock(leftRoot);
const dot = path.join(root, '.git'), old = path.join(root, '.git-before-run'), next = path.join(root, '.git-next');
// A rebuild the machine stopped in: with no new one yet the old one is still the real one; else it is kept.
if (!at(dot) && at(old)) fs.renameSync(old, dot);
if (at(old)) moveAside('.git-before-run');
rm(next);
// A .git that is a file or a link points somewhere else.
if (at(dot) && !at(dot).isDirectory()) rm(dot);
const had = Boolean(at(dot));
const read = (key) => { const r = git(['config', '--file', path.join(dot, 'config'), '--get', key], path.dirname(root)); return r.status === 0 ? r.stdout.trim() : ''; };
const url = job.url || (had ? read('remote.origin.url') : '');
if (!url) done({ ok: false, error: 'this workspace has no record of its repository' });
const identity = had ? ['user.name', 'user.email'].map((key) => [key, read(key)]).filter(([, value]) => value) : [];

const init = () => need('a new repository could not be made', ['init', '-q', '--bare', '--template=', next], path.dirname(root));
init();
const nextGit = (args) => git(['--git-dir=' + next, ...args], path.dirname(root));
const minimal = (gitDir) => {
  rm(path.join(gitDir, 'config'));
  fs.writeFileSync(path.join(gitDir, 'config'), '[core]\n\trepositoryformatversion = 0\n[uploadpack]\n\tallowAnySHA1InWant = true\n');
};
const SHA = /^[0-9a-f]{40,64}$/;
const readLine = (file) => { try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; } };
const names = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
// A submodule's own repository goes with .git: whether one holds a commit no remote of it has. Every one
// is looked at, so none keeps settings that git would obey here.
const unpushed = (dir) => at(dir)?.isSymbolicLink() || names(dir).map((name) => {
  const sub = path.join(dir, name), stat = at(sub);
  // A link, or a commondir file, has git read somewhere else: not followed, and the old .git is kept.
  if (stat?.isSymbolicLink()) return true;
  if (!stat?.isDirectory()) return false;
  if (!at(path.join(sub, 'HEAD'))) return unpushed(sub);
  const elsewhere = Boolean(at(path.join(sub, 'commondir')));
  rm(path.join(sub, 'commondir'));
  minimal(sub);
  // Its branches, checkout and stash. One pinned at a release tag is not work done here.
  const r = git(['--git-dir=' + sub, 'rev-list', '-n1', '--branches', 'HEAD', '--glob=refs/stas[h]', '--not', '--remotes', '--tags'], path.dirname(root));
  const inner = unpushed(path.join(sub, 'modules'));
  return elsewhere || inner || r.status !== 0 || Boolean(r.stdout.trim());
}).some(Boolean);
let head = '', staged = '', stashes = [], others = [], lost = false;
// Submodule folders with nothing uncommitted in them: they are fetched again, not kept.
const unchanged = new Set();
if (had) {
  // Only what is written here is read from the old one while it is fetched from.
  rm(path.join(dot, 'commondir'));
  minimal(dot);
  // A shallow mark would leave commits behind without saying so.
  for (const rel of ['objects/info/alternates', 'info/grafts', 'shallow']) rm(path.join(dot, rel));
  head = readLine(path.join(dot, 'HEAD'));
  const oldGit = (args) => git(['--git-dir=' + dot, ...args], path.dirname(root));
  const log = oldGit(['log', '-g', '--format=%H%x09%gs', 'refs/stash']);
  stashes = log.status === 0 ? log.stdout.split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('\t')), l.slice(l.indexOf('\t') + 1)]) : [];
  others = [head, ...names(path.join(dot, 'worktrees')).map((n) => readLine(path.join(dot, 'worktrees', n, 'HEAD')))].filter((sha) => SHA.test(sha));
  // What is staged may be in no file: it is carried as a commit, and is the new index below.
  // With no index there is nothing staged, not everything removed.
  const tree = at(path.join(dot, 'index')) ? oldGit(['write-tree']) : null;
  const commit = tree && tree.status === 0 ? oldGit(['commit-tree', tree.stdout.trim(), '-m', 'staged']) : null;
  staged = commit && commit.status === 0 ? commit.stdout.trim() : '';
  const refs = oldGit(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/tags', 'refs/stash']);
  const listed = refs.stdout.split('\n').filter(Boolean).map((l) => l.split(' '));
  const want = [...stashes.map(([sha]) => sha), ...others, ...(staged ? [staged] : [])];
  const fetchOld = (specs) => nextGit(['fetch', '-q', '--no-tags', dot, ...specs]).status === 0;
  // One bad ref or object fails the whole fetch: each is then tried by itself.
  if (!fetchOld(['+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*', ...want])) {
    rm(next);
    init();
    for (const spec of [...listed.filter(([, ref]) => ref !== 'refs/stash').map(([, ref]) => '+' + ref + ':' + ref), ...want]) fetchOld([spec]);
  }
  const inModules = unpushed(path.join(dot, 'modules'));
  // Anything not carried over, a ref that could not be read included: the old one is then kept whole.
  const carried = [...listed.map(([sha]) => sha), ...want].every((sha) => nextGit(['cat-file', '-e', sha]).status === 0);
  lost = refs.status !== 0 || Boolean(refs.stderr.trim()) || !carried || inModules;
  // A submodule's folder is compared by a repository made here, which borrows the old one's objects and
  // reads its index for what is staged: no setting of the old one's is obeyed.
  const look = path.join(dot, 'sideboard-look');
  // The commit and path of each submodule, as ls-files or ls-tree lists them.
  const links = (text) => text.split('\0').map((l) => /^160000 (?:commit )?([0-9a-f]+)[^\t]*\t([\s\S]*)$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]);
  for (const [sha, rel] of links(oldGit(['ls-files', '-s', '-z']).stdout || '')) {
    const folder = path.join(root, rel), pointer = readLine(path.join(folder, '.git'));
    const own = pointer.startsWith('gitdir: ') ? path.resolve(folder, pointer.slice(8)) : '';
    if (!own.startsWith(path.join(dot, 'modules') + path.sep)) continue;
    rm(look);
    git(['init', '-q', '--bare', '--template=', look], path.dirname(root));
    const see = (args, more) => git(['--git-dir=' + look, '--work-tree=' + folder, ...args], folder, { GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(own, 'objects'), ...more });
    const tree = see(['ls-tree', '-r', '-z', sha]);
    // One with submodules of its own is kept: what is in those is not looked at.
    if (tree.status !== 0 || links(tree.stdout).length) continue;
    if (see(['update-ref', '--no-deref', 'HEAD', sha]).status !== 0 || see(['read-tree', sha]).status !== 0) continue;
    const r = see(['status', '--porcelain', '--untracked-files=all']);
    // What is staged there is only in the old .git, which is then kept: the files need not hold it.
    if (see(['diff-index', '--cached', '--quiet', sha], { GIT_INDEX_FILE: path.join(own, 'index') }).status !== 0) lost = true;
    else if (r.status === 0 && !r.stdout.trim()) unchanged.add(rel);
  }
  rm(look);
}
const branchRef = head.startsWith('ref: refs/heads/') ? head.slice(5) : '';
if (branchRef) nextGit(['symbolic-ref', 'HEAD', branchRef]);
else if (/^[0-9a-f]{40,64}$/.test(head)) nextGit(['update-ref', '--no-deref', 'HEAD', head]);
nextGit(['config', 'core.bare', 'false']);
nextGit(['config', 'core.logallrefupdates', 'true']);
if (at(dot)) fs.renameSync(dot, old);
fs.renameSync(next, dot);
if (lost) moveAside('.git-before-run'); else rm(old);
need('the repository could not be set up', ['config', 'remote.origin.url', url]);
need('the repository could not be set up', ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
for (const [key, value] of identity) need('the repository could not be set up', ['config', key, value]);
for (const [sha, subject] of stashes.reverse()) git(['stash', 'store', '-m', subject, sha]);

const born = () => ok(['rev-parse', '-q', '--verify', 'HEAD^{commit}']);
let stashed = false;
const stash = () => {
  if (!need('the checkout could not be read', ['status', '--porcelain', '--untracked-files=all'])) return;
  // One nothing can be stashed from (only a repository inside it) is left for the move below.
  const r = git(['stash', 'push', '-q', '--include-untracked', '-m', job.message]);
  if (r.status !== 0 && born()) fail('the files left there could not be stashed', r);
  stashed = stashed || r.status === 0;
};
// A submodule's folder is read by no stash, and its .git points into the old one, on which git status
// fails: it is moved aside first. Setup, which may have filled it, then runs again.
let resetup = false;
const emptyModules = () => {
  for (const line of list(['ls-files', '-s', '-z'])) {
    if (!line.startsWith('160000 ')) continue;
    const rel = line.slice(line.indexOf('\t') + 1);
    if (!at(path.join(root, rel))?.isDirectory() || fs.readdirSync(path.join(root, rel)).length === 0) continue;
    if (unchanged.has(rel)) rm(path.join(root, rel));
    else moveAside(rel);
    fs.mkdirSync(path.join(root, rel));
    resetup = true;
  }
};
const setAside = () => {
  // A new index: every file is compared by what it holds.
  if (!staged || !ok(['read-tree', staged])) git(['read-tree', 'HEAD']);
  // What the last run's folder laid here is the Mac's, not work of the run's.
  for (const rel of job.laid || []) if (!ok(['checkout', '-q', 'HEAD', '--', ':(literal)' + rel])) rm(path.join(root, rel));
  emptyModules();
  stash();
};
const early = born();
if (early) setAside();

const remote = ['-c', 'credential.helper=', '-c', job.helper];
need('the repository could not be fetched', [...remote, 'fetch', '-q', '--prune', 'origin']);
git([...remote, 'remote', 'set-head', 'origin', '--auto']);
const originHead = need('the default branch is not known', ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']);
const branch = originHead.replace(/^origin\//, '');
// With no commit of its own (a branch with none yet, or one that could not be read) nothing could be
// stashed, and the checkout below would write over the files: they are compared with the default branch.
if (!early) {
  need('the files left there could not be kept', ['update-ref', '--no-deref', 'HEAD', 'refs/remotes/' + originHead]);
  setAside();
}
const kept = [];
const keep = (from) => {
  // Named for the commit too, so one already kept under that name is this one.
  const name = 'sideboard/kept-' + job.stamp + '-' + need('a commit left there could not be read', ['rev-parse', '--short=10', from]);
  need('a commit left there could not be kept', ['branch', '-f', name, from]);
  kept.push(name);
};
// A detached commit that no branch or tag holds. Only those: the stash just made holds HEAD too, and it can be dropped.
const held = (from) => git(['for-each-ref', '--count=1', '--contains', from, 'refs/heads', 'refs/remotes', 'refs/tags']).stdout.trim();
if (!ok(['symbolic-ref', '-q', 'HEAD']) && born() && !held('HEAD')) keep('HEAD');
// Detached in another worktree of the old one.
for (const sha of others) if (ok(['cat-file', '-e', sha]) && !held(sha)) keep(sha);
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
emptyModules();
stash();
// A repository inside the checkout is not stashed.
for (const line of list(['status', '--porcelain', '-z', '--untracked-files=all'])) if (line.startsWith('?? ')) moveAside(line.slice(3).replace(/\/$/, ''));
// Ignored by the repository, and still run or obeyed by a tool without being asked.
const AUTO = /(^|\/)(\.claude|\.codex)\/|(^|\/)(CLAUDE\.local\.md|AGENTS\.override\.md|\.mcp\.json|\.envrc)$/;
for (const rel of list(['ls-files', '-o', '-i', '--exclude-standard', '-z'])) {
  if (/(^|\/)__pycache__\/|\.pyc$/.test(rel)) rm(path.join(root, rel));
  else if (AUTO.test(rel) && !/(^|\/)node_modules\//.test(rel)) moveAside(rel);
}
if (job.clean) for (const rel of list(['ls-files', '-o', '-i', '--exclude-standard', '--directory', '-z'])) {
  // Dependencies are installed again by setup: keeping them would fill the disk.
  if (/(^|\/)node_modules\/$/.test(rel)) rm(path.join(root, rel));
  else moveAside(rel.replace(/\/$/, ''));
}
// The newest one before this run's stays, and no older.
if (moved) for (const name of names(leftRoot).filter((n) => /^\d{14}$/.test(n) && n !== job.stamp).sort().slice(0, -1)) rm(path.join(leftRoot, name));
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
