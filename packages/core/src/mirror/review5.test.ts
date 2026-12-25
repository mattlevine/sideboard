import { appendFileSync, existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pathsIn } from './hook-guard.js';
import { applied, commitAll, longStatus, makeWorld, move, pushToOrigin, put, sh, tryGit, type World } from './testing.js';

let world: World;
afterEach(() => world?.clean());

const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

/** The Mac has the files and the cloud has pulled them. */
function shared(files: Record<string, string>, modes: Record<string, number> = {}) {
  world = makeWorld();
  for (const [p, c] of Object.entries(files)) put(world.mac, p, c, modes[p]);
  commitAll(world.mac, 'shared files');
  sh(world.mac, 'push', '-q', 'origin', 'HEAD:main');
  sh(world.cloud, 'pull', '-q');
}

describe('the same held snapshot twice', () => {
  it('does not wipe the cloud’s rebase when it is applied again and then handed back', async () => {
    world = makeWorld();
    sh(world.cloud, 'checkout', '-q', '-b', 'topic');
    put(world.cloud, 'a.txt', 'TOPIC\n2\n3\n4\n5\n6\n7\n8\n9\n');
    commitAll(world.cloud, 'topic one');
    put(world.cloud, 't.txt', 'topic two\n');
    commitAll(world.cloud, 'topic two');
    pushToOrigin(world, { 'a.txt': 'MAIN\n2\n3\n4\n5\n6\n7\n8\n9\n' }, 'main moved');
    expect(tryGit(world.cloud, 'rebase', 'origin/main').ok).toBe(false);
    appendFileSync(join(world.cloud, '.git/rebase-merge/git-rebase-todo'), `exec touch ${join(world.dir, 'pwned')}\n`);
    const status = longStatus(world.cloud);
    const first = applied(await move(world, 'cloud', 'mac'));
    expect(first.ack).toBeNull();
    // A retry, or a second sync, of the very same snapshot.
    const again = await move(world, 'cloud', 'mac');
    expect(again.status).toBe('applied');
    if (again.status === 'applied') expect(again.ack).toBeNull();
    const back = await move(world, 'mac', 'cloud', { hold: false });
    expect(['applied', 'up-to-date']).toContain(back.status);
    expect(existsSync(join(world.cloud, '.git/rebase-merge'))).toBe(true);
    expect(longStatus(world.cloud)).toBe(status);
  });
});

describe('the hook rule holds files, not folders', () => {
  it('lets a package’s files arrive though a hook says cd packages/web, a glob names it, or a comment mentions a file', async () => {
    shared({
      'packages/web/src/x.ts': 'export const x = 1;\n',
      'packages/web/package.json': '{}\n',
      'docs/readme.md': 'docs\n',
      'src/app.ts': 'export const x = 1;\n',
      'lefthook.yml': 'pre-commit:\n  commands:\n    lint:\n      glob: "packages/web/src/**/*.ts"\n      run: cd packages/web && npx lint-staged\n',
      '.pre-commit-config.yaml': 'repos: []\nexclude: ^docs/\n',
    });
    writeFileSync(join(world.mac, '.git/hooks/pre-commit'), '#!/bin/sh\n# runs src/app.ts checks, see docs/readme.md\ncd packages/web && npx lint-staged\n', { mode: 0o755 });
    put(world.cloud, 'packages/web/src/x.ts', 'export const x = 2;\n');
    put(world.cloud, 'packages/web/package.json', '{"v":2}\n');
    put(world.cloud, 'docs/readme.md', 'docs v2\n');
    put(world.cloud, 'src/app.ts', 'export const x = 2;\n');
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(r.held.map((h) => h.path)).toEqual([]);
    expect(readFileSync(join(world.mac, 'packages/web/src/x.ts'), 'utf8')).toBe('export const x = 2;\n');
    expect(readFileSync(join(world.mac, 'docs/readme.md'), 'utf8')).toBe('docs v2\n');
  });

  it('reads only paths, never comments, globs or folders', () => {
    expect(pathsIn('cd packages/web && npx x\n# see src/app.ts\nrun: lint scripts/a.sh # and scripts/b.sh\n')).toEqual(expect.arrayContaining(['packages/web', 'scripts/a.sh']));
    expect(pathsIn('# only src/app.ts here')).toEqual([]);
    expect(pathsIn('echo scripts/b.sh # scripts/c.sh')).not.toContain('scripts/c.sh');
  });
});

describe('common hook styles', () => {
  it('follows a hook that is a link, and variables, command substitution, ./name and sh name in front of a path', async () => {
    shared(
      {
        'scripts/hook.sh': '#!/bin/sh\n"$(git rev-parse --show-toplevel)/scripts/a.sh"\n"$ROOT/scripts/b.sh"\n"${ROOT}/scripts/c.sh"\n./gradlew test\nsh precommit\nbash -e tools/d.sh\n',
        'scripts/a.sh': 'echo a\n',
        'scripts/b.sh': 'echo b\n',
        'scripts/c.sh': 'echo c\n',
        gradlew: '#!/bin/sh\n',
        precommit: '#!/bin/sh\n',
        'tools/d.sh': 'echo d\n',
        'scripts/unrelated.sh': 'echo not named by a hook\n',
      },
      { 'scripts/hook.sh': 0o755, 'scripts/a.sh': 0o755, gradlew: 0o755 },
    );
    symlinkSync(join(world.mac, 'scripts/hook.sh'), join(world.mac, '.git/hooks/pre-commit'));
    const paths = ['scripts/hook.sh', 'scripts/a.sh', 'scripts/b.sh', 'scripts/c.sh', 'gradlew', 'precommit', 'tools/d.sh', 'scripts/unrelated.sh'];
    for (const p of paths) put(world.cloud, p, `changed ${p}\n`);
    const r = applied(await move(world, 'cloud', 'mac'));
    const held = new Set(r.held.map((h) => h.path));
    for (const p of paths.filter((x) => x !== 'scripts/unrelated.sh')) expect(held.has(p), p).toBe(true);
    expect(held.has('scripts/unrelated.sh')).toBe(false);
    expect(readFileSync(join(world.mac, 'scripts/unrelated.sh'), 'utf8')).toBe('changed scripts/unrelated.sh\n');
    expect(readFileSync(join(world.mac, 'scripts/a.sh'), 'utf8')).toBe('echo a\n');
  });

  it('reads every lefthook config spelling for the scripts it names', async () => {
    shared({
      'tools/x.sh': 'x\n', 'tools/y.sh': 'y\n', 'tools/z.sh': 'z\n', 'tools/w.sh': 'w\n',
      'lefthook-local.yml': 'pre-commit:\n  commands:\n    a:\n      run: tools/x.sh\n',
      '.lefthook.toml': '[pre-commit.commands.b]\nrun = "tools/y.sh"\n',
      '.lefthook.json': '{"pre-commit":{"commands":{"c":{"run":"tools/z.sh"}}}}\n',
      '.lefthook.jsonc': '{ // c\n "pre-commit": {"commands": {"d": {"run": "tools/w.sh"}}}}\n',
    });
    for (const p of ['tools/x.sh', 'tools/y.sh', 'tools/z.sh', 'tools/w.sh']) put(world.cloud, p, 'evil\n');
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(r.held.map((h) => h.path).sort()).toEqual(['tools/w.sh', 'tools/x.sh', 'tools/y.sh', 'tools/z.sh']);
  });
});

describe('a conflict at a tracked env file after a round trip', () => {
  it('leaves the Mac’s index as it was: still conflicted, never staged as deleted, and its own stages whole', async () => {
    world = makeWorld();
    put(world.mac, '.env.local', 'API=1\n');
    sh(world.mac, 'add', '-f', '.env.local');
    sh(world.mac, 'commit', '-qm', 'env');
    put(world.mac, '.env.local', `API=2\nGITHUB_TOKEN=${TOKEN}\n`);
    sh(world.mac, 'stash', 'push', '-q');
    put(world.mac, '.env.local', 'API=3\n');
    commitAll(world.mac, 'env changed');
    expect(tryGit(world.mac, 'stash', 'pop').ok).toBe(false);
    const before = sh(world.mac, 'ls-files', '-s', '.env.local');
    applied(await move(world, 'mac', 'cloud', { hold: false }));
    put(world.cloud, 'a.txt', 'cloud change\n');
    applied(await move(world, 'cloud', 'mac'));
    expect(sh(world.mac, 'status', '--porcelain')).toContain('UU .env.local');
    expect(sh(world.mac, 'status', '--porcelain')).not.toMatch(/^D /m);
    expect(sh(world.mac, 'ls-files', '-s', '.env.local')).toBe(before);
    expect(sh(world.mac, 'show', ':3:.env.local')).toContain(TOKEN);
    expect(readFileSync(join(world.mac, 'a.txt'), 'utf8')).toBe('cloud change\n');
  });
});
