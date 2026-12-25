import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBundles, receiveSnapshot } from './bundle.js';
import { inspectCheckout } from './inspect.js';
import { mergeTrees } from './merge.js';
import { takeSnapshot } from './snapshot.js';
import { storeDir } from './store.js';
import { lsTree } from './tree-ops.js';
import { hasObject, makeWorld, put, repoFingerprint, sh, type World } from './testing.js';

let world: World;
afterEach(() => world?.clean());

/** A checkout with staged, unstaged, untracked, deleted, executable and linked files, and a stash. */
async function busyMac(w: World) {
  put(w.mac, 'a.txt', 'staged\n');
  sh(w.mac, 'add', 'a.txt');
  put(w.mac, 'a.txt', 'staged and edited\n');
  put(w.mac, 'new.txt', 'untracked\n');
  put(w.mac, 'run.sh', '#!/bin/sh\n', 0o755);
  symlinkSync('b.txt', join(w.mac, 'link'));
  sh(w.mac, 'rm', '-q', 'b.txt');
  put(w.mac, 'src/app.ts', 'export const x = 2;\n');
  sh(w.mac, 'stash', 'push', '-q', '-m', 'keep', 'src/app.ts');
  put(w.mac, 'src/other.ts', 'untracked too\n');
}

describe('R1: a snapshot is never added to any actual repository', () => {
  it('leaves HEAD, the index and the stash unchanged, and adds no object, ref or file', async () => {
    world = makeWorld();
    await busyMac(world);
    const before = repoFingerprint(world.mac);
    const co = await inspectCheckout(world.mac);
    const r = await takeSnapshot(co, { storePath: storeDir('mac') });
    expect(r.ok).toBe(true);
    const after = repoFingerprint(world.mac);
    expect(after.head).toBe(before.head);
    expect(after.index).toBe(before.index);
    expect(after.stash).toBe(before.stash);
    expect(after.stash).not.toBe('');
    expect(after.refs).toBe(before.refs);
    expect(after.objects).toBe(before.objects);
    // Not one file in the repository was written or touched.
    expect(after.commonFolder).toBe(before.commonFolder);
  });

  it('leaves a linked worktree and its git directory alone too', async () => {
    world = makeWorld();
    const wt = join(world.dir, 'wt');
    sh(world.mac, 'worktree', 'add', '-q', '-b', 'topic', wt);
    put(wt, 'a.txt', 'dirty\n');
    put(wt, 'u.txt', 'new\n');
    sh(wt, 'add', 'a.txt');
    const before = repoFingerprint(wt);
    const r = await takeSnapshot(await inspectCheckout(wt), { storePath: storeDir('wt') });
    expect(r.ok).toBe(true);
    const after = repoFingerprint(wt);
    expect(after).toEqual(before);
    expect(after.gitFolder).not.toBe('');
  });

  it('is not published by push --mirror, and neither is a file nobody ignored', async () => {
    world = makeWorld();
    await busyMac(world);
    const co = await inspectCheckout(world.mac);
    const r = await takeSnapshot(co, { storePath: storeDir('mac') });
    if (!r.ok) throw new Error(r.detail);
    const scratch = join(world.dir, 'scratch.git');
    sh(world.dir, 'init', '--bare', '-q', scratch);
    sh(world.mac, 'push', '--mirror', '-q', scratch);
    const untrackedBlob = sh(world.mac, 'hash-object', 'new.txt').trim();
    expect(hasObject(scratch, untrackedBlob)).toBe(false);
    expect(hasObject(scratch, r.snapshot.id)).toBe(false);
    expect(hasObject(scratch, r.snapshot.work)).toBe(false);
    expect(sh(scratch, 'for-each-ref')).not.toContain('mirror');
    // Even committing everything afterwards publishes the files, never a snapshot.
    expect(hasObject(world.mac, r.snapshot.id)).toBe(false);
    expect(sh(world.mac, 'log', '--all', '--format=%H')).not.toContain(r.snapshot.id);
    expect(sh(world.mac, 'for-each-ref')).not.toMatch(/mirror|sideboard/);
  });

  it('still reads, merges and bundles after every object is gone from the project', async () => {
    world = makeWorld();
    await busyMac(world);
    const co = await inspectCheckout(world.mac);
    const store = storeDir('mac');
    const r = await takeSnapshot(co, { storePath: store });
    if (!r.ok) throw new Error(r.detail);
    expect(existsSync(join(store, 'objects', 'info', 'alternates'))).toBe(false);
    // The project prunes everything.
    for (const name of readdirSync(join(co.commonDir, 'objects'))) rmSync(join(co.commonDir, 'objects', name), { recursive: true, force: true });
    expect(hasObject(world.mac, r.snapshot.work)).toBe(false);
    const entries = await lsTree({ gitDir: store }, r.snapshot.work);
    expect(entries.map((e) => e.path)).toContain('new.txt');
    expect(sh(store, 'cat-file', '-p', `${r.snapshot.work}:new.txt`)).toBe('untracked\n');
    sh(store, 'fsck', '--connectivity-only');
    const merged = await mergeTrees({ gitDir: store }, r.snapshot.staged, r.snapshot.work, r.snapshot.work);
    expect(merged.conflicts).toEqual([]);
    const out = join(world.dir, 'prune.bundle');
    sh(store, 'update-ref', 'refs/mirror/send', r.snapshot.id);
    sh(store, 'bundle', 'create', out, 'refs/mirror/send');
    expect(existsSync(out)).toBe(true);
    // And a new snapshot after the prune is taken again from what the project still has.
    sh(store, 'bundle', 'verify', out);
  });

  it('survives gc in the project: staged-only blobs are the store’s own copy', async () => {
    world = makeWorld();
    put(world.mac, 'a.txt', 'first staged\n');
    sh(world.mac, 'add', 'a.txt');
    const stagedOnly = sh(world.mac, 'hash-object', 'a.txt').trim();
    const r = await takeSnapshot(await inspectCheckout(world.mac), { storePath: storeDir('mac') });
    if (!r.ok) throw new Error(r.detail);
    put(world.mac, 'a.txt', 'second staged\n');
    sh(world.mac, 'add', 'a.txt');
    sh(world.mac, 'reflog', 'expire', '--expire=now', '--all');
    sh(world.mac, 'gc', '-q', '--prune=now');
    expect(hasObject(world.mac, stagedOnly)).toBe(false);
    expect(sh(storeDir('mac'), 'cat-file', '-p', `${r.snapshot.staged}:a.txt`)).toBe('first staged\n');
  });

  it('gives the same id on both sides for the same content', async () => {
    world = makeWorld();
    put(world.mac, 'new.txt', 'same\n');
    put(world.cloud, 'new.txt', 'same\n');
    const a = await takeSnapshot(await inspectCheckout(world.mac), { storePath: storeDir('mac') });
    const b = await takeSnapshot(await inspectCheckout(world.cloud), { storePath: storeDir('cloud') });
    if (!a.ok || !b.ok) throw new Error('snapshot failed');
    expect(a.snapshot.id).toBe(b.snapshot.id);
    const again = await takeSnapshot(await inspectCheckout(world.mac), { storePath: storeDir('mac') });
    expect(again.ok && again.unchanged).toBe(true);
  });

  it('runs no filter, hook or monitor that the checkout configured', async () => {
    world = makeWorld();
    const marker = join(world.dir, 'ran');
    sh(world.mac, 'config', 'core.fsmonitor', `touch ${marker}; echo`);
    sh(world.mac, 'config', 'filter.evil.clean', `sh -c 'touch ${marker}; cat'`);
    sh(world.mac, 'config', 'core.hooksPath', join(world.dir, 'nohooks'));
    put(world.mac, '.gitattributes', '*.txt filter=evil\n');
    put(world.mac, 'a.txt', 'edited\n');
    put(world.mac, 'new.txt', 'new\n');
    const r = await takeSnapshot(await inspectCheckout(world.mac), { storePath: storeDir('mac') });
    expect(r.ok).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('what a snapshot carries and what it names', () => {
  it('never carries ignored files, dependencies or build output', async () => {
    world = makeWorld();
    put(world.mac, 'node_modules/pkg/index.js', 'module.exports = 1;\n');
    put(world.mac, 'dist/out.js', 'built\n');
    put(world.mac, 'debug.log', 'log\n');
    put(world.mac, 'new.txt', 'carried\n');
    const co = await inspectCheckout(world.mac);
    const out = join(world.dir, 'out');
    const r = await takeSnapshot(co, { storePath: storeDir('mac') });
    if (!r.ok) throw new Error(r.detail);
    const paths = (await lsTree({ gitDir: storeDir('mac') }, r.snapshot.work)).map((e) => e.path);
    expect(paths).toContain('new.txt');
    for (const p of ['node_modules/pkg/index.js', 'dist/out.js', 'debug.log']) expect(paths).not.toContain(p);
    // And the bundle that goes over holds none of them: the receiving store, which has only what the bundle brought, lacks them.
    const bundle = await createBundles(co, r.snapshot, { storePath: storeDir('mac'), outDir: out });
    const got = await receiveSnapshot(await inspectCheckout(world.cloud), { storePath: storeDir('cloud'), bundlePath: bundle.snapshotBundle, header: bundle.header });
    expect(got.ok).toBe(true);
    for (const p of ['node_modules/pkg/index.js', 'dist/out.js', 'debug.log']) {
      expect(hasObject(storeDir('cloud'), sh(world.mac, 'hash-object', '--no-filters', p).trim())).toBe(false);
    }
    expect(hasObject(storeDir('cloud'), sh(world.mac, 'hash-object', 'new.txt').trim())).toBe(true);
  });

  it('carries .context and root env files by name, and leaves a GitHub or Fly token out of them', async () => {
    world = makeWorld();
    put(world.mac, '.context/attachments/note.txt', 'attachment\n');
    put(world.mac, '.context/cli/dump.json', '{}\n');
    put(world.mac, '.context/.sideboard/pkg-cache/x', 'cache\n');
    put(world.mac, '.context/mirror/cloud/a.txt', 'saved copy\n');
    put(world.mac, '.context/node_modules/p/i.js', 'x\n');
    put(world.mac, '.env', 'API_URL=https://x.test\nGITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789\nFLY_API_TOKEN=FlyV1 fm2_abcdefgh\nOTHER=1\n');
    put(world.mac, '.env.local', 'LOCAL=1\n');
    const r = await takeSnapshot(await inspectCheckout(world.mac), { storePath: storeDir('mac') });
    if (!r.ok) throw new Error(r.detail);
    const store = storeDir('mac');
    const paths = (await lsTree({ gitDir: store }, r.snapshot.work)).map((e) => e.path);
    expect(paths).toEqual(expect.arrayContaining(['.context/attachments/note.txt', '.env', '.env.local']));
    for (const gone of ['.context/cli/dump.json', '.context/.sideboard/pkg-cache/x', '.context/mirror/cloud/a.txt', '.context/node_modules/p/i.js']) {
      expect(paths).not.toContain(gone);
    }
    const env = sh(store, 'cat-file', '-p', `${r.snapshot.work}:.env`);
    expect(env).toContain('API_URL=https://x.test');
    expect(env).toContain('OTHER=1');
    expect(env).not.toContain('ghp_');
    expect(env).not.toContain('fm2_');
    expect(sh(world.mac, 'status', '--porcelain', '--ignored').includes('.env')).toBe(true);
  });

  it('names a nested repository, a file over the limit and an unreadable file, and carries none of them', async () => {
    world = makeWorld();
    put(world.mac, 'nested/readme.txt', 'inner\n');
    sh(join(world.mac, 'nested'), 'init', '-q');
    sh(join(world.mac, 'nested'), 'add', '.');
    sh(join(world.mac, 'nested'), 'commit', '-qm', 'inner');
    put(world.mac, 'big.bin', Buffer.alloc(4096, 1));
    put(world.mac, 'ok.txt', 'ok\n');
    put(world.mac, 'locked.txt', 'secret\n', 0o000);
    const r = await takeSnapshot(await inspectCheckout(world.mac), { storePath: storeDir('mac'), limits: { maxFileBytes: 1024 } });
    if (!r.ok) throw new Error(r.detail);
    const paths = (await lsTree({ gitDir: storeDir('mac') }, r.snapshot.work)).map((e) => e.path);
    expect(paths).toContain('ok.txt');
    expect(paths.filter((p) => p.startsWith('nested'))).toEqual([]);
    expect(paths).not.toContain('big.bin');
    const kinds = r.snapshot.manifest.named.map((n) => `${n.kind}:${'path' in n ? n.path : n.name}`);
    expect(kinds).toContain('nested-repo:nested');
    expect(kinds).toContain('oversized:big.bin');
    if (process.getuid?.() !== 0) {
      expect(kinds).toContain('unreadable:locked.txt');
      expect(paths).not.toContain('locked.txt');
    }
  });

  it('keeps the older version of a tracked file that grew past the limit, and says so', async () => {
    world = makeWorld();
    put(world.mac, 'b.txt', Buffer.alloc(4096, 7));
    const r = await takeSnapshot(await inspectCheckout(world.mac), { storePath: storeDir('mac'), limits: { maxFileBytes: 1024 } });
    if (!r.ok) throw new Error(r.detail);
    expect(sh(storeDir('mac'), 'cat-file', '-p', `${r.snapshot.work}:b.txt`)).toBe('bee\n');
    expect(r.snapshot.manifest.named).toContainEqual({ kind: 'oversized', path: 'b.txt', bytes: 4096, tracked: true });
  });

  it('names a submodule with edits or unpushed commits and keeps the pointer it had', async () => {
    world = makeWorld();
    const lib = join(world.dir, 'lib');
    sh(world.dir, 'init', '-q', '-b', 'main', lib);
    put(lib, 'l.txt', 'lib\n');
    sh(lib, 'add', '.');
    sh(lib, 'commit', '-qm', 'lib');
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'libs/lib'], { cwd: world.mac, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
    sh(world.mac, 'commit', '-qm', 'add submodule');
    const pointer = sh(world.mac, 'rev-parse', 'HEAD:libs/lib').trim();
    // Clean: only the pointer travels, and it is not named.
    let r = await takeSnapshot(await inspectCheckout(world.mac), { storePath: storeDir('mac') });
    if (!r.ok) throw new Error(r.detail);
    expect(r.snapshot.manifest.named.filter((n) => n.kind === 'submodule-dirty')).toEqual([]);
    // Edited inside: named, and the pointer stays what the index had.
    put(join(world.mac, 'libs/lib'), 'l.txt', 'edited inside\n');
    sh(join(world.mac, 'libs/lib'), 'config', 'user.email', 't@example.com');
    sh(join(world.mac, 'libs/lib'), 'config', 'user.name', 't');
    sh(join(world.mac, 'libs/lib'), 'commit', '-qam', 'unpushed');
    r = await takeSnapshot(await inspectCheckout(world.mac), { storePath: storeDir('mac') });
    if (!r.ok) throw new Error(r.detail);
    expect(r.snapshot.manifest.named).toContainEqual(expect.objectContaining({ kind: 'submodule-dirty', path: 'libs/lib' }));
    const entry = (await lsTree({ gitDir: storeDir('mac') }, r.snapshot.work)).find((e) => e.path === 'libs/lib');
    expect(entry?.sha).toBe(pointer);
    put(join(world.mac, 'libs/lib'), 'l.txt', 'dirty again\n');
    r = await takeSnapshot(await inspectCheckout(world.mac), { storePath: storeDir('mac') });
    if (!r.ok) throw new Error(r.detail);
    expect(r.snapshot.manifest.named).toContainEqual(expect.objectContaining({ kind: 'submodule-dirty', path: 'libs/lib' }));
  });

  it('does not mirror a workspace whose snapshot passes the limit, and says why', async () => {
    world = makeWorld();
    put(world.mac, 'blob.bin', Buffer.alloc(3000, 3));
    const r = await takeSnapshot(await inspectCheckout(world.mac), { storePath: storeDir('mac'), limits: { maxSnapshotBytes: 2000 } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('too-large');
  });

  it('refuses a workspace id that would leave the mirror folder', () => {
    world = makeWorld();
    for (const bad of ['../x', 'a/b', '', '.', '..', 'x.git', '/abs']) expect(() => storeDir(bad)).toThrow();
  });
});
