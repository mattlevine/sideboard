/**
 * The patch a pull request head would merge: `git patch-id --stable` of the
 * diff from the head's merge base with the base branch to the head. A clean
 * rebase onto a moved base keeps it; an added commit, an edited hunk, or a
 * conflict resolution that changes the diff does not. The merge gate uses it
 * to carry a Merge answer from the approved head to a rebased one
 * (`merge-gate.ts`).
 */
import { execFileSync } from 'node:child_process';

const SHA = /^[0-9a-f]{7,64}$/i;
/** Enough for any reviewable PR; a bigger diff fails closed (the gate asks again). */
const MAX_DIFF_BYTES = 256 * 1024 * 1024;
const TIMEOUT_MS = 20_000;

/** The repo's own git, never an inherited GIT_DIR / GIT_INDEX_FILE from a hook. */
function gitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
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

/**
 * The base branch's commit as the clone at `cwd` knows it: the remote's copy
 * first (what the PR merges into), then a local branch. '' when neither exists.
 */
export function mergeBaseTip(cwd: string, base: string): string {
  const name = base.trim();
  if (!cwd.trim() || !name) return '';
  for (const ref of [`refs/remotes/origin/${name}`, `refs/heads/${name}`]) {
    const sha = text(git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]));
    if (sha) return sha;
  }
  return '';
}

/**
 * The stable patch id of `head` against its merge base with `tip`
 * (`mergeBaseTip`), read in the clone at `cwd`. Null when it cannot be read:
 * the head is not in this clone (gc'd or force-pushed away), the diff is
 * empty, or git fails. Null always means "ask again".
 */
export function mergePatchId(cwd: string, tip: string, head: string): string | null {
  // SHA.test also keeps a value like `-x` from reading as an option.
  if (!SHA.test(tip) || !SHA.test(head)) return null;
  // tip...head diffs from their merge base. --binary so two different binary edits never hash the same.
  const diff = git(cwd, ['diff', '--binary', '--no-color', '--no-ext-diff', '--no-textconv', `${tip}...${head}`]);
  if (!diff?.length) return null;
  const id = text(git(cwd, ['patch-id', '--stable'], diff)).split(/\s+/)[0] ?? '';
  return SHA.test(id) ? id : null;
}
