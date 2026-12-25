import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acknowledge, applyIncoming, undoLastApply } from './apply.js';
import { createBundles } from './bundle.js';
import { heldLinkTarget } from './held.js';
import { inspectCheckout } from './inspect.js';
import { takeSnapshot } from './snapshot.js';
import { checkStateFile, plausibleBranchRef } from './state-files.js';
import { readRef, REFS, storeDir } from './store.js';
import { applied, commitAll, makeWorld, move, put, sh, statusOf, tryGit, type World } from './testing.js';

let world: World;
afterEach(() => world?.clean());

const nine = (over: Record<number, string> = {}) => {
  const lines = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
  for (const [i, v] of Object.entries(over)) lines[Number(i) - 1] = v;
  return `${lines.join('\n')}\n`;
};

describe('held: what an independent review found', () => {
  it('holds a link named like a held folder, other tools’ own folders, .gitmodules, and links that reach held places or leave the checkout', async () => {
    world = makeWorld();
    put(world.cloud, '.context/evil/settings.json', '{"hooks":{}}\n');
    symlinkSync('.context/evil', join(world.cloud, '.claude'));
    put(world.cloud, 'opencode.json', '{}\n');
    put(world.cloud, '.opencode/plugin/x.js', 'x\n');
    put(world.cloud, '.zed/settings.json', '{}\n');
    put(world.cloud, '.gitmodules', '[submodule "x"]\n\tpath = x\n\turl = https://example.test/x\n');
    symlinkSync('.claude/settings.json', join(world.cloud, 'sneaky'));
    symlinkSync('/Users/someone/.ssh', join(world.cloud, 'outside'));
    symlinkSync('../../elsewhere', join(world.cloud, 'climb'));
    symlinkSync('a.txt', join(world.cloud, 'harmless'));
    const r = applied(await move(world, 'cloud', 'mac'));
    const held = Object.fromEntries(r.held.map((h) => [h.path, h.reason]));
    expect(held['.claude']).toBe('runs-by-itself');
    for (const p of ['opencode.json', '.opencode/plugin/x.js', '.zed/settings.json', '.gitmodules']) expect(held[p], p).toBe('runs-by-itself');
    for (const p of ['sneaky', 'outside', 'climb']) expect(held[p], p).toBe('link');
    expect(held.harmless).toBeUndefined();
    expect(existsSync(join(world.mac, '.claude'))).toBe(false);
    expect(readFileSync(join(world.mac, 'harmless'), 'utf8')).toBe(readFileSync(join(world.mac, 'a.txt'), 'utf8'));
  });

  it('knows which link targets are held', () => {
    expect(heldLinkTarget('a/link', '../.claude/x')).toBe(true);
    expect(heldLinkTarget('link', '/etc/passwd')).toBe(true);
    expect(heldLinkTarget('a/link', '../../up')).toBe(true);
    expect(heldLinkTarget('a/link', '../b/c.txt')).toBe(false);
    expect(heldLinkTarget('link', 'sibling.txt')).toBe(false);
  });
});

describe('a submodule is looked at without running anything it configured', () => {
  it('does not run a filter its own config names, and still sees it is dirty', async () => {
    world = makeWorld();
    const lib = join(world.dir, 'lib');
    sh(world.dir, 'init', '-q', '-b', 'main', lib);
    put(lib, 'l.txt', 'lib\n');
    commitAll(lib, 'lib');
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'libs/lib'], { cwd: world.mac, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
    commitAll(world.mac, 'add submodule');
    const sub = join(world.mac, 'libs/lib');
    const marker = join(world.dir, 'sub-ran');
    const subGit = sh(sub, 'rev-parse', '--absolute-git-dir').trim();
    sh(sub, 'config', 'filter.x.clean', `sh -c 'touch ${marker}; cat'`);
    sh(sub, 'config', 'core.fsmonitor', `touch ${marker}; echo`);
    writeFileSync(join(sub, '.gitattributes'), '* filter=x\n');
    put(sub, 'l.txt', 'dirty inside\n');
    expect(existsSync(subGit)).toBe(true);
    const r = await takeSnapshot(await inspectCheckout(world.mac), { storePath: storeDir('mac') });
    if (!r.ok) throw new Error(r.detail);
    expect(existsSync(marker)).toBe(false);
    expect(r.snapshot.manifest.named).toContainEqual(expect.objectContaining({ kind: 'submodule-dirty', path: 'libs/lib' }));
  });
});

describe('acknowledgements', () => {
  it('accepts only the snapshot this side last sent', async () => {
    world = makeWorld();
    put(world.mac, 'a.txt', 'one\n');
    const co = await inspectCheckout(world.mac);
    const snap = await takeSnapshot(co, { storePath: storeDir('mac') });
    if (!snap.ok) throw new Error(snap.detail);
    const store = { gitDir: storeDir('mac') };
    // Nothing sent yet: nothing can be acknowledged, not the newest snapshot and not the base.
    expect(await acknowledge(storeDir('mac'), snap.snapshot.id)).toBe(false);
    const bundle = await createBundles(co, snap.snapshot, { storePath: storeDir('mac'), outDir: join(world.dir, 'out') });
    expect(await acknowledge(storeDir('mac'), bundle.header.prerequisite.id)).toBe(false);
    expect(await acknowledge(storeDir('mac'), 'f'.repeat(40))).toBe(false);
    expect(await readRef(store, REFS.base)).toBeNull();
    // A newer snapshot that was never sent cannot be acknowledged either.
    put(world.mac, 'a.txt', 'two\n');
    const newer = await takeSnapshot(co, { storePath: storeDir('mac') });
    if (!newer.ok) throw new Error(newer.detail);
    expect(await acknowledge(storeDir('mac'), newer.snapshot.id)).toBe(false);
    expect(await acknowledge(storeDir('mac'), snap.snapshot.id)).toBe(true);
    expect(await readRef(store, REFS.base)).toBe(snap.snapshot.id);
  });

  it('treats a base it cannot read as none, instead of failing every apply from then on', async () => {
    world = makeWorld();
    put(world.mac, 'a.txt', 'one\n');
    applied(await move(world, 'mac', 'cloud'));
    // Something that is not a snapshot where the base should be.
    sh(storeDir('cloud'), 'update-ref', REFS.base, sh(storeDir('cloud'), 'rev-list', '--max-parents=0', REFS.latest).trim().split('\n')[0] as string);
    put(world.mac, 'a.txt', 'two\n');
    expect((await move(world, 'mac', 'cloud')).status).toBe('applied');
    expect(readFileSync(join(world.cloud, 'a.txt'), 'utf8')).toBe('two\n');
  });
});

describe('branches and commits', () => {
  it('does not move a branch that another worktree has checked out, or switch the workspace to it', async () => {
    world = makeWorld();
    const wt = join(world.dir, 'mac-ws');
    sh(world.mac, 'worktree', 'add', '-q', '-b', 'ws', wt);
    put(world.mac, 'local.txt', 'on main, unpushed\n');
    const macMain = commitAll(world.mac, 'mac main commit');
    put(world.cloud, 'cloud.txt', 'cloud\n');
    commitAll(world.cloud, 'cloud commit');
    const { transfer } = await import('./local-transfer.js');
    const r = await transfer({ checkout: world.cloud, storePath: storeDir('cloud') }, { checkout: wt, storePath: storeDir('ws') }, join(world.dir, 'out'));
    expect(r.ok && r.applied.status).toBe('diverged');
    expect(sh(world.mac, 'rev-parse', 'main').trim()).toBe(macMain);
    expect(sh(wt, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('ws');
    expect(sh(wt, 'status', '--porcelain')).toBe('');
    expect(sh(wt, 'rev-parse', 'main-cloud').trim()).toBe(sh(world.cloud, 'rev-parse', 'HEAD').trim());
  });

  it('keeps a clean receiver’s own commit when no snapshot was ever shared and the histories differ', async () => {
    world = makeWorld();
    put(world.mac, 'm.txt', 'mac\n');
    const macHead = commitAll(world.mac, 'mac commit');
    put(world.cloud, 'c.txt', 'cloud\n');
    commitAll(world.cloud, 'cloud commit');
    const r = await move(world, 'cloud', 'mac');
    expect(r.status).toBe('diverged');
    expect(sh(world.mac, 'rev-parse', 'HEAD').trim()).toBe(macHead);
    expect(existsSync(join(world.mac, 'c.txt'))).toBe(false);
  });

  it('refuses before writing anything when the branch cannot be created (a branch named like its folder)', async () => {
    world = makeWorld();
    sh(world.mac, 'branch', 'feat');
    sh(world.cloud, 'checkout', '-q', '-b', 'feat/x');
    put(world.cloud, 'n.txt', 'n\n');
    commitAll(world.cloud, 'on feat/x');
    put(world.cloud, 'a.txt', 'dirty\n');
    const before = statusOf(world.mac);
    const r = await move(world, 'cloud', 'mac');
    expect(r.status).toBe('failed');
    expect(statusOf(world.mac)).toBe(before);
    expect(existsSync(join(world.mac, 'n.txt'))).toBe(false);
    expect(sh(world.mac, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main');
  });

  it('keeps a git add and a commit made while the apply was starting', async () => {
    world = makeWorld();
    put(world.mac, 'from-mac.txt', 'x\n');
    const { transfer } = await import('./local-transfer.js');
    let calls = 0;
    // The second look at "is a turn running" is right after the receiver's own snapshot: the gap an agent can use.
    const gap = () => {
      calls++;
      if (calls === 2) {
        put(world.cloud, 'added-in-gap.txt', 'added\n');
        sh(world.cloud, 'add', 'added-in-gap.txt');
        put(world.cloud, 'committed-in-gap.txt', 'c\n');
        sh(world.cloud, 'add', 'committed-in-gap.txt');
        sh(world.cloud, 'commit', '-qm', 'made in the gap');
      }
      return false;
    };
    const r = await transfer({ checkout: world.mac, storePath: storeDir('mac') }, { checkout: world.cloud, storePath: storeDir('cloud') }, join(world.dir, 'out'), { turnRunning: gap });
    expect(r.ok).toBe(true);
    expect(sh(world.cloud, 'log', '--format=%s', '-3')).toContain('made in the gap');
    expect(existsSync(join(world.cloud, 'committed-in-gap.txt'))).toBe(true);
    expect(existsSync(join(world.cloud, 'from-mac.txt'))).toBe(true);
    expect(sh(world.cloud, 'status', '--porcelain')).not.toMatch(/committed-in-gap/);
  });

  it('keeps the earlier undo copy when a later apply fails', async () => {
    world = makeWorld();
    put(world.mac, 'a.txt', 'first\n');
    applied(await move(world, 'mac', 'cloud'));
    const afterFirst = statusOf(world.cloud);
    // The second apply fails whole: an oversized file stands in the way.
    put(world.cloud, 'huge.bin', Buffer.alloc(4096, 1));
    put(world.mac, 'huge.bin', 'small\n');
    expect((await move(world, 'mac', 'cloud', { limits: { maxFileBytes: 1024 } })).status).toBe('failed');
    rmSync(join(world.cloud, 'huge.bin'));
    const u = await undoLastApply(world.cloud, { storePath: storeDir('cloud') });
    expect(u.status).toBe('applied');
    expect(readFileSync(join(world.cloud, 'a.txt'), 'utf8')).not.toBe('first\n');
    expect(afterFirst).not.toBe(statusOf(world.cloud));
  });
});

describe('who keeps the lines', () => {
  it('the Mac’s stay when the Mac is the one sending, and the cloud’s own version is saved', async () => {
    world = makeWorld();
    put(world.mac, 'a.txt', nine({ 5: 'five' }));
    applied(await move(world, 'mac', 'cloud'));
    put(world.mac, 'a.txt', nine({ 5: 'five', 2: 'MAC two' }));
    put(world.cloud, 'a.txt', nine({ 5: 'five', 2: 'CLOUD two' }));
    const r = applied(await move(world, 'mac', 'cloud'));
    expect(r.conflicts).toEqual([{ path: 'a.txt', savedAs: '.context/mirror/local/a.txt' }]);
    expect(readFileSync(join(world.cloud, 'a.txt'), 'utf8')).toBe(nine({ 5: 'five', 2: 'MAC two' }));
    expect(readFileSync(join(world.cloud, '.context/mirror/local/a.txt'), 'utf8')).toBe(nine({ 5: 'five', 2: 'CLOUD two' }));
    // And it holds: the cloud sending back changes nothing about those lines.
    expect((await move(world, 'cloud', 'mac')).status).toBe('up-to-date');
    expect(readFileSync(join(world.mac, 'a.txt'), 'utf8')).toBe(nine({ 5: 'five', 2: 'MAC two' }));
  });
});

describe('touched, replaced and unusual files', () => {
  it('applies over a file that was touched but not changed', async () => {
    world = makeWorld();
    put(world.mac, 'a.txt', nine({ 5: 'five' }));
    applied(await move(world, 'mac', 'cloud'));
    const touched = new Date(Date.now() + 5000);
    utimesSync(join(world.cloud, 'a.txt'), touched, touched);
    put(world.mac, 'a.txt', nine({ 5: 'five', 1: 'mac' }));
    expect((await move(world, 'mac', 'cloud')).status).toBe('applied');
    expect(readFileSync(join(world.cloud, 'a.txt'), 'utf8')).toBe(nine({ 5: 'five', 1: 'mac' }));
  });

  it('snapshots a tree where a tracked folder became a file', async () => {
    world = makeWorld();
    rmSync(join(world.mac, 'src'), { recursive: true });
    writeFileSync(join(world.mac, 'src'), 'now a file\n');
    const r = await takeSnapshot(await inspectCheckout(world.mac), { storePath: storeDir('mac') });
    expect(r.ok).toBe(true);
    applied(await move(world, 'mac', 'cloud'));
    expect(readFileSync(join(world.cloud, 'src'), 'utf8')).toBe('now a file\n');
    expect(statusOf(world.cloud)).toBe(statusOf(world.mac));
  });

  it('snapshots a checkout that uses a split index', async () => {
    world = makeWorld();
    sh(world.mac, 'config', 'core.splitIndex', 'true');
    sh(world.mac, 'update-index', '--split-index');
    put(world.mac, 'a.txt', 'changed\n');
    sh(world.mac, 'add', 'a.txt');
    put(world.mac, 'new.txt', 'n\n');
    expect(execFileSync('ls', [join(world.mac, '.git')], { encoding: 'utf8' })).toMatch(/sharedindex\./);
    applied(await move(world, 'mac', 'cloud'));
    expect(statusOf(world.cloud)).toBe(statusOf(world.mac));
  });

  it('does not follow a rename, so an edit never lands at the path the file was moved to', async () => {
    world = makeWorld();
    put(world.mac, 'a.txt', nine({ 5: 'five' }));
    applied(await move(world, 'mac', 'cloud'));
    mkdirSync(join(world.mac, '.claude'));
    writeFileSync(join(world.mac, '.claude/a.txt'), nine({ 5: 'five' }));
    rmSync(join(world.mac, 'a.txt'));
    put(world.cloud, 'a.txt', nine({ 5: 'five', 1: 'cloud edit' }));
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(readFileSync(join(world.mac, '.claude/a.txt'), 'utf8')).toBe(nine({ 5: 'five' }));
    expect(r.conflicts.map((c) => c.path)).toEqual(['a.txt']);
  });

  it('puts a file that a directory replaced aside as a conflict, without leaving the merge’s own leftover in the tree', async () => {
    world = makeWorld();
    put(world.mac, 'b.txt', 'one\n');
    applied(await move(world, 'mac', 'cloud'));
    put(world.mac, 'b.txt', 'mac edit\n');
    rmSync(join(world.cloud, 'b.txt'));
    put(world.cloud, 'b.txt/inside.txt', 'cloud made it a folder\n');
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(r.conflicts.map((c) => c.path)).toEqual(['b.txt']);
    expect(readFileSync(join(world.mac, 'b.txt'), 'utf8')).toBe('mac edit\n');
    expect(sh(world.mac, 'ls-files', '--others', '--exclude-standard')).not.toMatch(/~[0-9a-f]{40}/);
    expect(readFileSync(join(world.mac, '.context/mirror/cloud/b.txt/inside.txt'), 'utf8')).toBe('cloud made it a folder\n');
  });
});

describe('archive’s saved work', () => {
  const leftovers = () => import('../git/worktree-leftovers.js');

  it('is not lost when a restore could not use it and the worktree is archived again clean', async () => {
    world = makeWorld();
    const { saveWorktreeLeftovers, applyWorktreeLeftovers } = await leftovers();
    const { leftoverStorePath } = await import('./leftovers.js');
    const wt = join(world.dir, 'wt');
    sh(world.mac, 'worktree', 'add', '-q', '-b', 'thread/x', wt);
    put(wt, 'a.txt', 'dirty\n');
    expect(await saveWorktreeLeftovers(world.mac, wt, 'thread/x')).toEqual({ ok: true, saved: true });
    sh(world.mac, 'worktree', 'remove', '--force', wt);
    // A clean archive of the same branch must not delete what is kept for it.
    sh(world.mac, 'worktree', 'add', '-q', wt, 'thread/x');
    expect(await saveWorktreeLeftovers(world.mac, wt, 'thread/x')).toEqual({ ok: true, saved: false });
    expect(existsSync(leftoverStorePath(world.mac, 'thread/x'))).toBe(true);
    expect(await applyWorktreeLeftovers(world.mac, wt, 'thread/x')).toBe(true);
    expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe('dirty\n');
  });

  it('puts the saved changes on a branch that moved since, without undoing the later commit', async () => {
    world = makeWorld();
    const { saveWorktreeLeftovers, applyWorktreeLeftovers } = await leftovers();
    const wt = join(world.dir, 'wt');
    sh(world.mac, 'worktree', 'add', '-q', '-b', 'thread/y', wt);
    put(wt, 'a.txt', nine({ 1: 'saved edit' }));
    put(wt, 'u.txt', 'untracked\n');
    await saveWorktreeLeftovers(world.mac, wt, 'thread/y');
    sh(world.mac, 'worktree', 'remove', '--force', wt);
    // The branch advanced while the chat was archived.
    sh(world.mac, 'worktree', 'add', '-q', wt, 'thread/y');
    put(wt, 'newer.txt', 'later commit\n');
    commitAll(wt, 'later commit');
    expect(await applyWorktreeLeftovers(world.mac, wt, 'thread/y')).toBe(true);
    expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe(nine({ 1: 'saved edit' }));
    expect(readFileSync(join(wt, 'u.txt'), 'utf8')).toBe('untracked\n');
    expect(existsSync(join(wt, 'newer.txt'))).toBe(true);
    // Only the saved work shows as changed: the later commit is not a reverse change.
    expect(sh(wt, 'status', '--porcelain')).toBe(' M a.txt\n?? u.txt\n');
    expect(sh(wt, 'log', '-1', '--format=%s').trim()).toBe('later commit');
  });
});

describe('what the other side writes into state files', () => {
  it('refuses a rebase branch that git would not take, and a merge strategy that is not built in', () => {
    const b = (s: string) => Buffer.from(s);
    expect(checkStateFile('rebase-merge/head-name', b('refs/heads/a..b\n'))).not.toBeNull();
    expect(checkStateFile('rebase-merge/head-name', b('refs/heads/a/b-c\n'))).toBeNull();
    expect(checkStateFile('rebase-merge/strategy', b('ort\n'))).toBeNull();
    expect(checkStateFile('rebase-merge/strategy', b('evil\n'))).not.toBeNull();
    for (const bad of ['refs/heads/', 'refs/heads/a.lock', 'refs/heads/.hidden', 'refs/heads/a b', 'refs/heads/a@{1}', 'refs/heads/-x', 'refs/tags/x']) {
      expect(plausibleBranchRef(bad), bad).toBe(false);
    }
  });
});

// keep imports used by every test file in one place
void tryGit;
void applyIncoming;
