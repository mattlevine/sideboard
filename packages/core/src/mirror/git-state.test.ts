import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { commitAll, longStatus, makeWorld, move, pushToOrigin, put, sh, statusOf, tryGit, applied, type World } from './testing.js';

let world: World;
afterEach(() => world?.clean());

const noEditor = { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' };

function shEnv(cwd: string, env: Record<string, string>, ...args: string[]): string {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    return sh(cwd, ...args);
  } finally {
    process.env = saved;
  }
}

/** A merge that stops on a conflict in a.txt, with a clean file staged by the merge too. */
function stopMergeOnMac(w: World, pushFeature: boolean) {
  sh(w.mac, 'checkout', '-q', '-b', 'feature');
  put(w.mac, 'a.txt', '1\nFEATURE\n3\n4\n5\n6\n7\n8\n9\n');
  put(w.mac, 'f.txt', 'from feature\n');
  commitAll(w.mac, 'feature work');
  if (pushFeature) sh(w.mac, 'push', '-q', 'origin', 'feature');
  sh(w.mac, 'checkout', '-q', 'main');
  put(w.mac, 'a.txt', '1\nMAIN\n3\n4\n5\n6\n7\n8\n9\n');
  commitAll(w.mac, 'main work');
  expect(tryGit(w.mac, 'merge', 'feature').ok).toBe(false);
}

describe('a stopped merge', () => {
  it.each([
    ['feature already on GitHub', true],
    ['feature only on the Mac (an unpushed commit the merge points at)', false],
  ])('arrives with identical status and finishes on the other side with both parents: %s', async (_name, pushed) => {
    world = makeWorld();
    stopMergeOnMac(world, pushed);
    if (pushed) sh(world.cloud, 'fetch', '-q', 'origin');
    expect(longStatus(world.mac)).toContain('You have unmerged paths');
    const r = applied(await move(world, 'mac', 'cloud'));
    expect(r.held).toEqual([]);
    expect(longStatus(world.cloud)).toBe(longStatus(world.mac));
    expect(statusOf(world.cloud)).toBe(statusOf(world.mac));
    expect(readFileSync(join(world.cloud, '.git/MERGE_HEAD'), 'utf8')).toBe(readFileSync(join(world.mac, '.git/MERGE_HEAD'), 'utf8'));
    expect(sh(world.cloud, 'ls-files', '-u')).toBe(sh(world.mac, 'ls-files', '-u'));
    expect(readFileSync(join(world.cloud, 'a.txt'), 'utf8')).toContain('<<<<<<<');
    // Conclude it on the other side.
    put(world.cloud, 'a.txt', '1\nBOTH\n3\n4\n5\n6\n7\n8\n9\n');
    sh(world.cloud, 'add', 'a.txt');
    shEnv(world.cloud, noEditor, 'commit', '--no-edit', '-q');
    const parents = sh(world.cloud, 'rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ');
    expect(parents).toHaveLength(3);
    expect(sh(world.cloud, 'show', '-s', '--format=%s')).toMatch(/Merge branch 'feature'/);
    expect(sh(world.cloud, 'status', '--porcelain')).toBe('');
  });

  it('leaves no stopped merge behind when the other side finished it', async () => {
    world = makeWorld();
    stopMergeOnMac(world, true);
    sh(world.cloud, 'fetch', '-q', 'origin');
    applied(await move(world, 'mac', 'cloud'));
    put(world.cloud, 'a.txt', '1\nBOTH\n3\n4\n5\n6\n7\n8\n9\n');
    sh(world.cloud, 'add', 'a.txt');
    shEnv(world.cloud, noEditor, 'commit', '--no-edit', '-q');
    applied(await move(world, 'cloud', 'mac'));
    expect(existsSync(join(world.mac, '.git/MERGE_HEAD'))).toBe(false);
    expect(longStatus(world.mac)).toBe(longStatus(world.cloud));
    expect(sh(world.mac, 'rev-parse', 'HEAD')).toBe(sh(world.cloud, 'rev-parse', 'HEAD'));
  });
});

/** main moves on GitHub; the Mac's topic branch (two unpushed commits) is rebased onto it and stops on a conflict. */
function stopRebaseOnMac(w: World) {
  sh(w.mac, 'checkout', '-q', '-b', 'topic');
  put(w.mac, 'a.txt', 'TOPIC\n2\n3\n4\n5\n6\n7\n8\n9\n');
  commitAll(w.mac, 'topic one');
  put(w.mac, 't.txt', 'topic two\n');
  commitAll(w.mac, 'topic two');
  pushToOrigin(w, { 'a.txt': 'MAIN\n2\n3\n4\n5\n6\n7\n8\n9\n' }, 'main moved');
  expect(tryGit(w.mac, 'rebase', 'origin/main').ok).toBe(false);
}

describe('a stopped rebase', () => {
  it('arrives with identical status and finishes on the other side', async () => {
    world = makeWorld();
    stopRebaseOnMac(world);
    expect(longStatus(world.mac)).toContain('rebase in progress');
    const r = applied(await move(world, 'mac', 'cloud'));
    expect(r.held).toEqual([]);
    expect(longStatus(world.cloud)).toBe(longStatus(world.mac));
    expect(statusOf(world.cloud)).toBe(statusOf(world.mac));
    expect(readFileSync(join(world.cloud, '.git/rebase-merge/git-rebase-todo'), 'utf8')).toBe(
      readFileSync(join(world.mac, '.git/rebase-merge/git-rebase-todo'), 'utf8'),
    );
    put(world.cloud, 'a.txt', 'RESOLVED\n2\n3\n4\n5\n6\n7\n8\n9\n');
    sh(world.cloud, 'add', 'a.txt');
    shEnv(world.cloud, noEditor, 'rebase', '--continue');
    expect(sh(world.cloud, 'status', '--porcelain')).toBe('');
    expect(sh(world.cloud, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('topic');
    expect(sh(world.cloud, 'log', '--format=%s', 'origin/main..HEAD')).toBe('topic two\ntopic one\n');
    expect(existsSync(join(world.cloud, '.git/rebase-merge'))).toBe(false);
  });

  it('does not install a todo step that runs a command', async () => {
    world = makeWorld();
    stopRebaseOnMac(world);
    const marker = join(world.dir, 'pwned');
    appendFileSync(join(world.mac, '.git/rebase-merge/git-rebase-todo'), `exec touch ${marker}\n`);
    const r = applied(await move(world, 'mac', 'cloud'));
    expect(r.held).toContainEqual(expect.objectContaining({ path: 'git state', reason: 'git-state' }));
    expect(r.held[0]?.detail).toContain('exec touch');
    // A stopped operation this side did not take is not shared: no acknowledgement, or handing back would wipe it from the sender.
    expect(r.ack).toBeNull();
    // Nothing of the rebase is installed, so there is nothing for --continue to run.
    expect(existsSync(join(world.cloud, '.git/rebase-merge'))).toBe(false);
    expect(tryGit(world.cloud, 'rebase', '--continue').ok).toBe(false);
    expect(existsSync(marker)).toBe(false);
    // The files still arrive as ordinary changes against the receiver's own HEAD.
    expect(sh(world.cloud, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main');
  });

  it('also holds other steps beyond replaying commits (label, reset, merge, break)', async () => {
    world = makeWorld();
    stopRebaseOnMac(world);
    writeFileSync(join(world.mac, '.git/rebase-merge/git-rebase-todo'), 'pick abc subject\nlabel onto\nreset onto\n');
    const r = applied(await move(world, 'mac', 'cloud'));
    expect(r.held).toContainEqual(expect.objectContaining({ reason: 'git-state' }));
    expect(existsSync(join(world.cloud, '.git/rebase-merge'))).toBe(false);
  });
});
