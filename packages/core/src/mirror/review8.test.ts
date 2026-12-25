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

/** What one unrelated commit on the Mac records. */
function commitMine(cwd: string): string {
  put(cwd, 'mine.txt', 'mine\n');
  sh(cwd, 'add', 'mine.txt');
  sh(cwd, 'commit', '-qm', 'mine');
  return sh(cwd, 'show', '--name-status', '--format=', 'HEAD').trim();
}

describe('held files when HEAD moves', () => {
  for (const newBranch of [false, true]) {
    for (const macEdit of [false, true]) {
      it(`are not reverted or deleted by the next commit: ${newBranch ? 'a new' : 'the same'} branch, ${macEdit ? 'with' : 'without'} a Mac edit`, async () => {
        world = await synced({ ...seedFiles, [CI]: 'one\n' });
        if (macEdit) put(world.mac, 'b.txt', 'mac edit\n');
        if (newBranch) sh(world.cloud, 'checkout', '-q', '-b', 'topic');
        put(world.cloud, CI, 'two\n');
        put(world.cloud, SETTINGS, '{}\n');
        const tip = commitAll(world.cloud, 'ci and settings');
        const r = applied(await move(world, 'cloud', 'mac'));
        expect(r.held.map((h) => h.path).sort()).toEqual([SETTINGS, CI]);
        expect(sh(world.mac, 'rev-parse', 'HEAD').trim()).toBe(tip);
        expect(read(world.mac, CI)).toBe('one\n');
        expect(staged(world.mac)).toBe('');
        expect(commitMine(world.mac)).toBe('A\tmine.txt');
        await move(world, 'mac', 'cloud', { hold: false });
        expect(read(world.cloud, CI)).toBe('two\n');
        expect(read(world.cloud, SETTINGS)).toBe('{}\n');
      });
    }
  }

  it('stay so when HEAD moves again', async () => {
    world = await synced({ ...seedFiles, [CI]: 'one\n' });
    put(world.cloud, CI, 'two\n');
    put(world.cloud, SETTINGS, '{}\n');
    commitAll(world.cloud, 'held');
    applied(await move(world, 'cloud', 'mac'));
    put(world.cloud, CI, 'three\n');
    put(world.cloud, 'a.txt', 'more\n');
    commitAll(world.cloud, 'more');
    applied(await move(world, 'cloud', 'mac'));
    expect(staged(world.mac)).toBe('');
    expect(commitMine(world.mac)).toBe('A\tmine.txt');
  });

  it('but what the Mac staged there itself stays staged', async () => {
    world = await synced({ ...seedFiles, [CI]: 'one\n' });
    put(world.mac, CI, 'mac\n');
    sh(world.mac, 'add', CI);
    put(world.cloud, CI, 'two\n');
    commitAll(world.cloud, 'ci');
    applied(await move(world, 'cloud', 'mac'));
    expect(sh(world.mac, 'show', `:${CI}`)).toBe('mac\n');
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
