import { mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { afterEach, describe, expect, it } from 'vitest';
import { getDiff } from './diff.js';
import { untrackedCountReads, untrackedStubs, UNTRACKED_COUNT_LIMITS } from './untracked-stubs.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sb-untracked-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const adds = (files: { path: string; additions: number }[], path: string) =>
  files.find((f) => f.path === path)?.additions;

describe('untrackedStubs', () => {
  it('reads asynchronously, off the caller', () => {
    const root = tempDir();
    writeFileSync(join(root, 'a.txt'), 'a\n');
    expect(untrackedStubs(root, ['a.txt'])).toBeInstanceOf(Promise);
  });

  it('does not reread a file whose mtime and size are unchanged', async () => {
    const root = tempDir();
    writeFileSync(join(root, 'a.txt'), 'one\ntwo\n');
    writeFileSync(join(root, 'b.txt'), 'b\n');
    const before = untrackedCountReads.files;
    expect(adds(await untrackedStubs(root, ['a.txt', 'b.txt']), 'a.txt')).toBe(2);
    expect(untrackedCountReads.files - before).toBe(2);
    expect(adds(await untrackedStubs(root, ['a.txt', 'b.txt']), 'b.txt')).toBe(1);
    expect(untrackedCountReads.files - before).toBe(2);
    writeFileSync(join(root, 'a.txt'), 'one\ntwo\nthree\n');
    utimesSync(join(root, 'a.txt'), new Date(), new Date(Date.now() + 5000));
    expect(adds(await untrackedStubs(root, ['a.txt', 'b.txt']), 'a.txt')).toBe(3);
    expect(untrackedCountReads.files - before).toBe(3);
  });

  it('reads at most the byte budget per refresh, and counts the rest on a later one', async () => {
    const root = tempDir();
    writeFileSync(join(root, 'a.txt'), '1\n2\n3\n4\n');
    writeFileSync(join(root, 'b.txt'), '1\n2\n3\n4\n');
    const limits = { ...UNTRACKED_COUNT_LIMITS, budgetBytes: 10 };
    const first = await untrackedStubs(root, ['a.txt', 'b.txt'], limits);
    expect([adds(first, 'a.txt'), adds(first, 'b.txt')]).toEqual([4, 0]);
    const second = await untrackedStubs(root, ['a.txt', 'b.txt'], limits);
    expect([adds(second, 'a.txt'), adds(second, 'b.txt')]).toEqual([4, 4]);
  });

  it('counts a symlink as git does (one line) and never reads its target', async () => {
    const root = tempDir();
    const outside = tempDir();
    writeFileSync(join(outside, 'secret.txt'), 'x\ny\nz\n');
    symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'));
    await execa('git', ['init', '-q'], { cwd: root });
    const before = untrackedCountReads.files;
    expect(adds(await untrackedStubs(root, ['link.txt']), 'link.txt')).toBe(1);
    expect(untrackedCountReads.files).toBe(before);
    const withPatch = await getDiff(root, root, { scope: 'uncommitted', includePatches: true, maxHunkChars: 4 });
    expect(adds(withPatch.files, 'link.txt')).toBe(1);
    expect(withPatch.files.find((f) => f.path === 'link.txt')?.patch).not.toContain('x\n');
  });
});
