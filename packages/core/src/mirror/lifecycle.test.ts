import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { deleteWorktreeLeftovers, removeWorktreeDroppingLeftovers, removeWorktreeSavingLeftovers, applyWorktreeLeftovers } from '../git/worktree-leftovers.js';
import { leftoverStorePath } from './leftovers.js';
import { deleteStore, destroyAllStores, listStoreIds, mirrorRoot, storeDir, sweepStores } from './store.js';
import { applied, makeWorld, move, put, repoFingerprint, sh, type World } from './testing.js';

let world: World;
afterEach(() => world?.clean());

async function twoStores() {
  world = makeWorld();
  put(world.mac, 'a.txt', 'changed\n');
  put(world.mac, 'u.txt', 'untracked\n');
  applied(await move(world, 'mac', 'cloud'));
  expect(listStoreIds().sort()).toEqual(['cloud', 'mac']);
}

describe('R2: it is removed when the workspace goes away', () => {
  it('archive leaves no copy on this machine and adds no ref to the repository', async () => {
    await twoStores();
    const refs = sh(world.mac, 'for-each-ref');
    const before = repoFingerprint(world.mac);
    expect(await deleteStore('mac')).toBe(true);
    expect(existsSync(storeDir('mac'))).toBe(false);
    expect(listStoreIds()).toEqual(['cloud']);
    expect(sh(world.mac, 'for-each-ref')).toBe(refs);
    expect(repoFingerprint(world.mac)).toEqual(before);
    // The other workspace's copy is not touched.
    expect(existsSync(storeDir('cloud'))).toBe(true);
  });

  it('delete finds nothing left to remove, and says so', async () => {
    await twoStores();
    await deleteStore('mac');
    expect(await deleteStore('mac')).toBe(false);
    expect(existsSync(storeDir('mac'))).toBe(false);
  });

  it('destroy removes every mirror store', async () => {
    await twoStores();
    const gone = await destroyAllStores();
    expect(gone.sort()).toEqual(['cloud', 'mac']);
    expect(listStoreIds()).toEqual([]);
    expect(readdirSync(mirrorRoot()).filter((n) => n.endsWith('.git'))).toEqual([]);
  });

  it('a sweep at start removes stores whose workspace is gone, and keeps the live ones', async () => {
    await twoStores();
    expect(await sweepStores(['mac'])).toEqual(['cloud']);
    expect(listStoreIds()).toEqual(['mac']);
  });

  it('a snapshot taken after the store was deleted starts a fresh one, never a stale one', async () => {
    await twoStores();
    await deleteStore('cloud');
    put(world.mac, 'a.txt', 'again\n');
    applied(await move(world, 'mac', 'cloud'));
    expect(listStoreIds().sort()).toEqual(['cloud', 'mac']);
  });
});

describe('archive’s own save of uncommitted work follows R1 too', () => {
  function worktree() {
    world = makeWorld();
    const wt = join(world.dir, 'wt');
    sh(world.mac, 'worktree', 'add', '-q', '-b', 'thread/demo', wt);
    put(wt, 'a.txt', 'dirty\n');
    put(wt, 'new.txt', 'untracked\n');
    return { repo: world.mac, wt };
  }

  it('adds no ref and no object to the repository, restores on unarchive, and is gone after History delete', async () => {
    const { repo, wt } = worktree();
    const before = repoFingerprint(repo);
    await removeWorktreeSavingLeftovers({ repoPath: repo, worktreePath: wt, branchName: 'thread/demo' });
    expect(existsSync(wt)).toBe(false);
    const after = repoFingerprint(repo);
    expect(after.refs).toBe(before.refs);
    expect(after.head).toBe(before.head);
    // Nothing the save made is reachable from, or named in, the repository.
    expect(sh(repo, 'log', '--all', '--format=%s')).not.toMatch(/leftover|mirror/);
    expect(sh(repo, 'for-each-ref')).not.toMatch(/sideboard|mirror/);
    const stored = leftoverStorePath(repo, 'thread/demo');
    expect(existsSync(stored)).toBe(true);
    // Unarchive: the folder comes back and the files with it.
    sh(repo, 'worktree', 'add', '-q', wt, 'thread/demo');
    expect(await applyWorktreeLeftovers(repo, wt, 'thread/demo')).toBe(true);
    expect(sh(wt, 'status', '--porcelain')).toMatch(/ M a\.txt[\s\S]*\?\? new\.txt/);
    expect(existsSync(stored)).toBe(false);
  });

  it('keeps the copy until the chat is deleted from History, and then no copy is left', async () => {
    const { repo, wt } = worktree();
    await removeWorktreeSavingLeftovers({ repoPath: repo, worktreePath: wt, branchName: 'thread/demo' });
    const stored = leftoverStorePath(repo, 'thread/demo');
    expect(existsSync(stored)).toBe(true);
    // The mirror's own stores and the leftovers are different things.
    expect(await destroyAllStores()).toEqual([]);
    expect(existsSync(stored)).toBe(true);
    await deleteWorktreeLeftovers(repo, 'thread/demo');
    expect(existsSync(stored)).toBe(false);
    expect(sh(repo, 'for-each-ref')).not.toMatch(/sideboard|mirror/);
  });

  it('removeWorktreeDroppingLeftovers (purge) removes the copy with the checkout', async () => {
    const { repo, wt } = worktree();
    await removeWorktreeSavingLeftovers({ repoPath: repo, worktreePath: wt, branchName: 'thread/demo' });
    sh(repo, 'worktree', 'add', '-q', wt, 'thread/demo');
    await removeWorktreeDroppingLeftovers({ repoPath: repo, worktreePath: wt, branchName: 'thread/demo' });
    expect(existsSync(leftoverStorePath(repo, 'thread/demo'))).toBe(false);
    expect(existsSync(wt)).toBe(false);
  });

  it('saves a stopped merge and ignores files git ignores, as before', async () => {
    const { repo, wt } = worktree();
    mkdirSync(join(wt, 'node_modules/x'), { recursive: true });
    writeFileSync(join(wt, 'node_modules/x/i.js'), 'ignored\n');
    put(wt, '.env', 'SECRET=1\n');
    await removeWorktreeSavingLeftovers({ repoPath: repo, worktreePath: wt, branchName: 'thread/demo' });
    sh(repo, 'worktree', 'add', '-q', wt, 'thread/demo');
    await applyWorktreeLeftovers(repo, wt, 'thread/demo');
    expect(existsSync(join(wt, 'node_modules/x/i.js'))).toBe(false);
    expect(existsSync(join(wt, '.env'))).toBe(false);
    expect(existsSync(join(wt, 'new.txt'))).toBe(true);
  });
});
