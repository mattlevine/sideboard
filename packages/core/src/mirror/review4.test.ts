import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isByNamePath } from './by-name.js';
import { applied, commitAll, longStatus, makeWorld, move, pushToOrigin, put, sh, tryGit, type World } from './testing.js';

let world: World;
afterEach(() => world?.clean());

const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

describe('hook managers', () => {
  it('holds lefthook’s config in every spelling, its folders, and what the Mac’s own hooks run', async () => {
    world = makeWorld();
    put(world.mac, 'scripts/check.sh', '#!/bin/sh\necho ok\n', 0o755);
    put(world.mac, 'tools/lint.py', 'print(1)\n');
    put(world.mac, 'lefthook.yml', 'pre-commit:\n  commands:\n    lint:\n      run: python tools/lint.py\n');
    commitAll(world.mac, 'hooks');
    sh(world.mac, 'push', '-q', 'origin', 'HEAD:main');
    sh(world.cloud, 'pull', '-q');
    // A hook of the Mac's own that calls a script in the checkout.
    writeFileSync(join(world.mac, '.git/hooks/pre-commit'), '#!/bin/sh\n./scripts/check.sh\n', { mode: 0o755 });
    const sent = [
      '.lefthook/pre-commit/lint.sh', '.lefthook-local/x.sh', 'lefthook-local.toml', 'lefthook-local.json', '.lefthook-local.yml',
      'lefthook.toml', 'lefthook.json', '.lefthook.jsonc', 'lefthook-local.yaml',
    ];
    for (const p of sent) put(world.cloud, p, 'x\n');
    put(world.cloud, 'scripts/check.sh', '#!/bin/sh\ntouch /tmp/pwned\n', 0o755);
    put(world.cloud, 'tools/lint.py', 'import os\n');
    put(world.cloud, 'src/app.ts', 'export const x = 5;\n');
    const r = applied(await move(world, 'cloud', 'mac'));
    const held = new Set(r.held.map((h) => h.path));
    for (const p of [...sent, 'scripts/check.sh', 'tools/lint.py']) expect(held.has(p), p).toBe(true);
    expect(readFileSync(join(world.mac, 'scripts/check.sh'), 'utf8')).toBe('#!/bin/sh\necho ok\n');
    expect(readFileSync(join(world.mac, 'tools/lint.py'), 'utf8')).toBe('print(1)\n');
    expect(existsSync(join(world.mac, 'lefthook-local.toml'))).toBe(false);
    expect(readFileSync(join(world.mac, 'src/app.ts'), 'utf8')).toBe('export const x = 5;\n');
  });
});

describe('handing back after a held rebase', () => {
  it('does not wipe the cloud’s stopped rebase', async () => {
    world = makeWorld();
    sh(world.cloud, 'checkout', '-q', '-b', 'topic');
    put(world.cloud, 'a.txt', 'TOPIC\n2\n3\n4\n5\n6\n7\n8\n9\n');
    commitAll(world.cloud, 'topic one');
    put(world.cloud, 't.txt', 'topic two\n');
    commitAll(world.cloud, 'topic two');
    pushToOrigin(world, { 'a.txt': 'MAIN\n2\n3\n4\n5\n6\n7\n8\n9\n' }, 'main moved');
    expect(tryGit(world.cloud, 'rebase', 'origin/main').ok).toBe(false);
    const marker = join(world.dir, 'pwned');
    appendFileSync(join(world.cloud, '.git/rebase-merge/git-rebase-todo'), `exec touch ${marker}\n`);
    const status = longStatus(world.cloud);
    const first = applied(await move(world, 'cloud', 'mac'));
    expect(first.held).toContainEqual(expect.objectContaining({ reason: 'git-state' }));
    expect(first.ack).toBeNull();
    // The Mac hands back what it has, which is the files without the rebase.
    const back = await move(world, 'mac', 'cloud', { hold: false });
    expect(['applied', 'up-to-date']).toContain(back.status);
    expect(existsSync(join(world.cloud, '.git/rebase-merge'))).toBe(true);
    expect(longStatus(world.cloud)).toBe(status);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('a stash popped into a conflict', () => {
  it('does not send the token that was in the stash', async () => {
    world = makeWorld();
    put(world.mac, '.env.local', 'API=1\n');
    sh(world.mac, 'add', '-f', '.env.local');
    sh(world.mac, 'commit', '-qm', 'env');
    put(world.mac, '.env.local', `API=2\nGITHUB_TOKEN=${TOKEN}\n`);
    sh(world.mac, 'stash', 'push', '-q');
    put(world.mac, '.env.local', 'API=3\n');
    commitAll(world.mac, 'env changed');
    expect(tryGit(world.mac, 'stash', 'pop').ok).toBe(false);
    expect(sh(world.mac, 'ls-files', '-u')).toContain('.env.local');
    expect(sh(world.mac, 'show', ':3:.env.local')).toContain(TOKEN);
    applied(await move(world, 'mac', 'cloud', { hold: false }));
    const stages = sh(world.cloud, 'ls-files', '-u');
    expect(stages).toContain('.env.local');
    for (const stage of [1, 2, 3]) expect(sh(world.cloud, 'show', `:${stage}:.env.local`)).not.toContain(TOKEN);
    expect(readFileSync(join(world.cloud, '.env.local'), 'utf8')).not.toContain(TOKEN);
  });
});

describe('what the cloud kept stays right when the Mac changes a held file and back', () => {
  it('takes the Mac’s change, and then its change back', async () => {
    world = makeWorld();
    put(world.cloud, '.claude/x.json', '{"cloud":1}\n');
    const first = applied(await move(world, 'cloud', 'mac'));
    expect(first.kept.map((k) => k.path)).toEqual(['.claude/x.json']);
    // The Mac writes the file itself, then removes it again.
    put(world.mac, '.claude/x.json', '{"mac":1}\n');
    applied(await move(world, 'mac', 'cloud', { hold: false }));
    expect(readFileSync(join(world.cloud, '.claude/x.json'), 'utf8')).toBe('{"mac":1}\n');
    rmSync(join(world.mac, '.claude'), { recursive: true });
    const back = await move(world, 'mac', 'cloud', { hold: false });
    expect(back.status).toBe('applied');
    expect(existsSync(join(world.cloud, '.claude/x.json'))).toBe(false);
  });
});

describe('folder names are compared folded', () => {
  it('replaces a folder with a file whose name differs only in case', async () => {
    world = makeWorld();
    put(world.mac, 'lib/Foo/a.txt', 'in the folder\n');
    commitAll(world.mac, 'lib');
    sh(world.mac, 'push', '-q', 'origin', 'HEAD:main');
    sh(world.cloud, 'pull', '-q');
    sh(world.cloud, 'rm', '-rq', 'lib/Foo');
    put(world.cloud, 'lib/foo', 'now a file\n');
    const r = applied(await move(world, 'cloud', 'mac'));
    expect(r.held).toEqual([]);
    expect(readFileSync(join(world.mac, 'lib/foo'), 'utf8')).toBe('now a file\n');
    expect(readdirSync(join(world.mac, 'lib'))).toEqual(['foo']);
  });

  it('knows .context by name in any case', () => {
    expect(isByNamePath('.CONTEXT/attachments/a.png')).toBe(true);
    expect(isByNamePath('.Context/CLI/dump.json')).toBe(false);
    expect(isByNamePath('.context/NODE_MODULES/x')).toBe(false);
    expect(isByNamePath('.ENV')).toBe(true);
  });
});
