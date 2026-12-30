import { dirname } from 'node:path';
import { maskTokens } from '../github/credentials.js';
import type { AgentSpawner } from './agent-spawner.js';
import { DEFAULT_GIT_BASE, gitHelperConfig } from './checkout.js';

/**
 * Before a prompt automation fires, its workspace's checkout goes back to the
 * repository's default branch (docs/system/cloud-automations-prompts.md).
 * Nothing is thrown away: uncommitted and untracked files are stashed, and a
 * commit that no branch on GitHub has keeps a `sideboard/kept-…` branch.
 * Ignored files (dependencies, env files) stay where they are.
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
const git = (args) => cp.spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'user.name=Sideboard', '-c', 'user.email=sideboard@localhost', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 67108864 });
const ok = (args) => git(args).status === 0;
const need = (step, args) => { const r = git(args); if (r.status !== 0) fail(step, r); return r.stdout.trim(); };
need('this workspace has no checkout', ['rev-parse', '--git-dir']);
// A lock a killed git left. No turn is running here, so an old one is nobody's.
const lock = path.resolve(root, need('no git folder', ['rev-parse', '--git-path', 'index.lock']));
try { if (Date.now() - fs.statSync(lock).mtimeMs > 600000) fs.rmSync(lock); } catch {}
// An unfinished merge stashes only once its files are staged, markers and all.
if (git(['ls-files', '-u']).stdout.trim()) need('the unfinished merge could not be staged', ['add', '-A']);
for (const op of ['merge', 'rebase', 'cherry-pick', 'revert']) git([op, '--quit']);
let stashed = false;
if (need('the checkout could not be read', ['status', '--porcelain', '--untracked-files=all'])) {
  need('the files left there could not be stashed', ['stash', 'push', '-q', '--include-untracked', '-m', job.message]);
  stashed = true;
}
const remote = ['-c', 'credential.helper=', '-c', job.helper];
need('the repository could not be fetched', [...remote, 'fetch', '-q', '--prune', 'origin']);
git([...remote, 'remote', 'set-head', 'origin', '--auto']);
const head = need('the default branch is not known', ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']);
const branch = head.replace(/^origin\//, '');
const kept = [];
const keep = (from) => {
  // Named for the commit too, so one already kept under that name is this one.
  const name = 'sideboard/kept-' + job.stamp + '-' + need('a commit left there could not be read', ['rev-parse', '--short=10', from]);
  need('a commit left there could not be kept', ['branch', '-f', name, from]);
  kept.push(name);
};
// A detached commit that no branch or tag holds. Only those: the stash just made holds HEAD too, and it can be dropped.
if (!ok(['symbolic-ref', '-q', 'HEAD']) && !git(['for-each-ref', '--count=1', '--contains', 'HEAD', 'refs/heads', 'refs/remotes', 'refs/tags']).stdout.trim()) keep('HEAD');
// Commits on the default branch that GitHub does not have.
const local = 'refs/heads/' + branch, theirs = 'refs/remotes/origin/' + branch;
if (ok(['rev-parse', '-q', '--verify', local]) && !ok(['merge-base', '--is-ancestor', local, theirs])) keep(local);
need('the default branch could not be checked out', ['checkout', '-q', '-f', '-B', branch, theirs]);
git(['branch', '-q', '--set-upstream-to=origin/' + branch, branch]);
done({ ok: true, branch, stashed, kept });
`;

export type ResetAnswer = { ok: true; branch: string; stashed: boolean; kept: string[] } | { ok: false; error: string };

export const RESET_STASH_MESSAGE = 'sideboard: left by the previous run of this automation';
export const RESET_TIMEOUT_MS = 5 * 60_000;

export type ResetInput = {
  spawner: AgentSpawner;
  checkoutDir: string;
  /** Base env, the launch's GitHub placeholder and the proxy's trust. */
  env: Record<string, string>;
  gitBase?: string | undefined;
  now: number;
  timeoutMs?: number | undefined;
};

export async function resetCheckout(input: ResetInput): Promise<ResetAnswer> {
  const job = {
    message: RESET_STASH_MESSAGE,
    stamp: new Date(input.now).toISOString().replace(/\D/g, '').slice(0, 14),
    helper: gitHelperConfig(input.gitBase ?? DEFAULT_GIT_BASE),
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
  ].filter(Boolean);
  return parts.length ? `[Sideboard: the checkout is back on ${answer.branch}; ${parts.join(', and ')}. Leave them unless the task asks for them.]` : null;
}
