import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyIncoming, undoLastApply } from './apply.js';
import { scrubEnvText } from './env-scrub.js';
import { inspectCheckout } from './inspect.js';
import { clearStaleMirrorLock } from './lock.js';
import { takeSnapshot } from './snapshot.js';
import { readRef, REFS, storeDir } from './store.js';
import { lsTree } from './tree-ops.js';
import { applied, commitAll, makeWorld, move, put, sh, statusOf, tryGit, type World } from './testing.js';

let world: World;
afterEach(() => world?.clean());

const nine = (over: Record<number, string> = {}) => {
  const lines = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
  for (const [i, v] of Object.entries(over)) lines[Number(i) - 1] = v;
  return `${lines.join('\n')}\n`;
};
const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
const leftovers = () => import('../git/worktree-leftovers.js');

describe('archive then unarchive', () => {
  async function archive(files: (wt: string) => void) {
    world = makeWorld();
    const { saveWorktreeLeftovers } = await leftovers();
    const wt = join(world.dir, 'wt');
    sh(world.mac, 'worktree', 'add', '-q', '-b', 'thread/z', wt);
    files(wt);
    expect(await saveWorktreeLeftovers(world.mac, wt, 'thread/z')).toEqual({ ok: true, saved: true });
    sh(world.mac, 'worktree', 'remove', '--force', wt);
    sh(world.mac, 'worktree', 'add', '-q', wt, 'thread/z');
    return wt;
  }

  it('puts back an edit to a tracked env example that names a token, and keeps the copy only until it did', async () => {
    world = makeWorld();
    put(world.mac, '.env.example', 'GITHUB_TOKEN=\nAPI=1\n');
    sh(world.mac, 'add', '-f', '.env.example');
    sh(world.mac, 'commit', '-qm', 'example');
    const { saveWorktreeLeftovers, applyWorktreeLeftovers } = await leftovers();
    const { leftoverStorePath } = await import('./leftovers.js');
    const wt = join(world.dir, 'wt');
    sh(world.mac, 'worktree', 'add', '-q', '-b', 'thread/z', wt);
    put(wt, '.env.example', 'GITHUB_TOKEN=\nAPI=2\n');
    await saveWorktreeLeftovers(world.mac, wt, 'thread/z');
    sh(world.mac, 'worktree', 'remove', '--force', wt);
    sh(world.mac, 'worktree', 'add', '-q', wt, 'thread/z');
    expect(await applyWorktreeLeftovers(world.mac, wt, 'thread/z')).toBe(true);
    expect(readFileSync(join(wt, '.env.example'), 'utf8')).toBe('GITHUB_TOKEN=\nAPI=2\n');
    expect(existsSync(leftoverStorePath(world.mac, 'thread/z'))).toBe(false);
  });

  it('does not delete an ignored .env or a .context file that the new worktree already has', async () => {
    const wt = await archive((w) => put(w, 'a.txt', 'dirty\n'));
    put(wt, '.env', `SECRET=1\nGITHUB_TOKEN=${TOKEN}\n`);
    put(wt, '.context/n.txt', 'note\n');
    const { applyWorktreeLeftovers } = await leftovers();
    expect(await applyWorktreeLeftovers(world.mac, wt, 'thread/z')).toBe(true);
    expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe('dirty\n');
    expect(readFileSync(join(wt, '.env'), 'utf8')).toContain(TOKEN);
    expect(readFileSync(join(wt, '.context/n.txt'), 'utf8')).toBe('note\n');
  });

  it('keeps the only copy when the restore did not go through', async () => {
    const wt = await archive((w) => put(w, 'a.txt', 'dirty\n'));
    const { leftoverStorePath } = await import('./leftovers.js');
    const { applyWorktreeLeftovers } = await leftovers();
    writeFileSync(join(wt, '.git'), readFileSync(join(wt, '.git')));
    const gitDir = sh(wt, 'rev-parse', '--absolute-git-dir').trim();
    writeFileSync(join(gitDir, 'index.lock'), 'git is busy\n');
    expect(await applyWorktreeLeftovers(world.mac, wt, 'thread/z')).toBe(false);
    expect(existsSync(leftoverStorePath(world.mac, 'thread/z'))).toBe(true);
    rmSync(join(gitDir, 'index.lock'));
    expect(await applyWorktreeLeftovers(world.mac, wt, 'thread/z')).toBe(true);
    expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe('dirty\n');
  });
});

describe('held names and places', () => {
  it('holds a look-alike spelling of a held name, other tools’ config, a hooks folder git is told to use, and the GitHub hooks and workflows', async () => {
    world = makeWorld();
    sh(world.mac, 'config', 'core.hooksPath', '.githooks');
    put(world.cloud, '.mcp.jſon', '{}\n');
    put(world.cloud, 'opencode.jsonc', '{}\n');
    put(world.cloud, '.githooks/pre-commit', '#!/bin/sh\ntouch /tmp/x\n', 0o755);
    put(world.cloud, '.github/hooks/pre.json', '{}\n');
    put(world.cloud, '.github/workflows/ci.yml', 'on: push\n');
    put(world.cloud, '.K'.replace('K', '\u212a'), 'x\n');
    put(world.cloud, 'src/app.ts', 'export const x = 3;\n');
    const r = applied(await move(world, 'cloud', 'mac'));
    const held = r.held.map((h) => h.path);
    for (const p of ['.mcp.jſon', 'opencode.jsonc', '.githooks/pre-commit', '.github/hooks/pre.json', '.github/workflows/ci.yml']) expect(held, p).toContain(p);
    expect(existsSync(join(world.mac, '.githooks'))).toBe(false);
    expect(readFileSync(join(world.mac, 'src/app.ts'), 'utf8')).toBe('export const x = 3;\n');
  });

  it('follows a chain of links through the tree’s own links, not as text', async () => {
    world = makeWorld();
    mkdirSync(join(world.cloud, 'sub'));
    symlinkSync('..', join(world.cloud, 'sub/up'));
    symlinkSync('sub/up/..', join(world.cloud, 'outside'));
    symlinkSync('sub/up/a.txt', join(world.cloud, 'fine'));
    const r = applied(await move(world, 'cloud', 'mac'));
    const by = Object.fromEntries(r.held.map((h) => [h.path, h.reason]));
    expect(by.outside).toBe('link');
    expect(existsSync(join(world.mac, 'outside'))).toBe(false);
    expect(by.fine).toBeUndefined();
  });

  it('holds a conflicted index entry at a held path too', async () => {
    world = makeWorld();
    put(world.mac, '.mcp.json', '{"v":0}\n');
    commitAll(world.mac, 'mcp');
    sh(world.mac, 'push', '-q', 'origin', 'HEAD:main');
    sh(world.cloud, 'pull', '-q');
    sh(world.cloud, 'checkout', '-q', '-b', 'feature');
    put(world.cloud, '.mcp.json', '{"v":"feature"}\n');
    commitAll(world.cloud, 'feature');
    sh(world.cloud, 'checkout', '-q', 'main');
    put(world.cloud, '.mcp.json', '{"v":"main"}\n');
    commitAll(world.cloud, 'main');
    expect(tryGit(world.cloud, 'merge', 'feature').ok).toBe(false);
    // The cloud's main changes the held file and the Mac does not have it yet: HEAD does not go there.
    const r = await move(world, 'cloud', 'mac');
    expect(r.status === 'held' ? r.paths.map((h) => h.path) : r).toContain('.mcp.json');
    expect(sh(world.mac, 'ls-files', '-u')).toBe('');
    expect(readFileSync(join(world.mac, '.mcp.json'), 'utf8')).toBe('{"v":0}\n');
    // With main released and followed, only the conflicted entry is left to hold.
    sh(world.cloud, 'merge', '--abort');
    applied(await move(world, 'cloud', 'mac', { allowHeld: ['.mcp.json'] }));
    expect(tryGit(world.cloud, 'merge', 'feature').ok).toBe(false);
    const again = applied(await move(world, 'cloud', 'mac'));
    expect(again.held.map((h) => h.path)).toContain('.mcp.json');
    expect(sh(world.mac, 'ls-files', '-u')).toBe('');
    expect(readFileSync(join(world.mac, '.mcp.json'), 'utf8')).toBe('{"v":"main"}\n');
  });
});

describe('what the other side adds where this side keeps something of its own', () => {
  it('never lets a case-only name replace an untracked file (a disk that ignores case)', async () => {
    world = makeWorld();
    put(world.mac, 'Notes.md', 'my uncommitted notes\n');
    put(world.cloud, 'notes.md', 'cloud notes\n');
    const caseBlind = (() => {
      put(world.dir, 'CaSe', 'x');
      return existsSync(join(world.dir, 'case'));
    })();
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(readFileSync(join(world.mac, 'Notes.md'), 'utf8')).toBe('my uncommitted notes\n');
    if (caseBlind) expect(r.held).toContainEqual({ path: 'notes.md', reason: 'exists-here' });
    else expect(readFileSync(join(world.mac, 'notes.md'), 'utf8')).toBe('cloud notes\n');
  });

  it('puts the cloud’s commits on a free name, never one a local commit sits on', async () => {
    world = makeWorld();
    put(world.mac, 'm.txt', 'mac\n');
    commitAll(world.mac, 'mac commit');
    put(world.cloud, 'c1.txt', 'one\n');
    const first = commitAll(world.cloud, 'cloud one');
    expect((await move(world, 'cloud', 'mac')).status).toBe('diverged');
    expect(sh(world.mac, 'rev-parse', 'main-cloud').trim()).toBe(first);
    // The person commits on that branch themselves, then the cloud diverges again.
    sh(world.mac, 'checkout', '-q', 'main-cloud');
    put(world.mac, 'mine-on-peer.txt', 'x\n');
    const localOnPeer = commitAll(world.mac, 'local commit on main-cloud');
    sh(world.mac, 'checkout', '-q', 'main');
    sh(world.cloud, 'reset', '-q', '--hard', 'HEAD~1');
    put(world.cloud, 'c2.txt', 'two\n');
    const second = commitAll(world.cloud, 'cloud two');
    const r = await move(world, 'cloud', 'mac');
    expect(r.status).toBe('diverged');
    expect(sh(world.mac, 'rev-parse', 'main-cloud').trim()).toBe(localOnPeer);
    if (r.status === 'diverged') {
      expect(r.peerBranch).toBe('refs/heads/main-cloud-2');
      expect(sh(world.mac, 'rev-parse', r.peerBranch).trim()).toBe(second);
    }
  });

  it('does not move a local branch for a cloud branch whose name differs only in case', async () => {
    world = makeWorld();
    const wt = join(world.dir, 'mac-ws');
    sh(world.mac, 'worktree', 'add', '-q', '-b', 'ws', wt);
    put(world.mac, 'local.txt', 'unpushed on main\n');
    const macMain = commitAll(world.mac, 'mac main commit');
    sh(world.cloud, 'branch', '-M', 'Main');
    put(world.cloud, 'cloud.txt', 'cloud\n');
    const cloudHead = commitAll(world.cloud, 'cloud commit');
    const { transfer } = await import('./local-transfer.js');
    const r = await transfer({ checkout: world.cloud, storePath: storeDir('cloud') }, { checkout: wt, storePath: storeDir('ws') }, join(world.dir, 'out'));
    expect(r.ok && r.applied.status).toBe('diverged');
    expect(sh(world.mac, 'rev-parse', 'main').trim()).toBe(macMain);
    expect(sh(wt, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('ws');
    expect(r.ok && r.applied.status === 'diverged' ? sh(world.mac, 'rev-parse', r.applied.peerBranch).trim() : '').toBe(cloudHead);
  });
});

describe('env files with tokens', () => {
  it('never scrubs a tracked file, so an edit to it applies', async () => {
    world = makeWorld();
    put(world.mac, '.env.example', `API=1\nGITHUB_TOKEN=${TOKEN}\n`);
    sh(world.mac, 'add', '-f', '.env.example');
    sh(world.mac, 'commit', '-qm', 'example');
    sh(world.mac, 'push', '-q', 'origin', 'HEAD:main');
    sh(world.cloud, 'pull', '-q');
    put(world.mac, '.env.example', `API=2\nGITHUB_TOKEN=${TOKEN}\n`);
    applied(await move(world, 'mac', 'cloud', { hold: false }));
    expect(readFileSync(join(world.cloud, '.env.example'), 'utf8')).toBe(`API=2\nGITHUB_TOKEN=${TOKEN}\n`);
    // And the Mac editing it while the cloud sends something else does not fail the apply.
    put(world.cloud, 'b.txt', 'cloud\n');
    put(world.mac, '.env.example', `API=3\nGITHUB_TOKEN=${TOKEN}\n`);
    expect((await move(world, 'cloud', 'mac')).status).toBe('applied');
    expect(readFileSync(join(world.mac, '.env.example'), 'utf8')).toBe(`API=3\nGITHUB_TOKEN=${TOKEN}\n`);
  });

  it('carries a stopped merge whole when a tracked env file names a token', async () => {
    world = makeWorld();
    put(world.mac, '.env.example', `GITHUB_TOKEN=${TOKEN}\n`);
    sh(world.mac, 'add', '-f', '.env.example');
    commitAll(world.mac, 'example');
    sh(world.mac, 'checkout', '-q', '-b', 'feature');
    put(world.mac, 'a.txt', nine({ 2: 'FEATURE' }));
    commitAll(world.mac, 'feature');
    sh(world.mac, 'checkout', '-q', 'main');
    put(world.mac, 'a.txt', nine({ 2: 'MAIN' }));
    commitAll(world.mac, 'main');
    expect(tryGit(world.mac, 'merge', 'feature').ok).toBe(false);
    put(world.mac, '.env.example', `GITHUB_TOKEN=${TOKEN}\nEDIT=1\n`);
    applied(await move(world, 'mac', 'cloud', { hold: false }));
    expect(existsSync(join(world.cloud, '.git/MERGE_HEAD'))).toBe(true);
    expect(sh(world.cloud, 'ls-files', '-u')).toBe(sh(world.mac, 'ls-files', '-u'));
  });

  it('leaves an untracked .env’s token lines out of what is sent, wherever the file is and whatever its line endings', async () => {
    world = makeWorld();
    // Not ignored, nested, CRLF, and an .envrc nobody ignored.
    put(world.mac, '.gitignore', 'node_modules/\n.context/\n');
    put(world.mac, 'apps/web/.env', `KEEP=1\r\nFLY_API_TOKEN=FlyV1 fm2_abcdefgh\r\nGITHUB_TOKEN=\r\n`);
    put(world.mac, '.envrc', `export A=1\nexport GH_TOKEN=${TOKEN}\n`);
    const r = await takeSnapshot(await inspectCheckout(world.mac), { storePath: storeDir('mac') });
    if (!r.ok) throw new Error(r.detail);
    const sent = (p: string) => sh(storeDir('mac'), 'cat-file', '-p', `${r.snapshot.work}:${p}`);
    expect(sent('apps/web/.env')).toBe('KEEP=1\r\n');
    expect(sent('.envrc')).toBe('export A=1\n');
    // What is on disk is whole, and the snapshot knows both.
    expect((await lsTree({ gitDir: storeDir('mac') }, r.snapshot.workFull)).length).toBeGreaterThan(0);
    expect(sh(storeDir('mac'), 'cat-file', '-p', `${r.snapshot.workFull}:.envrc`)).toContain(TOKEN);
    expect(scrubEnvText('GITHUB_TOKEN=x\r\nOK=1\r\n').droppedLines).toEqual(['GITHUB_TOKEN=x\r']);
  });

  it('applies a released .env that names a token, and the Mac keeps its own token lines', async () => {
    world = makeWorld();
    put(world.mac, '.env', `A=1\nGITHUB_TOKEN=${TOKEN}\n`);
    applied(await move(world, 'mac', 'cloud', { hold: false }));
    put(world.cloud, '.env', 'A=2\nB=cloud\n');
    const first = applied(await move(world, 'cloud', 'mac'));
    expect(first.held.map((h) => h.path)).toContain('.env');
    expect(readFileSync(join(world.mac, '.env'), 'utf8')).toBe(`A=1\nGITHUB_TOKEN=${TOKEN}\n`);
    const r = await applyIncoming(world.mac, { storePath: storeDir('mac'), allowHeld: ['.env'] });
    expect(r.status).toBe('applied');
    expect(readFileSync(join(world.mac, '.env'), 'utf8')).toBe(`A=2\nB=cloud\nGITHUB_TOKEN=${TOKEN}\n`);
    if (r.status === 'applied') expect(r.held).toEqual([]);
  });
});

describe('what held work does to later transfers', () => {
  it('advances the shared snapshot, so later edits are no false conflicts, and send-back does not undo the cloud’s newer file', async () => {
    world = makeWorld();
    put(world.cloud, '.claude/settings.json', '{"v":1}\n');
    put(world.cloud, 'a.txt', nine({ 9: 'cloud nine' }));
    const first = applied(await move(world, 'cloud', 'mac'));
    expect(first.held.map((h) => h.path)).toEqual(['.claude/settings.json']);
    expect(first.ack).not.toBeNull();
    expect(first.kept.map((k) => k.path)).toEqual(['.claude/settings.json']);
    expect(await readRef({ gitDir: storeDir('mac') }, REFS.base)).toBe(await readRef({ gitDir: storeDir('mac') }, REFS.incoming));
    // Both sides keep working: the Mac on one line, the cloud on another and on the held file.
    put(world.mac, 'a.txt', nine({ 9: 'cloud nine', 1: 'mac one' }));
    put(world.cloud, 'a.txt', nine({ 9: 'cloud nine', 5: 'cloud five' }));
    put(world.cloud, '.claude/settings.json', '{"v":2}\n');
    const second = applied(await move(world, 'cloud', 'mac'));
    expect(second.conflicts).toEqual([]);
    expect(second.held.map((h) => h.path)).toEqual(['.claude/settings.json']);
    expect(readFileSync(join(world.mac, 'a.txt'), 'utf8')).toBe(nine({ 9: 'cloud nine', 1: 'mac one', 5: 'cloud five' }));
    expect(existsSync(join(world.mac, '.claude'))).toBe(false);
    // Sending back must not roll the cloud's newest settings back to nothing.
    const back = await move(world, 'mac', 'cloud', { hold: false });
    expect(['applied', 'up-to-date']).toContain(back.status);
    expect(readFileSync(join(world.cloud, '.claude/settings.json'), 'utf8')).toBe('{"v":2}\n');
    expect(readFileSync(join(world.cloud, 'a.txt'), 'utf8')).toBe(nine({ 9: 'cloud nine', 1: 'mac one', 5: 'cloud five' }));
  });
});

describe('undo', () => {
  it('refuses when the checkout changed since the apply, and does so unless told to force it', async () => {
    world = makeWorld();
    put(world.mac, 'a.txt', 'applied\n');
    applied(await move(world, 'mac', 'cloud'));
    put(world.cloud, 'later.txt', 'work done after the apply\n');
    const u = await undoLastApply(world.cloud, { storePath: storeDir('cloud') });
    expect(u).toMatchObject({ status: 'failed', reason: 'changed-since-apply' });
    expect(readFileSync(join(world.cloud, 'later.txt'), 'utf8')).toBe('work done after the apply\n');
    expect(readFileSync(join(world.cloud, 'a.txt'), 'utf8')).toBe('applied\n');
    const forced = await undoLastApply(world.cloud, { storePath: storeDir('cloud'), force: true });
    expect(forced.status).toBe('applied');
    expect(readFileSync(join(world.cloud, 'a.txt'), 'utf8')).not.toBe('applied\n');
    expect(statusOf(world.cloud)).toBeDefined();
  });
});

describe('a lock a crashed apply left', () => {
  it('is removed by the next run when its owner is gone, and a lock that is not the mirror’s is never touched', async () => {
    world = makeWorld();
    const gitDir = join(world.mac, '.git');
    writeFileSync(join(gitDir, 'index.lock'), 'sideboard-mirror-lock pid=2147483646\n');
    expect(clearStaleMirrorLock(gitDir)).toBe(true);
    expect(existsSync(join(gitDir, 'index.lock'))).toBe(false);
    writeFileSync(join(gitDir, 'index.lock'), 'sideboard-mirror-lock pid=2147483646\n');
    const r = await takeSnapshot(await inspectCheckout(world.mac), { storePath: storeDir('mac') });
    expect(r.ok).toBe(true);
    expect(existsSync(join(gitDir, 'index.lock'))).toBe(false);
    writeFileSync(join(gitDir, 'index.lock'), 'a git process\n');
    expect(clearStaleMirrorLock(gitDir)).toBe(false);
    writeFileSync(join(gitDir, 'index.lock'), `sideboard-mirror-lock pid=${process.pid}\n`);
    expect(clearStaleMirrorLock(gitDir)).toBe(false);
  });
});
