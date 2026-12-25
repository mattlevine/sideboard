import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { leftoverStorePath } from '../mirror/leftovers.js';
import { applyWorktreeLeftovers, deleteWorktreeLeftovers, saveWorktreeLeftovers } from './worktree-leftovers.js';

const dirs: string[] = [];

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('worktree leftovers', () => {
  it('puts dirty and untracked files back uncommitted after the worktree is removed', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'sb-left-'));
    dirs.push(repo);
    git(['init', '-b', 'main'], repo);
    git(['config', 'user.email', 't@example.com'], repo);
    git(['config', 'user.name', 't'], repo);
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    git(['add', 'a.txt'], repo);
    git(['commit', '-m', 'init'], repo);
    const wt = join(repo, 'wt');
    git(['worktree', 'add', '-b', 'thread/demo', wt], repo);
    writeFileSync(join(wt, 'a.txt'), 'dirty\n');
    writeFileSync(join(wt, 'new.txt'), 'untracked\n');

    const refsBefore = git(['for-each-ref'], repo);
    const objectsBefore = git(['count-objects', '-v'], repo);
    const saved = await saveWorktreeLeftovers(repo, wt, 'thread/demo');
    expect(saved).toEqual({ ok: true, saved: true });
    // Archive adds no ref and no object to the person's repository (§25.1, R1).
    expect(git(['for-each-ref'], repo)).toBe(refsBefore);
    expect(git(['count-objects', '-v'], repo)).toBe(objectsBefore);
    expect(existsSync(leftoverStorePath(repo, 'thread/demo'))).toBe(true);

    git(['worktree', 'remove', '--force', wt], repo);
    git(['worktree', 'add', wt, 'thread/demo'], repo);
    expect(await applyWorktreeLeftovers(repo, wt, 'thread/demo')).toBe(true);
    expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe('dirty\n');
    expect(readFileSync(join(wt, 'new.txt'), 'utf8')).toBe('untracked\n');
    const status = git(['status', '--porcelain'], wt);
    expect(status).toMatch(/a\.txt/);
    expect(status).toMatch(/new\.txt/);
    expect(status).not.toMatch(/^A /m);
    // The copy is gone once it is back, and a second restore finds nothing.
    expect(existsSync(leftoverStorePath(repo, 'thread/demo'))).toBe(false);
    expect(await applyWorktreeLeftovers(repo, wt, 'thread/demo')).toBe(false);
  });

  it('still restores and deletes a ref an older version saved in the repository', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'sb-left-'));
    dirs.push(repo);
    git(['init', '-b', 'main'], repo);
    git(['config', 'user.email', 't@example.com'], repo);
    git(['config', 'user.name', 't'], repo);
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    git(['add', 'a.txt'], repo);
    git(['commit', '-m', 'init'], repo);
    const head = git(['rev-parse', 'HEAD'], repo).trim();
    writeFileSync(join(repo, 'a.txt'), 'old save\n');
    git(['add', 'a.txt'], repo);
    const tree = git(['write-tree'], repo).trim();
    const commit = git(['commit-tree', tree, '-p', head, '-m', 'sideboard leftover'], repo).trim();
    git(['reset', '--hard'], repo);
    git(['update-ref', 'refs/sideboard/leftovers/thread/old', commit], repo);

    expect(await applyWorktreeLeftovers(repo, repo, 'thread/old')).toBe(true);
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('old save\n');
    git(['update-ref', 'refs/sideboard/leftovers/thread/old2', commit], repo);
    await deleteWorktreeLeftovers(repo, 'thread/old2');
    expect(git(['for-each-ref', 'refs/sideboard'], repo)).toBe('');
  });

  it('keeps nothing when the work is clean, and a History delete removes the copy', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'sb-left-'));
    dirs.push(repo);
    git(['init', '-b', 'main'], repo);
    git(['config', 'user.email', 't@example.com'], repo);
    git(['config', 'user.name', 't'], repo);
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    git(['add', 'a.txt'], repo);
    git(['commit', '-m', 'init'], repo);
    expect(await saveWorktreeLeftovers(repo, repo, 'main')).toEqual({ ok: true, saved: false });
    expect(existsSync(leftoverStorePath(repo, 'main'))).toBe(false);
    writeFileSync(join(repo, 'a.txt'), 'dirty\n');
    expect(await saveWorktreeLeftovers(repo, repo, 'main')).toEqual({ ok: true, saved: true });
    expect(existsSync(leftoverStorePath(repo, 'main'))).toBe(true);
    await deleteWorktreeLeftovers(repo, 'main');
    expect(existsSync(leftoverStorePath(repo, 'main'))).toBe(false);
  });

  it('leaves the index in place when the snapshot cannot be stored', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'sb-left-'));
    dirs.push(repo);
    git(['init', '-b', 'main'], repo);
    git(['config', 'user.email', 't@example.com'], repo);
    git(['config', 'user.name', 't'], repo);
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    git(['add', 'a.txt'], repo);
    git(['commit', '-m', 'init'], repo);
    const wt = join(repo, 'wt');
    git(['worktree', 'add', '-b', 'thread/demo', wt], repo);
    writeFileSync(join(wt, 'a.txt'), 'staged\n');
    git(['add', 'a.txt'], wt);
    writeFileSync(join(wt, 'a.txt'), 'working\n');
    writeFileSync(join(wt, 'new.txt'), 'untracked\n');

    // A store that cannot be written: a file stands where its folder would go.
    const blocked = mkdtempSync(join(tmpdir(), 'sb-left-blocked-'));
    dirs.push(blocked);
    const asFile = join(blocked, 'mirror');
    writeFileSync(asFile, 'not a folder');
    const was = process.env.SIDEBOARD_MIRROR_DIR;
    process.env.SIDEBOARD_MIRROR_DIR = asFile;
    let saved;
    try {
      saved = await saveWorktreeLeftovers(repo, wt, 'thread/demo');
    } finally {
      if (was === undefined) delete process.env.SIDEBOARD_MIRROR_DIR;
      else process.env.SIDEBOARD_MIRROR_DIR = was;
    }
    expect(saved.ok).toBe(false);
    const status = git(['status', '--porcelain'], wt);
    expect(status).toMatch(/^MM a\.txt/m);
    expect(status).toMatch(/^\?\? new\.txt/m);
  });
});
