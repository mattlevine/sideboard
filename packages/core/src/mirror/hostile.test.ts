import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyIncoming } from './apply.js';
import { createBundles, receiveSnapshot } from './bundle.js';
import { MIRROR_IDENTITY } from './git.js';
import { inspectCheckout } from './inspect.js';
import { takeSnapshot } from './snapshot.js';
import { storeDir } from './store.js';
import { unsafeTreePath } from './safe-write.js';
import { applied, makeWorld, move, put, sh, statusOf, type World } from './testing.js';

let world: World;
afterEach(() => world?.clean());

const idEnv = { ...process.env, ...MIRROR_IDENTITY, GIT_CONFIG_GLOBAL: '/dev/null' };
const plumbing = (store: string, args: string[], input?: string) =>
  execFileSync('git', args, { cwd: store, env: { ...idEnv, GIT_DIR: store }, input, encoding: 'utf8' }).trim();

/** The cloud holds a real snapshot from the Mac; then its work tree is swapped for one the test chose. */
async function receivedThenTampered(tamper: (store: string, work: string) => string) {
  world = makeWorld();
  put(world.mac, 'a.txt', 'changed\n');
  const co = await inspectCheckout(world.mac);
  const snap = await takeSnapshot(co, { storePath: storeDir('mac') });
  if (!snap.ok) throw new Error(snap.detail);
  const bundle = await createBundles(co, snap.snapshot, { storePath: storeDir('mac'), outDir: join(world.dir, 'out') });
  const got = await receiveSnapshot(await inspectCheckout(world.cloud), { storePath: storeDir('cloud'), bundlePath: bundle.snapshotBundle, header: bundle.header });
  if (!got.ok) throw new Error(got.detail);
  const store = storeDir('cloud');
  const [, staged, meta] = plumbing(store, ['rev-list', '--parents', '-n', '1', snap.snapshot.id]).split(' ');
  const hostileTree = tamper(store, snap.snapshot.work);
  const hostile = plumbing(store, ['commit-tree', hostileTree, '-p', staged as string, '-p', meta as string, '-m', 'hostile']);
  plumbing(store, ['update-ref', 'refs/mirror/incoming', hostile]);
  return { store, hostile };
}

/** Raw tree objects, which `git mktree` refuses to build with a `.git` entry in them. */
function rawTree(store: string, id: string): { mode: string; name: string; sha: Buffer }[] {
  const buf = execFileSync('git', ['cat-file', 'tree', id], { cwd: store, env: { ...idEnv, GIT_DIR: store }, maxBuffer: 1 << 24 });
  const out: { mode: string; name: string; sha: Buffer }[] = [];
  let i = 0;
  while (i < buf.length) {
    const sp = buf.indexOf(0x20, i);
    const nul = buf.indexOf(0, sp);
    out.push({ mode: buf.subarray(i, sp).toString(), name: buf.subarray(sp + 1, nul).toString(), sha: buf.subarray(nul + 1, nul + 21) });
    i = nul + 21;
  }
  return out;
}

function writeRawTree(store: string, entries: { mode: string; name: string; sha: Buffer }[]): string {
  const key = (e: { mode: string; name: string }) => (e.mode === '40000' ? `${e.name}/` : e.name);
  const sorted = [...entries].sort((a, b) => Buffer.compare(Buffer.from(key(a)), Buffer.from(key(b))));
  const body = Buffer.concat(sorted.flatMap((e) => [Buffer.from(`${e.mode} ${e.name}\0`), e.sha]));
  return execFileSync('git', ['hash-object', '-t', 'tree', '-w', '--literally', '--stdin'], {
    cwd: store,
    env: { ...idEnv, GIT_DIR: store },
    input: body,
    encoding: 'utf8',
  }).trim();
}

/** A tree like `work`, plus one entry at a path a tree must never hold. */
function withEntry(path: string) {
  return (store: string, work: string): string => {
    const blob = Buffer.from(plumbing(store, ['hash-object', '-w', '--stdin'], 'pwned\n'), 'hex');
    const [dir, ...rest] = path.split('/');
    const entries = rawTree(store, work);
    if (rest.length) {
      const inner = writeRawTree(store, [{ mode: '100755', name: rest.join('/'), sha: blob }]);
      entries.push({ mode: '40000', name: dir as string, sha: Buffer.from(inner, 'hex') });
    } else {
      entries.push({ mode: '100644', name: dir as string, sha: blob });
    }
    return writeRawTree(store, entries);
  };
}

describe('a snapshot from the other side is not trusted', () => {
  it('does not write into .git, however the tree names it', async () => {
    for (const evil of ['.git/hooks/post-checkout', '.GIT/hooks/post-checkout']) {
      const { hostile } = await receivedThenTampered(withEntry(evil));
      expect(hostile).toMatch(/^[0-9a-f]{40}$/);
      const r = await applyIncoming(world.cloud, { storePath: storeDir('cloud') });
      expect(r.status).toBe('failed');
      if (r.status === 'failed') expect(r.detail).toMatch(/must not be written|invalid path/);
      expect(existsSync(join(world.cloud, '.git/hooks/post-checkout'))).toBe(false);
      expect(readFileSync(join(world.cloud, 'a.txt'), 'utf8')).not.toBe('changed\n');
      world.clean();
    }
  });

  it('knows the spellings a file system folds to .git', () => {
    for (const p of ['.git/x', 'a/.git/x', '.GIT', '.git.', '.git ', 'GIT~1/x', '.g‌it/x', '../x', '/x', 'a/../x', '']) {
      expect(unsafeTreePath(p), JSON.stringify(p)).toBe(true);
    }
    for (const p of ['.gitignore', '.github/x', 'src/git.ts', 'a/.gitkeep', 'digit/x']) expect(unsafeTreePath(p), p).toBe(false);
  });

  it('refuses a manifest that names a branch git would not accept, or a state file that is not carried', async () => {
    world = makeWorld();
    put(world.mac, 'a.txt', 'changed\n');
    const co = await inspectCheckout(world.mac);
    const snap = await takeSnapshot(co, { storePath: storeDir('mac') });
    if (!snap.ok) throw new Error(snap.detail);
    const store = storeDir('mac');
    const [, , meta] = plumbing(store, ['rev-list', '--parents', '-n', '1', snap.snapshot.id]).split(' ');
    for (const patch of [{ branch: 'refs/heads/../../x' }, { branch: '--force' }, { stateFiles: ['hooks/pre-commit'] }, { head: 'not a sha' }, { unmerged: [{ stage: 1, mode: '100644', sha: 'a'.repeat(40), path: '.git/config' }] }]) {
      const manifest = { ...snap.snapshot.manifest, ...patch };
      const blob = plumbing(store, ['hash-object', '-w', '--stdin'], JSON.stringify(manifest));
      const metaTree = plumbing(store, ['mktree'], `100644 blob ${blob}\tmanifest.json\n`);
      const base = plumbing(store, ['rev-list', '--max-parents=0', meta as string]);
      const metaCommit = plumbing(store, ['commit-tree', metaTree, '-p', base, '-m', 'm']);
      const [, staged] = plumbing(store, ['rev-list', '--parents', '-n', '1', snap.snapshot.id]).split(' ');
      const s = plumbing(store, ['commit-tree', snap.snapshot.work, '-p', staged as string, '-p', metaCommit, '-m', 's']);
      plumbing(store, ['update-ref', 'refs/mirror/incoming', s]);
      const r = await applyIncoming(world.mac, { storePath: store });
      expect(r.status, JSON.stringify(patch)).toBe('failed');
    }
  });

  it('carries a file name with a newline in it, which a line-based index update would split', async () => {
    world = makeWorld();
    put(world.mac, 'odd\nname.txt', 'newline in the name\n');
    put(world.mac, 'tab\tname.txt', 'tab in the name\n');
    put(world.mac, 'ünï cödé/файл.txt', 'unicode\n');
    sh(world.mac, 'add', 'odd\nname.txt');
    applied(await move(world, 'mac', 'cloud'));
    expect(readFileSync(join(world.cloud, 'odd\nname.txt'), 'utf8')).toBe('newline in the name\n');
    expect(readFileSync(join(world.cloud, 'tab\tname.txt'), 'utf8')).toBe('tab in the name\n');
    expect(statusOf(world.cloud)).toBe(statusOf(world.mac));
    expect(sh(world.cloud, 'ls-files', '-z')).toBe(sh(world.mac, 'ls-files', '-z'));
  });
});
