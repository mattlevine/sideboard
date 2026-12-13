/**
 * The patch a pull request head would merge: `git patch-id --verbatim` of the
 * diff from the head's merge base with the forge's base tip to the head. A
 * clean rebase onto a moved base keeps it; an added commit, an edited hunk, a
 * whitespace change, a submodule pointer change, or a conflict resolution that
 * changes the diff does not. The merge gate uses it to carry a Merge answer
 * from the approved head to a rebased one (`merge-gate.ts`).
 */
import { execFileSync } from 'node:child_process';

const SHA = /^[0-9a-f]{7,64}$/i;
/** Enough for any reviewable PR; a bigger diff fails closed (the gate asks again). */
const MAX_DIFF_BYTES = 256 * 1024 * 1024;
const TIMEOUT_MS = 20_000;

/**
 * Variables that would point git at another repo or reshape the diff. The rest
 * stay: Sideboard's git auth rides on `GIT_CONFIG_*` and the askpass helpers.
 */
const DROP_ENV = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_DIFF_OPTS',
  'GIT_EXTERNAL_DIFF',
]);

function gitEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !DROP_ENV.has(key)));
  // Never block on a credential or SSH prompt inside the MCP server (as `git/run.ts`).
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: env.GIT_ASKPASS || 'echo',
    SSH_ASKPASS: env.SSH_ASKPASS || 'echo',
    GIT_SSH_COMMAND: env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes -o ConnectTimeout=15',
    GCM_INTERACTIVE: 'never',
  };
}

function git(cwd: string, args: string[], input?: Buffer): Buffer | null {
  try {
    return execFileSync('git', args, {
      cwd,
      env: gitEnv(),
      input,
      maxBuffer: MAX_DIFF_BYTES,
      timeout: TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

const text = (out: Buffer | null): string => out?.toString('utf8').trim() ?? '';

const hasCommit = (cwd: string, sha: string): boolean =>
  git(cwd, ['cat-file', '-e', `${sha}^{commit}`]) !== null;

/**
 * The base branch's tip as the forge reports it now (`git ls-remote origin`),
 * fetched when this clone does not have it yet. A stale local `origin/<base>`
 * never stands in for it. '' when the forge cannot be read or the commit is
 * still missing after the fetch.
 */
export function mergeBaseTip(cwd: string, base: string): string {
  const name = base.trim();
  if (!cwd.trim() || !name) return '';
  const ref = `refs/heads/${name}`;
  const line = text(git(cwd, ['ls-remote', '--quiet', 'origin', ref]))
    .split('\n')
    .find((l) => l.endsWith(`\t${ref}`));
  const tip = line?.split('\t')[0] ?? '';
  if (!SHA.test(tip)) return '';
  if (hasCommit(cwd, tip)) return tip;
  git(cwd, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', ref]);
  return hasCommit(cwd, tip) ? tip : '';
}

/**
 * The patch id of `head` against its merge base with `tip` (`mergeBaseTip`),
 * read in the clone at `cwd`. `--verbatim` keeps whitespace, so a re-indent is
 * a different patch; git before 2.39 lacks it and fails, which asks again.
 * Null when it cannot be read: the head is not in this clone (gc'd or
 * force-pushed away), the diff is empty, or git fails. Null always means
 * "ask again".
 */
export function mergePatchId(cwd: string, tip: string, head: string): string | null {
  // SHA.test also keeps a value like `-x` from reading as an option.
  if (!SHA.test(tip) || !SHA.test(head)) return null;
  // tip...head diffs from their merge base. --binary so two different binary edits never hash
  // the same; submodule pointers always show, whatever diff.ignoreSubmodules says.
  const diff = git(cwd, [
    '-c',
    'diff.ignoreSubmodules=none',
    'diff',
    '--binary',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--ignore-submodules=none',
    `${tip}...${head}`,
  ]);
  if (!diff?.length) return null;
  const id = text(git(cwd, ['patch-id', '--verbatim'], diff)).split(/\s+/)[0] ?? '';
  return SHA.test(id) ? id : null;
}
