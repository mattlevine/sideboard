import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { undoLastApply } from './apply.js';
import { REFS, storeDir } from './store.js';
import { applied, commitAll, longStatus, makeWorld, move, pushToOrigin, put, sh, tryGit, type World } from './testing.js';

/** Whether the `unshared` marker was there at each move of the shared snapshot. */
const baseMoves: { marked: boolean }[] = [];
vi.mock('./store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./store.js')>();
  return {
    ...real,
    setRef: async (store: Parameters<typeof real.setRef>[0], ref: string, sha: string) => {
      if (ref === real.REFS.base) baseMoves.push({ marked: existsSync(join(store.gitDir, 'unshared')) });
      return real.setRef(store, ref, sha);
    },
  };
});

let world: World;
afterEach(() => world?.clean());

const head = (cwd: string) => sh(cwd, 'rev-parse', 'HEAD').trim();
const branch = (cwd: string) => tryGit(cwd, 'symbolic-ref', '-q', '--short', 'HEAD').out.trim();
const read = (cwd: string, path: string) => readFileSync(join(cwd, path), 'utf8');
/** What `git status` lists, without the branch lines. */
const changes = (cwd: string) => sh(cwd, 'status', '--porcelain', '--untracked-files=all').trim();

/** Both sides start from one synced state. */
async function synced(): Promise<World> {
  const w = makeWorld();
  await move(w, 'mac', 'cloud', { hold: false });
  return w;
}

describe('the Mac follows the cloud’s HEAD', () => {
  it('to a new branch with a commit, while the Mac has an edit of its own, and handing back leaves the cloud there', async () => {
    world = await synced();
    put(world.mac, 'b.txt', 'mac edit\n');
    sh(world.cloud, 'checkout', '-q', '-b', 'topic');
    put(world.cloud, 'a.txt', 'topic\n');
    const tip = commitAll(world.cloud, 'topic');
    applied(await move(world, 'cloud', 'mac'));
    expect(branch(world.mac)).toBe('topic');
    expect(head(world.mac)).toBe(tip);
    expect(changes(world.mac)).toBe('M b.txt');
    await move(world, 'mac', 'cloud', { hold: false });
    expect(branch(world.cloud)).toBe('topic');
    expect(head(world.cloud)).toBe(tip);
  });

  it('to a renamed branch', async () => {
    world = await synced();
    put(world.mac, 'b.txt', 'mac edit\n');
    sh(world.cloud, 'branch', '-q', '-m', 'main', 'renamed');
    applied(await move(world, 'cloud', 'mac'));
    expect(branch(world.mac)).toBe('renamed');
    expect(read(world.mac, 'b.txt')).toBe('mac edit\n');
  });

  it('back to a branch that is behind, without moving the branch it leaves', async () => {
    world = await synced();
    const main = head(world.cloud);
    sh(world.cloud, 'checkout', '-q', '-b', 'topic');
    put(world.cloud, 't.txt', 'topic\n');
    const tip = commitAll(world.cloud, 'topic');
    applied(await move(world, 'cloud', 'mac'));
    put(world.mac, 'b.txt', 'mac edit\n');
    sh(world.cloud, 'checkout', '-q', 'main');
    put(world.cloud, 'a.txt', 'back on main\n');
    applied(await move(world, 'cloud', 'mac'));
    expect(branch(world.mac)).toBe('main');
    expect(head(world.mac)).toBe(main);
    expect(sh(world.mac, 'rev-parse', 'topic').trim()).toBe(tip);
    expect(existsSync(join(world.mac, 't.txt'))).toBe(false);
    expect(read(world.mac, 'a.txt')).toBe('back on main\n');
    expect(read(world.mac, 'b.txt')).toBe('mac edit\n');
    await move(world, 'mac', 'cloud', { hold: false });
    expect(branch(world.cloud)).toBe('main');
    expect(head(world.cloud)).toBe(main);
  });

  it('but a branch the Mac switched to itself stays while the cloud has not moved, and the cloud then follows it', async () => {
    world = await synced();
    sh(world.mac, 'checkout', '-q', '-b', 'mac-side');
    put(world.cloud, 'a.txt', 'cloud edit\n');
    applied(await move(world, 'cloud', 'mac'));
    expect(branch(world.mac)).toBe('mac-side');
    expect(read(world.mac, 'a.txt')).toBe('cloud edit\n');
    await move(world, 'mac', 'cloud', { hold: false });
    expect(branch(world.cloud)).toBe('mac-side');
  });

  it('once a stopped merge of its own is out of the way', async () => {
    world = await synced();
    sh(world.mac, 'checkout', '-q', '-b', 'side');
    put(world.mac, 'a.txt', 'side\n');
    commitAll(world.mac, 'side');
    sh(world.mac, 'checkout', '-q', 'main');
    put(world.mac, 'a.txt', 'main\n');
    commitAll(world.mac, 'main');
    await move(world, 'mac', 'cloud', { hold: false });
    expect(tryGit(world.mac, 'merge', 'side').ok).toBe(false);
    const before = head(world.mac);
    sh(world.cloud, 'checkout', '-q', '-b', 'topic');
    put(world.cloud, 't.txt', 'topic\n');
    put(world.cloud, 'b.txt', 'topic bee\n');
    const tip = commitAll(world.cloud, 'topic');
    applied(await move(world, 'cloud', 'mac'));
    expect(branch(world.mac)).toBe('main');
    expect(head(world.mac)).toBe(before);
    // The abort also resets what the sync had put in the index: following must not record that as the Mac's deletion.
    sh(world.mac, 'merge', '--abort');
    applied(await move(world, 'cloud', 'mac'));
    expect(branch(world.mac)).toBe('topic');
    expect(head(world.mac)).toBe(tip);
    expect(changes(world.mac)).toBe('');
    expect(read(world.mac, 't.txt')).toBe('topic\n');
    expect(read(world.mac, 'b.txt')).toBe('topic bee\n');
  });
});

describe('a detached HEAD on both sides', () => {
  it('the Mac follows the cloud’s new commit, and handing back does not orphan it', async () => {
    world = makeWorld();
    sh(world.cloud, 'checkout', '-q', '--detach');
    sh(world.mac, 'checkout', '-q', '--detach');
    await move(world, 'mac', 'cloud', { hold: false });
    put(world.mac, 'b.txt', 'mac edit\n');
    put(world.cloud, 'a.txt', 'detached work\n');
    const tip = commitAll(world.cloud, 'detached work');
    applied(await move(world, 'cloud', 'mac'));
    expect(head(world.mac)).toBe(tip);
    expect(branch(world.mac)).toBe('');
    expect(changes(world.mac)).toBe('M b.txt');
    await move(world, 'mac', 'cloud', { hold: false });
    expect(head(world.cloud)).toBe(tip);
  });

  it('a cloud commit the Mac could not take is not undone by handing back', async () => {
    world = await synced();
    sh(world.mac, 'checkout', '-q', '-b', 'side');
    put(world.mac, 'a.txt', 'side\n');
    commitAll(world.mac, 'side');
    sh(world.mac, 'checkout', '-q', 'main');
    put(world.mac, 'a.txt', 'main\n');
    commitAll(world.mac, 'main');
    await move(world, 'mac', 'cloud', { hold: false });
    expect(tryGit(world.mac, 'merge', 'side').ok).toBe(false);
    sh(world.cloud, 'checkout', '-q', '--detach');
    put(world.cloud, 't.txt', 'detached work\n');
    const tip = commitAll(world.cloud, 'detached work');
    applied(await move(world, 'cloud', 'mac'));
    await move(world, 'mac', 'cloud', { hold: false });
    expect(head(world.cloud)).toBe(tip);
    // Nor once the Mac has finished its merge and both have moved.
    put(world.mac, 'a.txt', 'merged\n');
    sh(world.mac, 'add', 'a.txt');
    sh(world.mac, 'commit', '--no-edit', '-q');
    const r = await move(world, 'mac', 'cloud', { hold: false });
    expect(r.status).toBe('diverged');
    expect(head(world.cloud)).toBe(tip);
  });
});

describe('a detached cloud commit the Mac never had', () => {
  it('is not replaced when the Mac finishes its own merge and only then hands back', async () => {
    world = await synced();
    sh(world.mac, 'checkout', '-q', '-b', 'side');
    put(world.mac, 'a.txt', 'side\n');
    commitAll(world.mac, 'side');
    sh(world.mac, 'checkout', '-q', 'main');
    put(world.mac, 'a.txt', 'main\n');
    commitAll(world.mac, 'main');
    await move(world, 'mac', 'cloud', { hold: false });
    expect(tryGit(world.mac, 'merge', 'side').ok).toBe(false);
    sh(world.cloud, 'checkout', '-q', '--detach');
    put(world.cloud, 't.txt', 'detached work\n');
    const tip = commitAll(world.cloud, 'detached work');
    applied(await move(world, 'cloud', 'mac'));
    put(world.mac, 'a.txt', 'merged\n');
    sh(world.mac, 'add', 'a.txt');
    sh(world.mac, 'commit', '--no-edit', '-q');
    const r = await move(world, 'mac', 'cloud', { hold: false });
    expect(r.status).toBe('diverged');
    expect(head(world.cloud)).toBe(tip);
  });
});

describe('after a merge the cloud stopped on', () => {
  /** The cloud hits a conflict on a.txt; the Mac has its own edit, so it takes the files and not the merge. */
  async function heldMerge(): Promise<World> {
    const w = await synced();
    sh(w.cloud, 'checkout', '-q', '-b', 'feature');
    put(w.cloud, 'a.txt', 'feature\n');
    commitAll(w.cloud, 'feature');
    sh(w.cloud, 'checkout', '-q', 'main');
    put(w.cloud, 'a.txt', 'main\n');
    commitAll(w.cloud, 'main');
    applied(await move(w, 'cloud', 'mac'));
    expect(tryGit(w.cloud, 'merge', 'feature').ok).toBe(false);
    put(w.mac, 'b.txt', 'mac edit\n');
    expect(applied(await move(w, 'cloud', 'mac')).ack).toBeNull();
    return w;
  }

  it('a commit on the Mac does not delete the conflicted file', async () => {
    world = await heldMerge();
    expect(changes(world.mac)).toBe('M a.txt\n M b.txt');
    sh(world.mac, 'add', 'b.txt');
    sh(world.mac, 'commit', '-qm', 'b only');
    expect(sh(world.mac, 'show', 'HEAD:a.txt')).toBe('main\n');
  });

  it('nor when the Mac was unchanged and the state was held for what it would run', async () => {
    world = await synced();
    sh(world.cloud, 'checkout', '-q', '-b', 'topic');
    put(world.cloud, 'a.txt', 'topic\n');
    commitAll(world.cloud, 'topic');
    pushToOrigin(world, { 'a.txt': 'moved\n' }, 'main moved');
    applied(await move(world, 'cloud', 'mac'));
    expect(tryGit(world.cloud, 'rebase', 'origin/main').ok).toBe(false);
    put(world.cloud, '.git/rebase-merge/git-rebase-todo', 'exec true\n');
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(r.held.map((h) => h.reason)).toContain('git-state');
    expect(changes(world.mac)).not.toMatch(/^D /m);
  });

  it('and the cloud’s resolution then arrives whole, index and all', async () => {
    world = await heldMerge();
    put(world.cloud, 'a.txt', 'resolved\n');
    sh(world.cloud, 'add', 'a.txt');
    sh(world.cloud, 'commit', '--no-edit', '-q');
    applied(await move(world, 'cloud', 'mac'));
    expect(head(world.mac)).toBe(head(world.cloud));
    expect(read(world.mac, 'a.txt')).toBe('resolved\n');
    expect(changes(world.mac)).toBe('M b.txt');
  });

  it('a resolution the cloud only staged arrives staged', async () => {
    world = await heldMerge();
    put(world.cloud, 'a.txt', 'resolved\n');
    sh(world.cloud, 'add', 'a.txt');
    applied(await move(world, 'cloud', 'mac'));
    expect(sh(world.mac, 'show', ':a.txt')).toBe('resolved\n');
    expect(read(world.mac, 'a.txt')).toBe('resolved\n');
  });

  it('and handing back before that leaves the cloud’s merge as it was', async () => {
    world = await heldMerge();
    const before = longStatus(world.cloud);
    const conflicted = read(world.cloud, 'a.txt');
    await move(world, 'mac', 'cloud', { hold: false });
    expect(sh(world.cloud, 'ls-files', '-u')).not.toBe('');
    expect(read(world.cloud, 'a.txt')).toBe(conflicted);
    expect(longStatus(world.cloud)).toContain('You have unmerged paths');
    expect(before).toContain('You have unmerged paths');
  });
});

describe('a repeat of a snapshot', () => {
  /** A rebase that stops on a conflict with an `exec` left in its list: held, so every send of it is applied again. */
  async function heldRebase(): Promise<World> {
    const w = await synced();
    sh(w.cloud, 'checkout', '-q', '-b', 'topic');
    put(w.cloud, 'a.txt', 'topic\n');
    put(w.cloud, 't.txt', 'topic only\n');
    commitAll(w.cloud, 'topic');
    pushToOrigin(w, { 'a.txt': 'moved\n' }, 'main moved');
    expect(tryGit(w.cloud, 'rebase', 'origin/main').ok).toBe(false);
    put(w.cloud, '.git/rebase-merge/git-rebase-todo', 'exec true\n');
    return w;
  }

  it('writes the unshared marker before it moves the shared snapshot', async () => {
    world = await heldRebase();
    baseMoves.length = 0;
    applied(await move(world, 'cloud', 'mac'));
    expect(baseMoves).toEqual([{ marked: true }]);
    expect(REFS.base).toBe('refs/mirror/base');
  });

  it('keeps the first undo copy, so undo still removes the synced files', async () => {
    world = await heldRebase();
    const before = changes(world.mac);
    applied(await move(world, 'cloud', 'mac'));
    applied(await move(world, 'cloud', 'mac'));
    applied(await undoLastApply(world.mac, { storePath: storeDir('mac') }));
    expect(changes(world.mac)).toBe(before);
    expect(existsSync(join(world.mac, 't.txt'))).toBe(false);
  });

  it('after work on the Mac, undo refuses instead of discarding it, and force still goes all the way back', async () => {
    world = await heldRebase();
    applied(await move(world, 'cloud', 'mac'));
    put(world.mac, 'mine.txt', 'written between the two sends\n');
    applied(await move(world, 'cloud', 'mac'));
    const refused = await undoLastApply(world.mac, { storePath: storeDir('mac') });
    expect(refused).toMatchObject({ status: 'failed', reason: 'changed-since-apply' });
    expect(read(world.mac, 'mine.txt')).toBe('written between the two sends\n');
    applied(await undoLastApply(world.mac, { storePath: storeDir('mac'), force: true }));
    expect(existsSync(join(world.mac, 't.txt'))).toBe(false);
  });
});
