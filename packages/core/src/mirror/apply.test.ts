import { existsSync, readFileSync, statSync, lstatSync, readlinkSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { undoLastApply } from './apply.js';
import { storeDir } from './store.js';
import {
  applied, hasObject, longStatus, makeWorld, move, put, repoFingerprint, sh, side, statusOf, type World,
} from './testing.js';
import { inspectCheckout } from './inspect.js';
import { takeSnapshot } from './snapshot.js';

let world: World;
afterEach(() => world?.clean());

describe('apply: files and the index', () => {
  it('moves staged, unstaged, untracked and deleted work, the executable bit and a symlink, with identical status', async () => {
    world = makeWorld();
    put(world.mac, 'a.txt', 'staged\n');
    sh(world.mac, 'add', 'a.txt');
    put(world.mac, 'a.txt', 'staged and edited\n');
    put(world.mac, 'dir/deep/new.txt', 'untracked\n');
    put(world.mac, 'run.sh', '#!/bin/sh\n', 0o755);
    sh(world.mac, 'add', 'run.sh');
    symlinkSync('b.txt', join(world.mac, 'link'));
    sh(world.mac, 'rm', '-q', 'b.txt');
    put(world.mac, 'src/app.ts', 'export const x = 2;\n');
    sh(world.mac, 'mv', 'src/app.ts', 'src/renamed.ts');
    const r = applied(await move(world, 'mac', 'cloud'));
    expect(r.mode).toBe('whole');
    expect(statusOf(world.cloud)).toBe(statusOf(world.mac));
    expect(longStatus(world.cloud)).toBe(longStatus(world.mac));
    expect(readFileSync(join(world.cloud, 'a.txt'), 'utf8')).toBe('staged and edited\n');
    expect(statSync(join(world.cloud, 'run.sh')).mode & 0o111).toBeTruthy();
    expect(readlinkSync(join(world.cloud, 'link'))).toBe('b.txt');
    expect(existsSync(join(world.cloud, 'b.txt'))).toBe(false);
    // The staged and unstaged diffs agree too, not just the letters.
    expect(sh(world.cloud, 'diff', '--cached')).toBe(sh(world.mac, 'diff', '--cached'));
    expect(sh(world.cloud, 'diff')).toBe(sh(world.mac, 'diff'));
  });

  it('adds no commit and no ref to the receiving repository, and publishes no snapshot', async () => {
    world = makeWorld();
    put(world.mac, 'a.txt', 'changed\n');
    put(world.mac, 'new.txt', 'untracked\n');
    sh(world.mac, 'add', 'a.txt');
    const before = repoFingerprint(world.cloud);
    const countBefore = sh(world.cloud, 'rev-list', '--all', '--count');
    const r = applied(await move(world, 'mac', 'cloud'));
    const after = repoFingerprint(world.cloud);
    expect(after.head).toBe(before.head);
    expect(after.refs).toBe(before.refs);
    expect(sh(world.cloud, 'rev-list', '--all', '--count')).toBe(countBefore);
    // No snapshot commit, and none of its trees: only the blobs the index needs came in.
    const snap = (await inspectSnapshot(world, 'cloud'))!;
    expect(hasObject(world.cloud, snap.id)).toBe(false);
    expect(hasObject(world.cloud, snap.work)).toBe(false);
    expect(hasObject(world.cloud, snap.staged)).toBe(false);
    const newObjects = after.objects.split('\n').filter((l) => !before.objects.includes(l));
    expect(newObjects.every((l) => l.includes(' blob '))).toBe(true);
    expect(r.changed).toEqual(expect.arrayContaining(['a.txt', 'new.txt']));
    // Commit everything and push --mirror: the files are published, a snapshot never is.
    sh(world.cloud, 'add', '-A');
    sh(world.cloud, 'commit', '-qm', 'agent commit');
    const scratch = join(world.dir, 'scratch.git');
    sh(world.dir, 'init', '--bare', '-q', scratch);
    sh(world.cloud, 'push', '--mirror', '-q', scratch);
    expect(hasObject(scratch, snap.id)).toBe(false);
    expect(sh(scratch, 'for-each-ref')).not.toMatch(/mirror|sideboard/);
    expect(sh(world.cloud, 'for-each-ref')).not.toMatch(/mirror|sideboard/);
  });

  it('works with the snapshot store gone: the checkout stands on its own', async () => {
    world = makeWorld();
    put(world.mac, 'a.txt', 'changed\n');
    put(world.mac, 'new.txt', 'u\n');
    sh(world.mac, 'add', 'a.txt');
    await move(world, 'mac', 'cloud');
    const before = statusOf(world.cloud);
    const { rmSync } = await import('node:fs');
    rmSync(storeDir('cloud'), { recursive: true, force: true });
    expect(statusOf(world.cloud)).toBe(before);
    expect(sh(world.cloud, 'fsck', '--no-dangling')).toBeDefined();
  });

  it('carries unpushed commits and uncommitted work together, and ends on the same commit', async () => {
    world = makeWorld();
    put(world.mac, 'c1.txt', 'one\n');
    sh(world.mac, 'add', '-A');
    sh(world.mac, 'commit', '-qm', 'first');
    put(world.mac, 'c2.txt', 'two\n');
    sh(world.mac, 'add', '-A');
    sh(world.mac, 'commit', '-qm', 'second');
    put(world.mac, 'a.txt', 'dirty\n');
    put(world.mac, 'u.txt', 'u\n');
    const r = applied(await move(world, 'mac', 'cloud'));
    expect(r.headMoved).toBe(true);
    expect(sh(world.cloud, 'rev-parse', 'HEAD')).toBe(sh(world.mac, 'rev-parse', 'HEAD'));
    expect(sh(world.cloud, 'log', '--format=%H %s')).toBe(sh(world.mac, 'log', '--format=%H %s'));
    expect(sh(world.cloud, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main');
    expect(statusOf(world.cloud)).toBe(statusOf(world.mac));
    // Origin never saw any of it.
    expect(sh(world.origin, 'log', '--format=%s', 'main').trim()).toBe('seed');
  });

  it('sends only the difference the second time: a big file already sent is not sent again', async () => {
    world = makeWorld();
    const big = randomBytes(2 * 1024 * 1024);
    put(world.mac, 'big.bin', big);
    const { transfer } = await import('./local-transfer.js');
    const first = await transfer(side(world, 'mac'), side(world, 'cloud'), join(world.dir, 'out'));
    expect(first.ok && first.bundle.bytes).toBeGreaterThan(1_000_000);
    put(world.mac, 'a.txt', 'small change\n');
    const second = await transfer(side(world, 'mac'), side(world, 'cloud'), join(world.dir, 'out'));
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.bundle.header.prerequisite.kind).toBe('snapshot');
      expect(second.bundle.bytes).toBeLessThan(20_000);
    }
    expect(statusOf(world.cloud)).toBe(statusOf(world.mac));
  });

  it('is up to date when nothing changed, and applies again after a change', async () => {
    world = makeWorld();
    put(world.mac, 'a.txt', 'one\n');
    applied(await move(world, 'mac', 'cloud'));
    const again = await move(world, 'mac', 'cloud');
    expect(again.status).toBe('up-to-date');
    put(world.mac, 'a.txt', 'two\n');
    const third = applied(await move(world, 'mac', 'cloud'));
    expect(third.changed).toEqual(['a.txt']);
    expect(readFileSync(join(world.cloud, 'a.txt'), 'utf8')).toBe('two\n');
  });

  it('never applies while a turn runs in the checkout', async () => {
    world = makeWorld();
    put(world.mac, 'a.txt', 'one\n');
    const r = await move(world, 'mac', 'cloud', { turnRunning: () => true });
    expect(r).toEqual({ status: 'deferred', reason: 'turn-running' });
    expect(readFileSync(join(world.cloud, 'a.txt'), 'utf8')).not.toBe('one\n');
    applied(await move(world, 'mac', 'cloud'));
    expect(readFileSync(join(world.cloud, 'a.txt'), 'utf8')).toBe('one\n');
  });

  it('leaves a file it left out of its snapshot where it is, and holds the incoming one, rather than overwrite it', async () => {
    world = makeWorld();
    // On the receiver an oversized file stands where an incoming file goes: it was never in a snapshot.
    put(world.cloud, 'huge.bin', Buffer.alloc(4096, 9));
    put(world.mac, 'huge.bin', 'small\n');
    put(world.mac, 'a.txt', 'changed\n');
    const r = applied(await move(world, 'mac', 'cloud', { limits: { maxFileBytes: 1024 } }));
    expect(r.held).toEqual([{ path: 'huge.bin', reason: 'exists-here' }]);
    expect(readFileSync(join(world.cloud, 'huge.bin')).length).toBe(4096);
    expect(readFileSync(join(world.cloud, 'a.txt'), 'utf8')).toBe('changed\n');
    // The acknowledgement goes out, naming what this side kept, so the sender does not read it as a delete.
    expect(r.ack).not.toBeNull();
    expect(r.kept.map((k) => k.path)).toEqual(['huge.bin']);
    expect(sh(world.cloud, 'for-each-ref')).not.toMatch(/mirror/);
  });

  it('keeps an ignored file at the same path, holds the incoming one, and undo does not touch it', async () => {
    world = makeWorld();
    put(world.cloud, 'debug.log', 'ignored here\n');
    put(world.mac, '.gitignore', 'node_modules/\n.context/\n.env\n');
    put(world.mac, 'debug.log', 'incoming\n');
    put(world.mac, 'node_modules/.bin/tool', 'forced in\n');
    sh(world.mac, 'add', '-f', 'node_modules/.bin/tool');
    put(world.cloud, 'node_modules/.bin/tool', 'the receiver’s own\n');
    const r = applied(await move(world, 'mac', 'cloud', { hold: false }));
    expect(r.held.map((h) => `${h.path}:${h.reason}`).sort()).toEqual(['debug.log:ignored-here', 'node_modules/.bin/tool:ignored-here']);
    expect(readFileSync(join(world.cloud, 'debug.log'), 'utf8')).toBe('ignored here\n');
    expect(readFileSync(join(world.cloud, 'node_modules/.bin/tool'), 'utf8')).toBe('the receiver’s own\n');
    await undoLastApply(world.cloud, { storePath: storeDir('cloud') });
    expect(readFileSync(join(world.cloud, 'node_modules/.bin/tool'), 'utf8')).toBe('the receiver’s own\n');
  });
});

describe('undo', () => {
  it('puts back the files, the index and HEAD that were there before the apply', async () => {
    world = makeWorld();
    put(world.cloud, 'mine.txt', 'cloud work\n');
    sh(world.cloud, 'add', 'mine.txt');
    put(world.mac, 'c1.txt', 'one\n');
    sh(world.mac, 'add', '-A');
    sh(world.mac, 'commit', '-qm', 'first');
    put(world.mac, 'a.txt', 'dirty\n');
    sh(world.cloud, 'stash', '-q');
    const headBefore = sh(world.cloud, 'rev-parse', 'HEAD');
    const statusBefore = longStatus(world.cloud);
    applied(await move(world, 'mac', 'cloud'));
    expect(sh(world.cloud, 'rev-parse', 'HEAD')).not.toBe(headBefore);
    const u = await undoLastApply(world.cloud, { storePath: storeDir('cloud') });
    expect(u.status).toBe('applied');
    expect(sh(world.cloud, 'rev-parse', 'HEAD')).toBe(headBefore);
    expect(longStatus(world.cloud)).toBe(statusBefore);
    expect(existsSync(join(world.cloud, 'c1.txt'))).toBe(false);
    // Nothing left to undo.
    expect((await undoLastApply(world.cloud, { storePath: storeDir('cloud') })).status).toBe('failed');
  });

  it('restores the receiver’s own uncommitted work after a merge of two changed sides', async () => {
    world = makeWorld();
    put(world.mac, 'a.txt', '1\n2\n3\n4\n5\n6\n7\n8\n9\nmac tail\n');
    applied(await move(world, 'mac', 'cloud'));
    put(world.cloud, 'b.txt', 'cloud edit\n');
    put(world.mac, 'a.txt', 'MAC HEAD\n2\n3\n4\n5\n6\n7\n8\n9\nmac tail\n');
    const before = longStatus(world.mac);
    const bytes = readFileSync(join(world.mac, 'a.txt'), 'utf8');
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(r.mode).toBe('merged');
    expect(readFileSync(join(world.mac, 'b.txt'), 'utf8')).toBe('cloud edit\n');
    await undoLastApply(world.mac, { storePath: storeDir('mac') });
    expect(readFileSync(join(world.mac, 'a.txt'), 'utf8')).toBe(bytes);
    expect(longStatus(world.mac)).toBe(before);
  });

  it('takes the other side’s lines back out of a file that was kept back whole', async () => {
    world = makeWorld();
    const lines = (first: string, last: string) => `${first}\n2\n3\n4\n5\n6\n7\n8\n9\n${last}\n`;
    put(world.mac, 'deploy.conf', lines('first', 'last'));
    sh(world.mac, 'add', 'deploy.conf');
    sh(world.mac, 'commit', '-qm', 'conf');
    applied(await move(world, 'mac', 'cloud'));
    // A private key, uncommitted: the file never leaves the Mac.
    const armor = (word: string) => `-----${word} PRIVATE KEY-----`;
    const bytes = `${lines('first', 'last')}${armor('BEGIN')}\nMIIBVgIBADANBg\n${armor('END')}\n`;
    put(world.mac, 'deploy.conf', bytes);
    // What goes up is the committed version, so the cloud has nothing new.
    await move(world, 'mac', 'cloud');
    put(world.cloud, 'deploy.conf', lines('cloud first', 'last'));
    applied(await move(world, 'cloud', 'mac'));
    expect(readFileSync(join(world.mac, 'deploy.conf'), 'utf8')).toBe(bytes.replace('first', 'cloud first'));

    expect((await undoLastApply(world.mac, { storePath: storeDir('mac') })).status).toBe('applied');
    expect(readFileSync(join(world.mac, 'deploy.conf'), 'utf8')).toBe(bytes);
  });

  it('leaves alone what was kept back and edited after the apply: a file with a key, an untracked key file', async () => {
    world = makeWorld();
    const lines = (first: string, last: string) => `${first}\n2\n3\n4\n5\n6\n7\n8\n9\n${last}\n`;
    const armor = (word: string) => `-----${word} PRIVATE KEY-----`;
    const key = (body: string) => `${armor('BEGIN')}\n${body}\n${armor('END')}\n`;
    put(world.mac, 'deploy.conf', lines('first', 'last'));
    sh(world.mac, 'add', 'deploy.conf');
    sh(world.mac, 'commit', '-qm', 'conf');
    applied(await move(world, 'mac', 'cloud'));
    put(world.mac, 'deploy.conf', `${lines('first', 'last')}${key('MIIBVgIBADANBg')}`);
    put(world.mac, 'deploy.key', key('MIIBOLDKEYBODY'));
    await move(world, 'mac', 'cloud');
    put(world.cloud, 'deploy.conf', lines('cloud first', 'last'));
    applied(await move(world, 'cloud', 'mac'));

    // The person goes on editing both after the apply.
    const edited = `${lines('cloud first', 'mine now')}${key('MIIBNEWKEYBODY')}`;
    put(world.mac, 'deploy.conf', edited);
    put(world.mac, 'deploy.key', key('MIIBROTATED'));
    expect((await undoLastApply(world.mac, { storePath: storeDir('mac') })).status).toBe('applied');
    expect(readFileSync(join(world.mac, 'deploy.conf'), 'utf8')).toBe(edited);
    expect(readFileSync(join(world.mac, 'deploy.key'), 'utf8')).toBe(key('MIIBROTATED'));
  });
});

async function inspectSnapshot(w: World, who: 'mac' | 'cloud') {
  const r = await takeSnapshot(await inspectCheckout(w[who]), { storePath: storeDir('mac') });
  void writeFileSync;
  void mkdirSync;
  void lstatSync;
  return r.ok ? r.snapshot : null;
}
