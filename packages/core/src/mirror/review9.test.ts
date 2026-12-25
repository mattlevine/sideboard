import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applied, commitAll, makeWorld, move, put, seedFiles, sh, tryGit, type World } from './testing.js';

let world: World;
afterEach(() => world?.clean());

const read = (cwd: string, path: string) => readFileSync(join(cwd, path), 'utf8');
const headOf = (cwd: string) => sh(cwd, 'rev-parse', 'HEAD').trim();
const unmerged = (cwd: string) => sh(cwd, 'ls-files', '-u');
const MCP = '.mcp.json';
const NEW = '.claude/new.json';

async function synced(seed?: Record<string, string>): Promise<World> {
  const w = makeWorld(seed);
  await move(w, 'mac', 'cloud', { hold: false });
  return w;
}

/** Two branches on the cloud that both write `path`, main checked out. */
function twoVersions(w: World, path: string): void {
  sh(w.cloud, 'checkout', '-q', '-b', 'feature');
  put(w.cloud, path, '{"v":"feature"}\n');
  commitAll(w.cloud, 'feature');
  sh(w.cloud, 'checkout', '-q', 'main');
  put(w.cloud, path, '{"v":"main"}\n');
  commitAll(w.cloud, 'main');
}

describe('a file the Mac committed although it is ignored', () => {
  const addIgnored = (w: World) => {
    put(w.mac, 'dist/bundle.js', 'built on the Mac\n');
    sh(w.mac, 'add', '-f', 'dist/bundle.js');
    sh(w.mac, 'commit', '-qm', 'bundle');
  };

  it('reaches the cloud with the Mac’s HEAD: nobody there could release it', async () => {
    world = await synced();
    addIgnored(world);
    const r = applied(await move(world, 'mac', 'cloud', { hold: false }));
    expect(r.held).toEqual([]);
    expect(headOf(world.cloud)).toBe(headOf(world.mac));
    expect(read(world.cloud, 'dist/bundle.js')).toBe('built on the Mac\n');
  });

  it('replaces the cloud’s own build output there', async () => {
    world = await synced();
    put(world.cloud, 'dist/bundle.js', 'built on the cloud\n');
    addIgnored(world);
    applied(await move(world, 'mac', 'cloud', { hold: false }));
    expect(headOf(world.cloud)).toBe(headOf(world.mac));
    expect(read(world.cloud, 'dist/bundle.js')).toBe('built on the Mac\n');
  });

  it('is still held the other way, on the Mac', async () => {
    world = await synced();
    put(world.cloud, 'dist/bundle.js', 'from the cloud\n');
    sh(world.cloud, 'add', '-f', 'dist/bundle.js');
    sh(world.cloud, 'commit', '-qm', 'bundle');
    const r = await move(world, 'cloud', 'mac');
    expect(r.status === 'held' ? r.paths : r).toEqual([{ path: 'dist/bundle.js', reason: 'ignored-here' }]);
  });
});

describe('a conflicted entry at a held path', () => {
  it('is not installed where there is no stopped operation to hold', async () => {
    world = await synced({ ...seedFiles, [MCP]: '{"v":0}\n' });
    twoVersions(world, MCP);
    applied(await move(world, 'cloud', 'mac', { allowHeld: [MCP] }));
    expect(tryGit(world.cloud, 'merge', 'feature').ok).toBe(false);
    // The merge is forgotten and its conflicted entries stay.
    sh(world.cloud, 'merge', '--quit');
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(r.held.map((h) => h.path)).toEqual([MCP]);
    expect(unmerged(world.mac)).toBe('');
    expect(read(world.mac, MCP)).toBe('{"v":"main"}\n');
  });

  /**
   * Main dropped a held file that a branch changes: merging it is a conflict at a path neither HEAD has. The Mac is
   * released and on main, so it has no such file and neither side's staged tree names it.
   */
  async function modifiedAndDeleted(): Promise<World> {
    const w = await synced({ ...seedFiles, [NEW]: '{"v":0}\n' });
    sh(w.cloud, 'checkout', '-q', '-b', 'feature');
    put(w.cloud, NEW, '{"v":"feature"}\n');
    commitAll(w.cloud, 'feature');
    sh(w.cloud, 'checkout', '-q', 'main');
    sh(w.cloud, 'rm', '-q', NEW);
    sh(w.cloud, 'commit', '-qm', 'dropped');
    applied(await move(w, 'cloud', 'mac', { allowHeld: [NEW] }));
    expect(tryGit(w.cloud, 'merge', 'feature').ok).toBe(false);
    return w;
  }

  it('is listed and not installed where only the other side’s index names it', async () => {
    world = await modifiedAndDeleted();
    sh(world.cloud, 'merge', '--quit');
    rmSync(join(world.cloud, NEW));
    expect(unmerged(world.cloud)).toContain(NEW);
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(r.held.map((h) => h.path)).toEqual([NEW]);
    expect(unmerged(world.mac)).toBe('');
  });

  it('holds the whole stopped merge, though no staged tree shows it', async () => {
    world = await modifiedAndDeleted();
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(r.held.map((h) => h.reason)).toContain('git-state');
    expect(tryGit(world.mac, 'rev-parse', '-q', '--verify', 'MERGE_HEAD').ok).toBe(false);
    expect(existsSync(join(world.mac, NEW))).toBe(false);
  });
});
