import { appendFileSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { git } from './run.js';

/** Worktree-local ignore — agents must not commit Sideboard scratch. */
export const WORKTREE_SIDEBOARD_EXCLUDE = '.sideboard/';
export const WORKTREE_CONTEXT_EXCLUDE = '.context/';

const EXCLUDE_COMMENT = '# Sideboard worktree scratch — do not commit';

function excludeHasLine(body: string, ...needles: string[]): boolean {
  return body.split(/\r?\n/).some((line) => needles.includes(line.trim()));
}

/** Add `line` to a git folder's `info/exclude`, unless one of `same` is already there. */
function addExclude(gitDir: string, line: string, same: string[]): void {
  const excludePath = join(gitDir, 'info', 'exclude');
  mkdirSync(dirname(excludePath), { recursive: true });
  let body = '';
  try {
    body = readFileSync(excludePath, 'utf8');
  } catch {
    body = '';
  }
  if (excludeHasLine(body, line, ...same)) return;
  const newline = body && !body.endsWith('\n') ? '\n' : '';
  const header = body.includes(EXCLUDE_COMMENT) ? '' : `${EXCLUDE_COMMENT}\n`;
  // Appended, not rewritten: every worktree of a repo writes the same file.
  appendFileSync(excludePath, `${newline}${header}${line}\n`, 'utf8');
}

/**
 * Ignore `.context/` and `.sideboard/`, and skip-worktree any already-tracked
 * files under `.sideboard/`, so `git add -A` cannot stage settings.toml,
 * review.md or detached-job logs.
 *
 * Git reads `info/exclude` from the repo's shared git folder only, so
 * `.context/` goes there and holds in every worktree. `.sideboard/` does not:
 * that would hide a new `settings.toml` in the project folder from the person,
 * so it is written only where the checkout's git folder is the shared one.
 */
export async function ensureWorktreeSideboardIgnored(
  worktreePath: string,
): Promise<void> {
  if (!worktreePath.trim()) return;
  const dirs = await git(['rev-parse', '--absolute-git-dir', '--git-common-dir'], worktreePath, {
    reject: false,
    timeoutMs: 5_000,
  });
  if (dirs.exitCode !== 0) return;
  const [dir, common] = dirs.stdout.trim().split('\n');
  if (!dir || !common) return;
  const shared = realpathSync(resolve(worktreePath, common));

  addExclude(shared, WORKTREE_CONTEXT_EXCLUDE, ['.context', '/.context/']);
  if (realpathSync(dir) === shared) addExclude(shared, WORKTREE_SIDEBOARD_EXCLUDE, ['.sideboard', '/.sideboard/']);

  const listed = await git(['ls-files', '-z', '--', '.sideboard'], worktreePath, {
    reject: false,
    timeoutMs: 5_000,
  });
  if (listed.exitCode !== 0 || !listed.stdout) return;
  const files = listed.stdout.split('\0').filter(Boolean);
  if (files.length === 0) return;
  await git(['update-index', '--skip-worktree', '--', ...files], worktreePath, {
    reject: false,
    timeoutMs: 8_000,
  });
}
