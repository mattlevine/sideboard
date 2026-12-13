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
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  return env;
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

/** The base branch as this clone knows it: the remote's copy first (what the PR merges into), then a local branch. */
function baseCommit(cwd: string, base: string): string {
  const name = base.trim();
  if (!name || name.startsWith('-') || /\s|\.\./.test(name)) return '';
  for (const ref of [`refs/remotes/origin/${name}`, `refs/heads/${name}`]) {
    const sha = text(git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]));
    if (sha) return sha;
  }
  return '';
}

/**
 * The stable patch id of `head` against its merge base with `base`, read in
 * the clone at `cwd`. Null when it cannot be read: the head is not in this
 * clone (gc'd or force-pushed away), the base branch is unknown, the diff is
 * empty, or git fails. Null always means "ask again".
 */
export function mergePatchId(cwd: string, head: string, base: string): string | null {
  if (!cwd.trim() || !SHA.test(head)) return null;
  const commit = text(git(cwd, ['rev-parse', '--verify', '--quiet', `${head}^{commit}`]));
  if (!commit) return null;
  const tip = baseCommit(cwd, base);
  if (!tip) return null;
  const mergeBase = text(git(cwd, ['merge-base', commit, tip]));
  if (!SHA.test(mergeBase)) return null;
  // --binary so two different binary edits never hash the same; no user diff drivers.
  const diff = git(cwd, ['diff', '--binary', '--no-color', '--no-ext-diff', '--no-textconv', mergeBase, commit]);
  if (!diff?.length) return null;
  const id = text(git(cwd, ['patch-id', '--stable'], diff)).split(/\s+/)[0] ?? '';
  return SHA.test(id) ? id : null;
}
