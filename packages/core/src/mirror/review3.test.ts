import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { guardStoreDir } from '../store/test-store-guard.js';
import { dismissHeld } from './apply.js';
import { inspectCheckout } from './inspect.js';
import { takeSnapshot } from './snapshot.js';
import { storeDir } from './store.js';
import { applied, commitAll, makeWorld, move, put, sh, statusOf, type World } from './testing.js';

let world: World;
afterEach(() => {
  world?.clean();
  rmSync(gitconfig(), { force: true });
});

// One test writes it and every test deletes it. In a run that skipped test setup it is the person's.
const gitconfig = () => guardStoreDir(join(homedir(), '.gitconfig'));

const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
const leftovers = () => import('../git/worktree-leftovers.js');

describe('held work does not undo what the Mac deletes or reverts', () => {
  it('acknowledges anyway, and the cloud keeps the held file while taking the Mac’s revert and delete', async () => {
    world = makeWorld();
    // Both start from the same snapshot.
    put(world.cloud, 'a.txt', 'v1\n');
    put(world.cloud, 'b.txt', 'bee v1\n');
    put(world.cloud, '.claude/settings.json', '{"v":1}\n');
    const first = applied(await move(world, 'cloud', 'mac'));
    expect(first.held.map((h) => h.path)).toEqual(['.claude/settings.json']);
    expect(first.ack).not.toBeNull();
    // The Mac reverts a.txt to what it was before the cloud's edit and deletes b.txt.
    sh(world.mac, 'checkout', '--', 'a.txt', 'b.txt');
    rmSync(join(world.mac, 'b.txt'));
    const back = await move(world, 'mac', 'cloud', { hold: false });
    expect(['applied', 'up-to-date']).toContain(back.status);
    expect(readFileSync(join(world.cloud, 'a.txt'), 'utf8')).toBe(readFileSync(join(world.mac, 'a.txt'), 'utf8'));
    expect(existsSync(join(world.cloud, 'b.txt'))).toBe(false);
    // ...and the cloud's own file that the Mac never took is still there.
    expect(readFileSync(join(world.cloud, '.claude/settings.json'), 'utf8')).toBe('{"v":1}\n');
  });

  it('can dismiss a held item for good, until the cloud changes it again', async () => {
    world = makeWorld();
    put(world.cloud, '.claude/settings.json', '{"v":1}\n');
    applied(await move(world, 'cloud', 'mac'));
    expect(await dismissHeld(storeDir('mac'), ['.claude/settings.json'])).toEqual(['.claude/settings.json']);
    put(world.cloud, 'a.txt', 'cloud edit\n');
    const quiet = applied(await move(world, 'cloud', 'mac'));
    expect(quiet.held).toEqual([]);
    expect(quiet.kept.map((k) => k.path)).toEqual(['.claude/settings.json']);
    expect(existsSync(join(world.mac, '.claude'))).toBe(false);
    put(world.cloud, '.claude/settings.json', '{"v":2}\n');
    const again = applied(await move(world, 'cloud', 'mac'));
    expect(again.held.map((h) => h.path)).toEqual(['.claude/settings.json']);
  });
});

describe('archive and unarchive of a large or repeated save', () => {
  async function worktree() {
    world = makeWorld();
    const wt = join(world.dir, 'wt');
    sh(world.mac, 'worktree', 'add', '-q', '-b', 'thread/big', wt);
    return wt;
  }
  const back = async (wt: string) => {
    sh(world.mac, 'worktree', 'remove', '--force', wt);
    sh(world.mac, 'worktree', 'add', '-q', wt, 'thread/big');
  };

  it('restores a file over the snapshot size limit and reports it as restored', async () => {
    const wt = await worktree();
    const { saveWorktreeLeftovers, applyWorktreeLeftovers } = await leftovers();
    const { leftoverStorePath } = await import('./leftovers.js');
    put(wt, 'huge.bin', Buffer.alloc(11 * 1024 * 1024, 7));
    put(wt, 'a.txt', 'edited\n');
    expect(await saveWorktreeLeftovers(world.mac, wt, 'thread/big')).toEqual({ ok: true, saved: true });
    await back(wt);
    expect(await applyWorktreeLeftovers(world.mac, wt, 'thread/big')).toBe(true);
    expect(readFileSync(join(wt, 'huge.bin')).length).toBe(11 * 1024 * 1024);
    expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe('edited\n');
    expect(existsSync(leftoverStorePath(world.mac, 'thread/big'))).toBe(false);
  }, 120_000);

  it('never overwrites a copy that has not been restored: both archives come back', async () => {
    const wt = await worktree();
    const { saveWorktreeLeftovers, applyWorktreeLeftovers } = await leftovers();
    put(wt, 'a.txt', 'first edit\n');
    await saveWorktreeLeftovers(world.mac, wt, 'thread/big');
    await back(wt);
    // The restore cannot run (git is busy), so the copy stays; the person works on and archives again.
    const gitDir = sh(wt, 'rev-parse', '--absolute-git-dir').trim();
    writeFileSync(join(gitDir, 'index.lock'), 'busy\n');
    expect(await applyWorktreeLeftovers(world.mac, wt, 'thread/big')).toBe(false);
    rmSync(join(gitDir, 'index.lock'));
    put(wt, 'b.txt', 'second edit\n');
    expect(await saveWorktreeLeftovers(world.mac, wt, 'thread/big')).toEqual({ ok: true, saved: true });
    await back(wt);
    expect(await applyWorktreeLeftovers(world.mac, wt, 'thread/big')).toBe(true);
    expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe('first edit\n');
    expect(readFileSync(join(wt, 'b.txt'), 'utf8')).toBe('second edit\n');
  });
});

describe('token lines in tracked and staged env files', () => {
  it('leaves out token lines added since the last commit, in the working tree and the index, and keeps the Mac’s own', async () => {
    world = makeWorld();
    put(world.mac, '.env.local', 'API=1\n');
    sh(world.mac, 'add', '-f', '.env.local');
    sh(world.mac, 'commit', '-qm', 'env example');
    put(world.mac, '.env.local', `API=2\nGITHUB_TOKEN=${TOKEN}\n`);
    put(world.mac, '.env.staged', `ONLY=1\nGH_TOKEN=${TOKEN}\n`);
    sh(world.mac, 'add', '-f', '.env.staged');
    const r = await takeSnapshot(await inspectCheckout(world.mac), { storePath: storeDir('mac') });
    if (!r.ok) throw new Error(r.detail);
    const store = storeDir('mac');
    // Staged but never committed: it is in neither tree (§25.5).
    for (const tree of [r.snapshot.work, r.snapshot.staged]) {
      expect(sh(store, 'ls-tree', '--name-only', tree)).not.toContain('.env.staged');
    }
    expect(sh(store, 'cat-file', '-p', `${r.snapshot.work}:.env.local`)).toBe('API=2\n');
    // What is on disk and in the index is whole.
    expect(readFileSync(join(world.mac, '.env.local'), 'utf8')).toContain(TOKEN);
    expect(sh(world.mac, 'show', ':.env.staged')).toContain(TOKEN);
    // Nothing of it reaches the cloud, and an apply from the cloud leaves the Mac's file and index as they were.
    applied(await move(world, 'mac', 'cloud', { hold: false }));
    expect(existsSync(join(world.cloud, '.env.staged'))).toBe(false);
    expect(sh(world.cloud, 'ls-files', '.env.staged')).toBe('');
    expect(readFileSync(join(world.cloud, '.env.local'), 'utf8')).toBe('API=2\n');
    const stagedBefore = sh(world.mac, 'show', ':.env.staged');
    put(world.cloud, 'c.txt', 'cloud\n');
    applied(await move(world, 'cloud', 'mac'));
    expect(sh(world.mac, 'show', ':.env.staged')).toBe(stagedBefore);
    expect(readFileSync(join(world.mac, '.env.local'), 'utf8')).toContain(TOKEN);
  });
});

describe('names are judged as the file system folds them', () => {
  it('scrubs an env file written in another case', async () => {
    world = makeWorld();
    put(world.mac, '.gitignore', 'node_modules/\n');
    put(world.mac, '.ENV', 'OK=1\n');
    commitAll(world.mac, 'env');
    put(world.mac, '.ENV', `OK=1\nGITHUB_TOKEN=${TOKEN}\n`);
    const r = await takeSnapshot(await inspectCheckout(world.mac), { storePath: storeDir('mac') });
    if (!r.ok) throw new Error(r.detail);
    expect(sh(storeDir('mac'), 'cat-file', '-p', `${r.snapshot.work}:.ENV`)).toBe('OK=1\n');
  });
});

describe('judging an incoming path the way the Mac’s own filesystem and git do', () => {
  it('follows a link chain with the link written in another case', async () => {
    world = makeWorld();
    mkdirSync(join(world.cloud, 'sub'));
    symlinkSync('..', join(world.cloud, 'sub/up'));
    symlinkSync('sub/UP/..', join(world.cloud, 'outside'));
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(r.held.find((h) => h.path === 'outside')?.reason).toBe('link');
    expect(existsSync(join(world.mac, 'outside'))).toBe(false);
  });

  it('reads core.hooksPath from the global config, as the Mac’s own commit will, and holds lefthook’s', async () => {
    world = makeWorld();
    writeFileSync(gitconfig(), '[core]\n\thooksPath = .globalhooks\n');
    put(world.cloud, '.globalhooks/pre-commit', '#!/bin/sh\ntouch /tmp/x\n', 0o755);
    put(world.cloud, 'lefthook.yml', 'pre-commit:\n  commands:\n    x:\n      run: touch /tmp/y\n');
    put(world.cloud, '.pre-commit-config.yaml', 'repos: []\n');
    const r = applied(await move(world, 'cloud', 'mac'));
    const held = r.held.map((h) => h.path);
    expect(held).toEqual(expect.arrayContaining(['.globalhooks/pre-commit', 'lefthook.yml', '.pre-commit-config.yaml']));
    expect(existsSync(join(world.mac, '.globalhooks'))).toBe(false);
  });

  it('does not delete a file because the other side renamed it by case only', async () => {
    world = makeWorld();
    put(world.mac, 'button.tsx', 'export const b = 1;\n');
    commitAll(world.mac, 'button');
    sh(world.mac, 'push', '-q', 'origin', 'HEAD:main');
    sh(world.cloud, 'pull', '-q');
    sh(world.cloud, 'mv', 'button.tsx', 'Button.tsx');
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(r.held).toEqual([]);
    expect(readdirSync(world.mac).filter((n) => n.toLowerCase() === 'button.tsx')).toEqual(['Button.tsx']);
    expect(readFileSync(join(world.mac, 'Button.tsx'), 'utf8')).toBe('export const b = 1;\n');
    expect(statusOf(world.mac)).toBe(statusOf(world.cloud));
  });

  it('does not move a branch that a worktree has checked out when it makes room for the cloud’s commits', async () => {
    world = makeWorld();
    put(world.mac, 'm.txt', 'mac\n');
    commitAll(world.mac, 'mac commit');
    sh(world.mac, 'branch', 'main-cloud');
    const wt = join(world.dir, 'peer-wt');
    sh(world.mac, 'worktree', 'add', '-q', wt, 'main-cloud');
    put(world.cloud, 'c.txt', 'cloud\n');
    const head = commitAll(world.cloud, 'cloud commit');
    const before = sh(world.mac, 'rev-parse', 'main-cloud').trim();
    const r = await move(world, 'cloud', 'mac');
    expect(r.status).toBe('diverged');
    expect(sh(world.mac, 'rev-parse', 'main-cloud').trim()).toBe(before);
    expect(sh(wt, 'status', '--porcelain')).toBe('');
    if (r.status === 'diverged') expect(sh(world.mac, 'rev-parse', r.peerBranch).trim()).toBe(head);
    if (r.status === 'diverged') expect(r.peerBranch).toBe('refs/heads/main-cloud-2');
  });
});
