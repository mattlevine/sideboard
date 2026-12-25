import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyIncoming } from './apply.js';
import { storeDir } from './store.js';
import { applied, commitAll, makeWorld, move, put, sh, statusOf, type World } from './testing.js';

let world: World;
afterEach(() => world?.clean());

const nine = (...over: Record<number, string>[]) => {
  const lines = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
  for (const o of over) for (const [i, v] of Object.entries(o)) lines[Number(i) - 1] = v;
  return `${lines.join('\n')}\n`;
};

/** Both checkouts start from the same snapshot, which the Mac sent and the cloud acknowledged. */
async function synced(extra: Record<string, string> = {}) {
  world = makeWorld();
  put(world.mac, 'a.txt', nine({ 5: 'five edited' }));
  for (const [p, c] of Object.entries(extra)) put(world.mac, p, c);
  applied(await move(world, 'mac', 'cloud'));
  expect(statusOf(world.cloud)).toBe(statusOf(world.mac));
}

describe('both sides changed: the cloud sends to a Mac that kept working', () => {
  it('takes changes that do not collide, even in the same file', async () => {
    await synced();
    put(world.mac, 'a.txt', nine({ 5: 'five edited', 1: 'MAC one' }));
    put(world.cloud, 'a.txt', nine({ 5: 'five edited', 9: 'CLOUD nine' }));
    put(world.cloud, 'c.txt', 'cloud only\n');
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(r.mode).toBe('merged');
    expect(r.conflicts).toEqual([]);
    expect(readFileSync(join(world.mac, 'a.txt'), 'utf8')).toBe(nine({ 5: 'five edited', 1: 'MAC one', 9: 'CLOUD nine' }));
    expect(readFileSync(join(world.mac, 'c.txt'), 'utf8')).toBe('cloud only\n');
  });

  it('raises only the real conflicts and keeps the Mac’s lines, with no conflict markers', async () => {
    await synced({ 'd.txt': 'doomed\n' });
    put(world.mac, 'a.txt', nine({ 5: 'five edited', 2: 'MAC two' }));
    rmSync(join(world.mac, 'd.txt'));
    put(world.mac, 'fresh.txt', 'mac fresh\n');
    const cloudA = nine({ 5: 'five edited', 2: 'CLOUD two', 8: 'CLOUD eight' });
    put(world.cloud, 'a.txt', cloudA);
    put(world.cloud, 'd.txt', 'cloud changed what the mac deleted\n');
    put(world.cloud, 'b.txt', 'cloud bee\n');
    put(world.cloud, 'c.txt', 'cloud new\n');
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(r.conflicts.map((c) => c.path).sort()).toEqual(['a.txt', 'd.txt']);
    // The Mac's lines stay, whole file, no markers.
    expect(readFileSync(join(world.mac, 'a.txt'), 'utf8')).toBe(nine({ 5: 'five edited', 2: 'MAC two' }));
    expect(readFileSync(join(world.mac, 'a.txt'), 'utf8')).not.toMatch(/[<>=]{7}/);
    expect(existsSync(join(world.mac, 'd.txt'))).toBe(false);
    // The cloud's version is saved beside it, where nothing reads it by accident.
    expect(readFileSync(join(world.mac, '.context/mirror/cloud/a.txt'), 'utf8')).toBe(cloudA);
    expect(readFileSync(join(world.mac, '.context/mirror/cloud/d.txt'), 'utf8')).toBe('cloud changed what the mac deleted\n');
    expect(r.conflicts.find((c) => c.path === 'a.txt')?.savedAs).toBe('.context/mirror/cloud/a.txt');
    // What did not collide came in.
    expect(readFileSync(join(world.mac, 'b.txt'), 'utf8')).toBe('cloud bee\n');
    expect(readFileSync(join(world.mac, 'c.txt'), 'utf8')).toBe('cloud new\n');
    expect(readFileSync(join(world.mac, 'fresh.txt'), 'utf8')).toBe('mac fresh\n');
    // The saved copies are not sent back as work.
    const back = applied(await move(world, 'mac', 'cloud'));
    expect(back.changed).not.toContain('.context/mirror/cloud/a.txt');
    expect(existsSync(join(world.cloud, '.context/mirror'))).toBe(false);
  });

  it('writes nothing outside the checkout when .context/mirror is a link', async () => {
    await synced();
    const outside = join(world.dir, 'outside');
    mkdirSync(outside);
    mkdirSync(join(world.mac, '.context'), { recursive: true });
    symlinkSync(outside, join(world.mac, '.context/mirror'));
    put(world.mac, 'a.txt', nine({ 5: 'five edited', 2: 'MAC two' }));
    put(world.cloud, 'a.txt', nine({ 5: 'five edited', 2: 'CLOUD two' }));
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(r.conflicts).toEqual([{ path: 'a.txt', savedAs: null }]);
    expect(existsSync(join(outside, 'cloud'))).toBe(false);
  });

  it('moves the branch forward and keeps the Mac’s uncommitted work, with a clean status', async () => {
    await synced();
    put(world.cloud, 'n.txt', 'committed in the cloud\n');
    commitAll(world.cloud, 'cloud commit');
    put(world.mac, 'b.txt', 'mac edit\n');
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(r.mode).toBe('merged');
    expect(r.headMoved).toBe(true);
    expect(sh(world.mac, 'rev-parse', 'HEAD')).toBe(sh(world.cloud, 'rev-parse', 'HEAD'));
    expect(sh(world.mac, 'status', '--porcelain')).toContain(' M b.txt');
    // The cloud's commit is not shown as a reversed staged change.
    expect(sh(world.mac, 'status', '--porcelain')).not.toMatch(/n\.txt/);
    expect(sh(world.mac, 'diff', 'HEAD', '--stat')).toContain('b.txt');
    expect(readFileSync(join(world.mac, 'n.txt'), 'utf8')).toBe('committed in the cloud\n');
  });

  it('keeps the Mac’s branch when both committed, and puts the cloud’s commits on <branch>-cloud', async () => {
    await synced();
    put(world.mac, 'm.txt', 'mac commit\n');
    const macHead = commitAll(world.mac, 'mac commit');
    put(world.cloud, 'k.txt', 'cloud commit\n');
    const cloudHead = commitAll(world.cloud, 'cloud commit');
    put(world.mac, 'wip.txt', 'mac uncommitted\n');
    const filesBefore = statusOf(world.mac);
    const r = await move(world, 'cloud', 'mac');
    expect(r).toEqual({ status: 'diverged', branch: 'refs/heads/main', peerBranch: 'refs/heads/main-cloud' });
    expect(sh(world.mac, 'rev-parse', 'HEAD').trim()).toBe(macHead);
    expect(sh(world.mac, 'rev-parse', 'refs/heads/main-cloud').trim()).toBe(cloudHead);
    expect(statusOf(world.mac)).toBe(filesBefore);
    // Neither side force-pushes: nothing was pushed, and the cloud's branch is a plain ref beside the Mac's.
    expect(sh(world.origin, 'log', '--format=%s', 'main').trim()).toBe('seed');
    expect(sh(world.mac, 'branch', '--list', 'main-cloud').trim()).toBe('main-cloud');
  });
});

describe('held until the person looks', () => {
  const held = {
    '.claude/settings.json': '{"hooks":{}}\n',
    '.codex/config.toml': 'x = 1\n',
    '.mcp.json': '{}\n',
    '.husky/pre-commit': 'echo hi\n',
    '.Cursor/rules': 'r\n',
    '.gitattributes': '*.txt text\n',
    'pkg/.vscode/tasks.json': '{}\n',
    '.sideboard/settings.toml': 'a = 1\n',
  };

  it('does not write what runs by itself on the Mac, names it, and writes the rest', async () => {
    await synced();
    for (const [p, c] of Object.entries(held)) put(world.cloud, p, c);
    put(world.cloud, 'src/app.ts', 'export const x = 99;\n');
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(readFileSync(join(world.mac, 'src/app.ts'), 'utf8')).toBe('export const x = 99;\n');
    for (const p of Object.keys(held)) expect(existsSync(join(world.mac, p))).toBe(false);
    expect(r.held.map((h) => h.path).sort()).toEqual(Object.keys(held).sort());
    expect(r.held.find((h) => h.path === '.mcp.json')?.reason).toBe('runs-by-itself');
    // Held work is not a snapshot both sides hold, so it is not acknowledged.
    expect(r.ack).not.toBeNull();
    expect(r.kept.map((k) => k.path).sort()).toEqual(Object.keys(held).sort());
  });

  it('holds a committed env file the cloud changed, and never carries one that is not committed', async () => {
    await synced();
    put(world.mac, '.env', 'A=1\n');
    sh(world.mac, 'add', '-f', '.env');
    sh(world.mac, 'commit', '-qm', 'env');
    applied(await move(world, 'mac', 'cloud', { hold: false }));
    put(world.cloud, '.env', 'A=2\n');
    // Not committed: env files like this travel on their own path (§25.5), never in a snapshot.
    put(world.cloud, '.envrc', 'export A=1\n');
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(r.held).toEqual([{ path: '.env', reason: 'env-file' }]);
    expect(readFileSync(join(world.mac, '.env'), 'utf8')).toBe('A=1\n');
    expect(existsSync(join(world.mac, '.envrc'))).toBe(false);
  });

  it('holds in a merge of two changed sides too', async () => {
    await synced();
    put(world.mac, 'b.txt', 'mac side\n');
    put(world.cloud, '.claude/settings.json', '{}\n');
    put(world.cloud, 'c.txt', 'c\n');
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(r.mode).toBe('merged');
    expect(existsSync(join(world.mac, '.claude/settings.json'))).toBe(false);
    expect(existsSync(join(world.mac, 'c.txt'))).toBe(true);
    expect(r.held).toEqual([{ path: '.claude/settings.json', reason: 'runs-by-itself' }]);
  });

  it('writes a held path once the person releases it, and only that one', async () => {
    await synced();
    put(world.cloud, '.claude/settings.json', '{"a":1}\n');
    put(world.cloud, '.mcp.json', '{}\n');
    await move(world, 'cloud', 'mac');
    const r = await applyIncoming(world.mac, { storePath: storeDir('mac'), allowHeld: ['.claude/settings.json'] });
    expect(r.status).toBe('applied');
    expect(readFileSync(join(world.mac, '.claude/settings.json'), 'utf8')).toBe('{"a":1}\n');
    expect(existsSync(join(world.mac, '.mcp.json'))).toBe(false);
    if (r.status === 'applied') expect(r.held.map((h) => h.path)).toEqual(['.mcp.json']);
  });

  it('does not hold on a cloud workspace, which has none of the Mac’s files to protect', async () => {
    await synced();
    put(world.mac, '.claude/settings.json', '{}\n');
    put(world.mac, '.env', 'K=v\n');
    const r = applied(await move(world, 'mac', 'cloud', { hold: false }));
    expect(r.held).toEqual([]);
    expect(readFileSync(join(world.cloud, '.claude/settings.json'), 'utf8')).toBe('{}\n');
    expect(existsSync(join(world.cloud, '.env'))).toBe(false);
  });

  it('never carries git’s own hooks or config', async () => {
    await synced();
    mkdirSync(join(world.cloud, '.git/hooks'), { recursive: true });
    writeFileSync(join(world.cloud, '.git/hooks/pre-commit'), '#!/bin/sh\ntouch /tmp/x\n');
    chmodSync(join(world.cloud, '.git/hooks/pre-commit'), 0o755);
    sh(world.cloud, 'config', 'core.fsmonitor', 'touch /tmp/never');
    const configBefore = readFileSync(join(world.mac, '.git/config'), 'utf8');
    put(world.cloud, 'c.txt', 'c\n');
    applied(await move(world, 'cloud', 'mac'));
    expect(existsSync(join(world.mac, '.git/hooks/pre-commit'))).toBe(false);
    expect(readFileSync(join(world.mac, '.git/config'), 'utf8')).toBe(configBefore);
  });
});
