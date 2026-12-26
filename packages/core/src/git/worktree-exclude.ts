import { appendFileSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tidyHeld } from './held-files.js';
import { git } from './run.js';

/** Worktree-local ignore — agents must not commit Sideboard scratch. */
export const WORKTREE_SIDEBOARD_EXCLUDE = '.sideboard/';
/** At the checkout's root only: that is where Sideboard writes. */
export const WORKTREE_CONTEXT_EXCLUDE = '/.context/';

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

/** The checkout's git folder and the one its repo shares, or null outside a repo. */
async function gitDirs(worktreePath: string): Promise<{ own: string; shared: string } | null> {
  if (!worktreePath.trim()) return null;
  const dirs = await git(['rev-parse', '--absolute-git-dir', '--git-common-dir'], worktreePath, {
    reject: false,
    timeoutMs: 5_000,
  });
  if (dirs.exitCode !== 0) return null;
  const [own, common] = dirs.stdout.trim().split('\n');
  if (!own || !common) return null;
  return { own: realpathSync(own), shared: realpathSync(resolve(worktreePath, common)) };
}

/**
 * Keep the checkout's `.context/` out of commits. Git reads `info/exclude` from
 * the repo's shared git folder only, so it goes there and holds in every
 * worktree. Also run at turn start, for worktrees made by an older build.
 */
export async function ensureContextIgnored(worktreePath: string): Promise<void> {
  try {
    const dirs = await gitDirs(worktreePath);
    if (!dirs) return;
    addExclude(dirs.shared, WORKTREE_CONTEXT_EXCLUDE, ['.context/', '.context']);
    await tidyHeld(worktreePath);
  } catch {
    /* never stops a turn or a commit */
  }
}

/**
 * `ensureContextIgnored`, plus `.sideboard/` (settings.toml, review.md) in the
 * project folder, and skip-worktree on tracked `.sideboard/` files.
 *
 * `.sideboard/` is added only where the checkout's git folder is the shared
 * one, that is, when this runs in the project folder. From a linked worktree it
 * would hide a new `settings.toml` in the project folder from the person.
 */
export async function ensureWorktreeSideboardIgnored(
  worktreePath: string,
): Promise<void> {
  await ensureContextIgnored(worktreePath);
  const dirs = await gitDirs(worktreePath);
  if (!dirs) return;
  if (dirs.own === dirs.shared) addExclude(dirs.shared, WORKTREE_SIDEBOARD_EXCLUDE, ['.sideboard', '/.sideboard/']);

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
