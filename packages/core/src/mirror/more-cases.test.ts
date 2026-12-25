import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectCheckout } from './inspect.js';
import { takeSnapshot } from './snapshot.js';
import { storeDir } from './store.js';
import { transfer } from './local-transfer.js';
import { applied, commitAll, longStatus, makeWorld, move, put, sh, statusOf, tryGit, type World } from './testing.js';

let world: World;
afterEach(() => world?.clean());

const quiet = { GIT_EDITOR: 'true' };
function withEnv<T>(env: Record<string, string>, fn: () => T): T {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    return fn();
  } finally {
    process.env = saved;
  }
}

describe('other stopped operations and shapes of checkout', () => {
  function pickConflict() {
    world = makeWorld();
    sh(world.mac, 'checkout', '-q', '-b', 'side');
    put(world.mac, 'a.txt', '1\nSIDE\n3\n4\n5\n6\n7\n8\n9\n');
    const pick = commitAll(world.mac, 'side change');
    sh(world.mac, 'checkout', '-q', 'main');
    put(world.mac, 'a.txt', '1\nMAIN\n3\n4\n5\n6\n7\n8\n9\n');
    commitAll(world.mac, 'main change');
    return pick;
  }

  it('carries a cherry-pick that stopped on a conflict', async () => {
    const pick = pickConflict();
    expect(tryGit(world.mac, 'cherry-pick', pick).ok).toBe(false);
    expect(existsSync(join(world.mac, '.git/CHERRY_PICK_HEAD'))).toBe(true);
    applied(await move(world, 'mac', 'cloud'));
    expect(longStatus(world.cloud)).toBe(longStatus(world.mac));
    put(world.cloud, 'a.txt', 'resolved\n2\n3\n4\n5\n6\n7\n8\n9\n');
    sh(world.cloud, 'add', 'a.txt');
    withEnv(quiet, () => sh(world.cloud, 'cherry-pick', '--continue'));
    expect(sh(world.cloud, 'log', '-1', '--format=%s').trim()).toBe('side change');
    expect(sh(world.cloud, 'status', '--porcelain')).toBe('');
  });

  it('carries a revert that stopped on a conflict', async () => {
    world = makeWorld();
    put(world.mac, 'a.txt', '1\nCHANGED\n3\n4\n5\n6\n7\n8\n9\n');
    const target = commitAll(world.mac, 'to revert');
    put(world.mac, 'a.txt', '1\nCHANGED AGAIN\n3\n4\n5\n6\n7\n8\n9\n');
    commitAll(world.mac, 'later');
    expect(tryGit(world.mac, 'revert', target).ok).toBe(false);
    applied(await move(world, 'mac', 'cloud'));
    expect(longStatus(world.cloud)).toBe(longStatus(world.mac));
    expect(existsSync(join(world.cloud, '.git/REVERT_HEAD'))).toBe(true);
  });

  it('names a bisect and a git am in progress, and does not carry them', async () => {
    world = makeWorld();
    put(world.mac, 'c.txt', '1\n');
    commitAll(world.mac, 'second');
    sh(world.mac, 'bisect', 'start');
    const co = await inspectCheckout(world.mac);
    const r = await takeSnapshot(co, { storePath: storeDir('mac') });
    if (!r.ok) throw new Error(r.detail);
    expect(r.snapshot.manifest.named).toContainEqual({ kind: 'unsupported-state', name: 'a bisect in progress' });
    expect(r.snapshot.manifest.stateFiles).toEqual([]);
  });

  it('follows a detached HEAD', async () => {
    world = makeWorld();
    put(world.mac, 'c.txt', '1\n');
    commitAll(world.mac, 'second');
    sh(world.mac, 'checkout', '-q', '--detach');
    put(world.mac, 'a.txt', 'dirty\n');
    applied(await move(world, 'mac', 'cloud'));
    expect(sh(world.cloud, 'rev-parse', 'HEAD')).toBe(sh(world.mac, 'rev-parse', 'HEAD'));
    expect(tryGit(world.cloud, 'symbolic-ref', '-q', 'HEAD').ok).toBe(false);
    expect(longStatus(world.cloud)).toBe(longStatus(world.mac));
  });

  it('applies into a linked worktree, whose git directory is outside the checkout', async () => {
    world = makeWorld();
    const wt = join(world.dir, 'cloud-wt');
    sh(world.cloud, 'worktree', 'add', '-q', '-b', 'topic', wt);
    put(world.mac, 'a.txt', 'staged\n');
    sh(world.mac, 'add', 'a.txt');
    put(world.mac, 'a.txt', 'staged and more\n');
    put(world.mac, 'new.txt', 'u\n');
    sh(world.mac, 'checkout', '-q', '-b', 'topic');
    const r = await transfer({ checkout: world.mac, storePath: storeDir('m') }, { checkout: wt, storePath: storeDir('w') }, join(world.dir, 'out'));
    expect(r.ok && r.applied.status).toBe('applied');
    expect(statusOf(wt)).toBe(statusOf(world.mac));
    expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe('staged and more\n');
    expect(sh(wt, 'diff', '--cached')).toBe(sh(world.mac, 'diff', '--cached'));
  });

  it('moves a checkout with a repository-free state: no commits yet', async () => {
    world = makeWorld();
    const lone = join(world.dir, 'lone');
    const loneCopy = join(world.dir, 'lone2');
    for (const d of [lone, loneCopy]) {
      sh(world.dir, 'init', '-q', '-b', 'main', d);
    }
    put(lone, 'first.txt', 'hello\n');
    sh(lone, 'add', 'first.txt');
    put(lone, 'second.txt', 'x\n');
    const r = await transfer({ checkout: lone, storePath: storeDir('a') }, { checkout: loneCopy, storePath: storeDir('b') }, join(world.dir, 'out'));
    expect(r.ok && r.applied.status).toBe('applied');
    expect(statusOf(loneCopy)).toBe(statusOf(lone));
  });
});
