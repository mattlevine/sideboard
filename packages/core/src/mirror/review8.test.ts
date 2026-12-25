import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applied, commitAll, makeWorld, move, put, seedFiles, sh, tryGit, type World } from './testing.js';

let world: World;
afterEach(() => world?.clean());

const read = (cwd: string, path: string) => readFileSync(join(cwd, path), 'utf8');
const staged = (cwd: string) => sh(cwd, 'diff', '--cached', '--name-status').trim();
const CI = '.github/workflows/ci.yml';
const SETTINGS = '.claude/settings.json';

/** Both sides start from one synced state. */
async function synced(seed?: Record<string, string>): Promise<World> {
  const w = makeWorld(seed);
  await move(w, 'mac', 'cloud', { hold: false });
  return w;
}

/** `git add -A` after one edit of the Mac's own: what that commit records. */
function commitEverything(cwd: string): string {
  put(cwd, 'mine.txt', 'mine\n');
  sh(cwd, 'add', '-A');
  sh(cwd, 'commit', '-qm', 'all');
  return sh(cwd, 'show', '--name-status', '--format=', 'HEAD').trim();
}

const headOf = (cwd: string, ref = 'HEAD') => sh(cwd, 'rev-parse', ref).trim();

function heldResult(r: Awaited<ReturnType<typeof move>>) {
  if (r.status !== 'held') throw new Error(`expected held, got ${JSON.stringify(r)}`);
  return r;
}

/** The cloud commits a change to a workflow and a new agent settings file, both held on the Mac. */
function commitHeld(w: World): string {
  put(w.cloud, CI, 'two\n');
  put(w.cloud, SETTINGS, '{}\n');
  return commitAll(w.cloud, 'ci and settings');
}

const withCi = () => synced({ ...seedFiles, [CI]: 'one\n' });

describe('a commit that changes a held file', () => {
  for (const newBranch of [false, true]) {
    for (const macEdit of [false, true]) {
      const where = `${newBranch ? 'a new' : 'the same'} branch, ${macEdit ? 'with' : 'without'} a Mac edit`;
      it(`does not move HEAD, so \`git add -A\` commits no old file: ${where}`, async () => {
        world = await withCi();
        if (macEdit) put(world.mac, 'b.txt', 'mac edit\n');
        const before = headOf(world.mac);
        if (newBranch) sh(world.cloud, 'checkout', '-q', '-b', 'topic');
        const tip = commitHeld(world);
        const r = heldResult(await move(world, 'cloud', 'mac'));
        expect(r.paths.map((h) => h.path)).toEqual([SETTINGS, CI]);
        expect(headOf(world.mac)).toBe(before);
        expect(headOf(world.mac, r.peerBranch)).toBe(tip);
        expect(read(world.mac, CI)).toBe('one\n');
        expect(commitEverything(world.mac)).toBe(`${macEdit ? 'M\tb.txt\n' : ''}A\tmine.txt`);
      });

      it(`is followed once the files are released: ${where}`, async () => {
        world = await withCi();
        if (macEdit) put(world.mac, 'b.txt', 'mac edit\n');
        if (newBranch) sh(world.cloud, 'checkout', '-q', '-b', 'topic');
        const tip = commitHeld(world);
        heldResult(await move(world, 'cloud', 'mac'));
        applied(await move(world, 'cloud', 'mac', { allowHeld: [CI, SETTINGS] }));
        expect(headOf(world.mac)).toBe(tip);
        expect(read(world.mac, CI)).toBe('two\n');
        expect(read(world.mac, SETTINGS)).toBe('{}\n');
        expect(staged(world.mac)).toBe('');
        expect(commitEverything(world.mac)).toBe(`${macEdit ? 'M\tb.txt\n' : ''}A\tmine.txt`);
      });
    }
  }

  it('stays held after a commit on the Mac, and both sides keep their work', async () => {
    world = await withCi();
    const tip = commitHeld(world);
    heldResult(await move(world, 'cloud', 'mac'));
    expect(commitEverything(world.mac)).toBe('A\tmine.txt');
    const mine = headOf(world.mac);
    const r = heldResult(await move(world, 'cloud', 'mac'));
    expect(headOf(world.mac)).toBe(mine);
    expect(headOf(world.mac, r.peerBranch)).toBe(tip);
    // Released now, the histories differ: that is said as such, and still nothing is lost.
    const released = await move(world, 'cloud', 'mac', { allowHeld: [CI, SETTINGS] });
    expect(released.status).toBe('diverged');
    expect(headOf(world.mac)).toBe(mine);
    expect(headOf(world.mac, r.peerBranch)).toBe(tip);
    expect(read(world.mac, CI)).toBe('one\n');
  });

  it('holds on the first apply, with no shared HEAD on record', async () => {
    world = makeWorld({ ...seedFiles, [CI]: 'one\n' });
    const before = headOf(world.mac);
    commitHeld(world);
    heldResult(await move(world, 'cloud', 'mac'));
    expect(headOf(world.mac)).toBe(before);
    expect(commitEverything(world.mac)).toBe('A\tmine.txt');
  });

  it('holds when a branch switch would leave a released file behind', async () => {
    world = await withCi();
    sh(world.cloud, 'checkout', '-q', '-b', 'topic');
    const tip = commitHeld(world);
    applied(await move(world, 'cloud', 'mac', { allowHeld: [CI, SETTINGS] }));
    sh(world.cloud, 'checkout', '-q', 'main');
    heldResult(await move(world, 'cloud', 'mac'));
    expect(headOf(world.mac)).toBe(tip);
    expect(commitEverything(world.mac)).toBe('A\tmine.txt');
  });

  it('holds on a detached HEAD, under a branch of its own', async () => {
    world = await withCi();
    sh(world.cloud, 'checkout', '-q', '--detach');
    sh(world.mac, 'checkout', '-q', '--detach');
    await move(world, 'mac', 'cloud', { hold: false });
    const before = headOf(world.mac);
    const tip = commitHeld(world);
    const r = heldResult(await move(world, 'cloud', 'mac'));
    expect(headOf(world.mac)).toBe(before);
    expect(headOf(world.mac, r.peerBranch)).toBe(tip);
  });

  it('lets HEAD move where the Mac already has the committed file, and records no revert', async () => {
    world = await withCi();
    put(world.mac, CI, 'two\n');
    put(world.cloud, CI, 'two\n');
    const tip = commitAll(world.cloud, 'ci');
    put(world.cloud, CI, 'three\n');
    applied(await move(world, 'cloud', 'mac'));
    expect(headOf(world.mac)).toBe(tip);
    expect(staged(world.mac)).toBe('');
    expect(read(world.mac, CI)).toBe('two\n');
  });

  it('leaves alone what the Mac staged there itself', async () => {
    world = await withCi();
    put(world.mac, CI, 'mac\n');
    sh(world.mac, 'add', CI);
    put(world.cloud, CI, 'two\n');
    commitAll(world.cloud, 'ci');
    heldResult(await move(world, 'cloud', 'mac'));
    expect(sh(world.mac, 'show', `:${CI}`)).toBe('mac\n');
  });
});

describe('a stopped merge with a held file in it', () => {
  it('is not installed, so finishing it by hand cannot commit the old file', async () => {
    world = await withCi();
    sh(world.cloud, 'checkout', '-q', '-b', 'feature');
    put(world.cloud, CI, 'two\n');
    put(world.cloud, 'a.txt', 'feature\n');
    commitAll(world.cloud, 'feature');
    sh(world.cloud, 'checkout', '-q', 'main');
    put(world.cloud, 'a.txt', 'main\n');
    commitAll(world.cloud, 'main');
    applied(await move(world, 'cloud', 'mac'));
    expect(tryGit(world.cloud, 'merge', 'feature').ok).toBe(false);
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(r.held.map((h) => h.reason)).toContain('git-state');
    expect(r.ack).toBeNull();
    expect(tryGit(world.mac, 'rev-parse', '-q', '--verify', 'MERGE_HEAD').ok).toBe(false);
    expect(read(world.mac, CI)).toBe('one\n');
    expect(sh(world.mac, 'status', '--porcelain', '--', CI)).toBe('');
    // Released, the file arrives; the merge stays the other side's to finish, and is followed when it does.
    applied(await move(world, 'cloud', 'mac', { allowHeld: [CI] }));
    expect(read(world.mac, CI)).toBe('two\n');
    put(world.cloud, 'a.txt', 'merged\n');
    sh(world.cloud, 'add', 'a.txt');
    sh(world.cloud, 'commit', '--no-edit', '-q');
    applied(await move(world, 'cloud', 'mac'));
    expect(headOf(world.mac)).toBe(headOf(world.cloud));
    expect(staged(world.mac)).toBe('');
    expect(commitEverything(world.mac)).toBe('A\tmine.txt');
  });
});

/** The cloud commits on main and on a branch, syncs, then merges into a conflict on a.txt. */
async function conflicted(macEdit: boolean): Promise<World> {
  const w = await synced();
  sh(w.cloud, 'checkout', '-q', '-b', 'feature');
  put(w.cloud, 'a.txt', 'feature\n');
  commitAll(w.cloud, 'feature');
  sh(w.cloud, 'checkout', '-q', 'main');
  put(w.cloud, 'a.txt', 'main\n');
  commitAll(w.cloud, 'main');
  applied(await move(w, 'cloud', 'mac'));
  expect(tryGit(w.cloud, 'merge', 'feature').ok).toBe(false);
  if (macEdit) put(w.mac, 'b.txt', 'mac edit\n');
  applied(await move(w, 'cloud', 'mac'));
  return w;
}

const cloudThen = {
  'aborts the merge': (w: World) => sh(w.cloud, 'merge', '--abort'),
  'stages a resolution': (w: World) => {
    put(w.cloud, 'a.txt', 'cloud resolution\n');
    sh(w.cloud, 'add', 'a.txt');
  },
};

describe('a version of a conflicted file committed on the Mac', () => {
  for (const [what, act] of Object.entries(cloudThen)) {
    for (const [how, macEdit] of [['without taking the merge', true], ['finishing the cloud’s merge', false]] as const) {
      it(`${how}: is not staged over when the cloud ${what}`, async () => {
        world = await conflicted(macEdit);
        put(world.mac, 'a.txt', 'mac resolution\n');
        sh(world.mac, 'add', 'a.txt');
        sh(world.mac, 'commit', '-qm', 'resolved on the Mac');
        act(world);
        applied(await move(world, 'cloud', 'mac'));
        expect(staged(world.mac)).toBe('');
        expect(read(world.mac, 'a.txt')).toBe('mac resolution\n');
      });
    }

    it(`without taking the merge, then syncing once more before the cloud ${what}`, async () => {
      world = await conflicted(true);
      put(world.mac, 'a.txt', 'mac resolution\n');
      sh(world.mac, 'add', 'a.txt');
      sh(world.mac, 'commit', '-qm', 'resolved on the Mac');
      put(world.cloud, 't.txt', 'still merging\n');
      applied(await move(world, 'cloud', 'mac'));
      act(world);
      applied(await move(world, 'cloud', 'mac'));
      expect(sh(world.mac, 'show', ':a.txt')).toBe('mac resolution\n');
    });

    it(`and one only staged stays the Mac’s when the cloud ${what}`, async () => {
      world = await conflicted(true);
      put(world.mac, 'a.txt', 'mac resolution\n');
      sh(world.mac, 'add', 'a.txt');
      act(world);
      applied(await move(world, 'cloud', 'mac'));
      expect(sh(world.mac, 'show', ':a.txt')).toBe('mac resolution\n');
    });
  }
});

describe('a file both sides add', () => {
  it('keeps the Mac’s lines and saves the cloud’s aside', async () => {
    world = await synced();
    put(world.mac, 'new.txt', 'mac\n');
    put(world.cloud, 'new.txt', 'cloud\n');
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(read(world.mac, 'new.txt')).toBe('mac\n');
    expect(r.conflicts).toEqual([{ path: 'new.txt', savedAs: '.context/mirror/cloud/new.txt' }]);
    expect(read(world.mac, '.context/mirror/cloud/new.txt')).toBe('cloud\n');
  });

  it('keeps the Mac’s lines when the Mac is the sender', async () => {
    world = await synced();
    put(world.mac, 'new.txt', 'mac\n');
    put(world.cloud, 'new.txt', 'cloud\n');
    applied(await move(world, 'mac', 'cloud', { hold: false }));
    expect(read(world.cloud, 'new.txt')).toBe('mac\n');
  });
});
