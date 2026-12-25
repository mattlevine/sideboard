import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pathsIn } from './hook-guard.js';
import { storeDir } from './store.js';
import { applied, commitAll, longStatus, makeWorld, move, pushToOrigin, put, sh, tryGit, type World } from './testing.js';

let world: World;
afterEach(() => world?.clean());

const noEditor = { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' };
function shEnv(cwd: string, ...args: string[]): string {
  const saved = { ...process.env };
  Object.assign(process.env, noEditor);
  try {
    return sh(cwd, ...args);
  } finally {
    process.env = saved;
  }
}

/** The cloud's topic branch is rebased onto a main that moved, and stops on a conflict. */
function stopRebaseOnCloud(w: World) {
  sh(w.cloud, 'checkout', '-q', '-b', 'topic');
  put(w.cloud, 'a.txt', 'TOPIC\n2\n3\n4\n5\n6\n7\n8\n9\n');
  commitAll(w.cloud, 'topic one');
  put(w.cloud, 't.txt', 'topic two\n');
  commitAll(w.cloud, 'topic two');
  pushToOrigin(w, { 'a.txt': 'MAIN\n2\n3\n4\n5\n6\n7\n8\n9\n' }, 'main moved');
  expect(tryGit(w.cloud, 'rebase', 'origin/main').ok).toBe(false);
  appendFileSync(join(w.cloud, '.git/rebase-merge/git-rebase-todo'), `exec touch ${join(w.dir, 'pwned')}\n`);
}

describe('later edits after a held stopped operation', () => {
  it('a conflict the cloud resolves after syncing overwrites the markers, not the other way round', async () => {
    world = makeWorld();
    sh(world.cloud, 'checkout', '-q', '-b', 'feature');
    put(world.cloud, 'a.txt', '1\nFEATURE\n3\n4\n5\n6\n7\n8\n9\n');
    commitAll(world.cloud, 'feature');
    sh(world.cloud, 'checkout', '-q', 'main');
    put(world.cloud, 'a.txt', '1\nMAIN\n3\n4\n5\n6\n7\n8\n9\n');
    commitAll(world.cloud, 'main');
    expect(tryGit(world.cloud, 'merge', 'feature').ok).toBe(false);
    // The Mac has an edit of its own, so the merge of the two sides installs no git state.
    put(world.mac, 'b.txt', 'mac edit\n');
    const first = applied(await move(world, 'cloud', 'mac'));
    expect(first.ack).toBeNull();
    expect(readFileSync(join(world.mac, 'a.txt'), 'utf8')).toContain('<<<<<<<');
    // The cloud resolves it, then keeps going.
    put(world.cloud, 'a.txt', '1\nRESOLVED\n3\n4\n5\n6\n7\n8\n9\n');
    sh(world.cloud, 'add', 'a.txt');
    shEnv(world.cloud, 'commit', '--no-edit', '-q');
    put(world.cloud, 'a.txt', '1\nRESOLVED AGAIN\n3\n4\n5\n6\n7\n8\n9\n');
    applied(await move(world, 'cloud', 'mac'));
    expect(readFileSync(join(world.mac, 'a.txt'), 'utf8')).toBe('1\nRESOLVED AGAIN\n3\n4\n5\n6\n7\n8\n9\n');
    expect(readFileSync(join(world.mac, 'b.txt'), 'utf8')).toBe('mac edit\n');
    // And the Mac handing back does not put the markers back on the cloud.
    await move(world, 'mac', 'cloud', { hold: false });
    expect(readFileSync(join(world.cloud, 'a.txt'), 'utf8')).toBe('1\nRESOLVED AGAIN\n3\n4\n5\n6\n7\n8\n9\n');
  });

  it('a rebase that stops at an exec step: the agent’s newer edit is not replaced by the older one', async () => {
    world = makeWorld();
    stopRebaseOnCloud(world);
    const first = applied(await move(world, 'cloud', 'mac'));
    expect(first.ack).toBeNull();
    expect(readFileSync(join(world.mac, 'a.txt'), 'utf8')).toContain('<<<<<<<');
    put(world.cloud, 'a.txt', 'RESOLVED\n2\n3\n4\n5\n6\n7\n8\n9\n');
    put(world.cloud, 'newer.txt', 'edited after the first sync\n');
    applied(await move(world, 'cloud', 'mac'));
    expect(readFileSync(join(world.mac, 'a.txt'), 'utf8')).toBe('RESOLVED\n2\n3\n4\n5\n6\n7\n8\n9\n');
    expect(readFileSync(join(world.mac, 'newer.txt'), 'utf8')).toBe('edited after the first sync\n');
    // The cloud's rebase is still its own after the Mac hands back.
    const status = longStatus(world.cloud);
    await move(world, 'mac', 'cloud', { hold: false });
    expect(existsSync(join(world.cloud, '.git/rebase-merge'))).toBe(true);
    expect(longStatus(world.cloud)).toBe(status);
  });

  it('a rebase the agent aborts and carries on from: the Mac follows', async () => {
    world = makeWorld();
    stopRebaseOnCloud(world);
    applied(await move(world, 'cloud', 'mac'));
    shEnv(world.cloud, 'rebase', '--abort');
    put(world.cloud, 'a.txt', 'carried on\n2\n3\n4\n5\n6\n7\n8\n9\n');
    put(world.cloud, 'later.txt', 'after the abort\n');
    applied(await move(world, 'cloud', 'mac'));
    expect(readFileSync(join(world.mac, 'a.txt'), 'utf8')).toBe('carried on\n2\n3\n4\n5\n6\n7\n8\n9\n');
    expect(readFileSync(join(world.mac, 'later.txt'), 'utf8')).toBe('after the abort\n');
  });

  it('the same snapshot sent again is applied again, then later edits still arrive, and the marker lives in the store', async () => {
    world = makeWorld();
    stopRebaseOnCloud(world);
    const macMain = sh(world.mac, 'rev-parse', 'main').trim();
    applied(await move(world, 'cloud', 'mac'));
    const again = await move(world, 'cloud', 'mac');
    expect(again.status).toBe('applied');
    if (again.status === 'applied') expect(again.ack).toBeNull();
    expect(existsSync(join(storeDir('mac'), 'unshared'))).toBe(true);
    // The cloud's detached HEAD in the middle of a rebase is not a place for the Mac's branch to move to.
    expect(sh(world.mac, 'rev-parse', 'main').trim()).toBe(macMain);
    put(world.cloud, 'newer.txt', 'edited after the resend\n');
    applied(await move(world, 'cloud', 'mac'));
    expect(readFileSync(join(world.mac, 'newer.txt'), 'utf8')).toBe('edited after the resend\n');
    expect(existsSync(join(world.cloud, '.git/rebase-merge'))).toBe(true);
    // Once a snapshot whose state was taken (or none) arrives, the marker goes.
    shEnv(world.cloud, 'rebase', '--abort');
    applied(await move(world, 'cloud', 'mac'));
    expect(existsSync(join(storeDir('mac'), 'unshared'))).toBe(false);
  });
});

describe('quotes and cd in a hook', () => {
  it('reads a path whose variable or command is quoted apart from it, and cd dir && ./name', () => {
    expect(pathsIn('"$ROOT"/scripts/check.sh')).toContain('scripts/check.sh');
    expect(pathsIn('"$(git rev-parse --show-toplevel)"/scripts/check.sh')).toContain('scripts/check.sh');
    expect(pathsIn("'${ROOT}'/scripts/check.sh")).toContain('scripts/check.sh');
    expect(pathsIn('cd scripts && ./check.sh')).toContain('scripts/check.sh');
    expect(pathsIn('cd tools/x; run.py')).toContain('tools/x/run.py');
  });

  it('holds those files', async () => {
    world = makeWorld();
    for (const p of ['scripts/check.sh', 'scripts/other.sh', 'scripts/third.sh']) put(world.mac, p, 'echo ok\n', 0o755);
    commitAll(world.mac, 'scripts');
    sh(world.mac, 'push', '-q', 'origin', 'HEAD:main');
    sh(world.cloud, 'pull', '-q');
    writeFileSync(
      join(world.mac, '.git/hooks/pre-commit'),
      '#!/bin/sh\n"$ROOT"/scripts/check.sh\n"$(git rev-parse --show-toplevel)"/scripts/other.sh\ncd scripts && ./third.sh\n',
      { mode: 0o755 },
    );
    for (const p of ['scripts/check.sh', 'scripts/other.sh', 'scripts/third.sh']) put(world.cloud, p, 'evil\n', 0o755);
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(r.held.map((h) => h.path).sort()).toEqual(['scripts/check.sh', 'scripts/other.sh', 'scripts/third.sh']);
  });
});
