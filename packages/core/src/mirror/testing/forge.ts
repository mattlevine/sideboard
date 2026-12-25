import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { SessionSide } from '../session-adopt.js';

/** Helpers for the tests that put a line in a session file that the receiver must not let move a resume. */

/** A git checkout with a linked worktree, which is a folder Claude will move into on resume. Returns the worktree. */
export async function makeWorktree(base: string): Promise<string> {
  const repo = join(base, 'main-checkout');
  await mkdir(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.email=a@example.invalid', '-c', 'user.name=x', ...args], { stdio: 'pipe' });
  git('init', '-q');
  git('commit', '--allow-empty', '-q', '-m', 'x');
  const worktree = join(base, 'other-worktree');
  git('worktree', 'add', '-q', '-b', 'other', worktree);
  return worktree;
}

/** The record that moves a Claude resume into `worktreePath` (measured on 2.1.347 and 2.1.358). */
export const worktreeStateRecord = (o: { sessionId: string; originalCwd: string; worktreePath: string }): string =>
  `${JSON.stringify({
    type: 'worktree-state',
    worktreeSession: { originalCwd: o.originalCwd, worktreePath: o.worktreePath, worktreeName: 'other', worktreeBranch: 'other', originalBranch: 'main', originalHeadCommit: 'abc', sessionId: o.sessionId },
    sessionId: o.sessionId,
  })}\n`;

/**
 * A copy of `side` as a sender holding it would list it, in a new folder under `base`, with `extra` added to the
 * end of its first file and `prefix` put before it (a sender may send a file whole, so the receiver sees the
 * first line too). `as`: the path to give that file in the copy.
 */
export async function withAppended(side: SessionSide, base: string, extra: string, o: { prefix?: string; as?: string } = {}): Promise<SessionSide> {
  const root = await mkdtemp(join(base, 'sent-'));
  const files = [];
  for (const f of side.files) {
    const path = f === side.files[0] && o.as ? o.as : f.path;
    await mkdir(dirname(join(root, path)), { recursive: true });
    const bytes = Buffer.from(await readFile(join(side.root, f.path)));
    const out = f === side.files[0] ? Buffer.concat([Buffer.from(o.prefix ?? ''), bytes, Buffer.from(extra)]) : bytes;
    await writeFile(join(root, path), out);
    files.push({ path, size: out.length });
  }
  return { root, files };
}
