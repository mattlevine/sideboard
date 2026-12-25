import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyIncoming } from './apply.js';
import { createBundles, receiveSnapshot } from './bundle.js';
import { scrubEnvText } from './env-scrub.js';
import { heldReason, isHeldPath } from './held.js';
import { inspectCheckout } from './inspect.js';
import { safeRel, safeWrite } from './safe-write.js';
import { takeSnapshot } from './snapshot.js';
import { checkRebaseTodo, checkStateFile } from './state-files.js';
import { storeDir } from './store.js';
import { commitAll, makeWorld, put, sh, type World } from './testing.js';

describe('held paths', () => {
  it('matches what runs by itself, at any depth, whatever the case', () => {
    for (const p of [
      '.claude/settings.json', 'a/b/.claude/x', '.CLAUDE/x', '.codex/c.toml', '.cursor/rules/r', '.sideboard/settings.toml', '.conductor/x',
      '.mcp.json', 'pkg/.mcp.json', '.vscode/tasks.json', '.envrc', 'x/.envrc', '.husky/pre-commit', '.gitattributes', 'sub/.gitattributes',
      '.env', '.env.local', 'apps/web/.env.production',
    ]) expect(isHeldPath(p), p).toBe(true);
    // The last segment counts too (a link named .claude is the folder), and so do the other tools' own folders.
    for (const p of ['.claude', 'a/.codex', 'opencode.json', '.opencode/plugin/x.js', '.zed/settings.json', '.gemini/settings.json', '.idea/workspace.xml', '.gitmodules', '.devcontainer/devcontainer.json', 'opencode.jsonc', '.github/hooks/pre.json', '.github/workflows/ci.yml']) {
      expect(isHeldPath(p), p).toBe(true);
    }
    for (const p of ['src/app.ts', 'README.md', 'claude.md', '.claudeignore', 'env.ts', '.environment', 'docs/.claude-notes.md', '.github/CODEOWNERS', '.github/ISSUE_TEMPLATE/bug.md']) {
      expect(isHeldPath(p), p).toBe(false);
    }
    expect(heldReason('.env')).toBe('env-file');
    expect(heldReason('.mcp.json')).toBe('runs-by-itself');
  });
});

describe('rebase todo', () => {
  it('allows commands that replay commits, comments and blank lines, and holds everything else', () => {
    const ok = 'pick a1 one\nreword b2 two\nedit c3\nsquash d4\nfixup e5\ndrop f6\np a\nr b\ne c\ns d\nf e\nd f\n# comment\n\n  pick 1 indented\nnoop\n';
    expect(checkRebaseTodo(ok).held).toEqual([]);
    const bad = 'pick a1 one\nexec rm -rf ~\nx echo hi\nbreak\nb\nlabel onto\nreset onto\nmerge -C abc foo\nupdate-ref refs/heads/x\nt x\nl y\nm z\nu w\n';
    expect(checkRebaseTodo(bad).held).toHaveLength(12);
  });

  it('checks every carried state file by its shape', () => {
    const sha = 'a'.repeat(40);
    const b = (s: string) => Buffer.from(s);
    expect(checkStateFile('MERGE_HEAD', b(`${sha}\n`))).toBeNull();
    expect(checkStateFile('MERGE_HEAD', b('not a sha\n'))).not.toBeNull();
    expect(checkStateFile('rebase-merge/head-name', b('refs/heads/topic\n'))).toBeNull();
    expect(checkStateFile('rebase-merge/head-name', b('detached HEAD\n'))).toBeNull();
    expect(checkStateFile('rebase-merge/head-name', b('refs/heads/x\nexec evil\n'))).not.toBeNull();
    expect(checkStateFile('rebase-merge/msgnum', b('2\n'))).toBeNull();
    expect(checkStateFile('rebase-merge/msgnum', b('2; rm -rf\n'))).not.toBeNull();
    expect(checkStateFile('rebase-merge/author-script', b("GIT_AUTHOR_NAME='a'\nGIT_AUTHOR_EMAIL='b'\nGIT_AUTHOR_DATE='@1 +0000'\n"))).toBeNull();
    expect(checkStateFile('rebase-merge/author-script', b("GIT_AUTHOR_NAME='a'\nPATH=/evil\n"))).not.toBeNull();
    expect(checkStateFile('rebase-merge/git-rebase-todo', b('pick a b\nexec x\n'))).toContain('exec x');
    expect(checkStateFile('rebase-merge/strategy_opts', b('--ours -Xtheirs\n'))).toBeNull();
    expect(checkStateFile('rebase-merge/strategy_opts', b('$(evil)\n'))).not.toBeNull();
    expect(checkStateFile('config', b('x'))).toContain('not a carried');
    expect(checkStateFile('hooks/pre-commit', b('x'))).toContain('not a carried');
    expect(checkStateFile('rebase-merge/../config', b('x'))).toContain('not a carried');
  });
});

describe('env files', () => {
  it('leaves out GitHub, Fly and Sprites tokens, only the value, and keeps the rest', () => {
    const text = [
      'API_URL=https://x.test',
      'GITHUB_TOKEN=whatever',
      'GH_TOKEN=x',
      'MY_PAT=ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'CUSTOM=github_pat_abcdefghijklmnopqrstuvwxyz0123',
      'FLY_API_TOKEN=FlyV1 fm2_abcdefghijkl',
      'FLY_ACCESS_TOKEN=x',
      'SPRITES_TOKEN=x',
      'OTHER=fm1_abcdefghijklmnop',
      'export KEEP=1',
      '# comment',
      'DATABASE_URL=postgres://u:p@h/db',
    ].join('\n');
    const out = scrubEnvText(text);
    expect(out.text.split('\n')).toEqual(['API_URL=https://x.test', 'export KEEP=1', '# comment', 'DATABASE_URL=postgres://u:p@h/db']);
    expect(out.dropped).toEqual(['GITHUB_TOKEN', 'GH_TOKEN', 'MY_PAT', 'CUSTOM', 'FLY_API_TOKEN', 'FLY_ACCESS_TOKEN', 'SPRITES_TOKEN', 'OTHER']);
  });
});

describe('writing under a root', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('refuses paths that climb out, name .git, or go through a link', () => {
    dir = mkdtempSync(join(tmpdir(), 'sb-safe-'));
    const root = join(dir, 'root');
    const outside = join(dir, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    for (const bad of ['../x', 'a/../../x', '/etc/x', '.git/config', 'a/.GIT/hooks/x', '', 'a//b', 'a/./b']) expect(safeRel(bad), bad).toBe(false);
    expect(safeWrite(root, 'ok/deep/file.txt', Buffer.from('hi'))).toBe(true);
    expect(readFileSync(join(root, 'ok/deep/file.txt'), 'utf8')).toBe('hi');
    symlinkSync(outside, join(root, 'link'));
    expect(safeWrite(root, 'link/x.txt', Buffer.from('no'))).toBe(false);
    expect(existsSync(join(outside, 'x.txt'))).toBe(false);
    symlinkSync(join(outside, 'target'), join(root, 'filelink'));
    expect(safeWrite(root, 'filelink', Buffer.from('no'))).toBe(false);
    expect(existsSync(join(outside, 'target'))).toBe(false);
  });
});

describe('transfer protocol', () => {
  let world: World;
  afterEach(() => world?.clean());

  async function bundleFor(w: World) {
    put(w.mac, 'a.txt', 'changed\n');
    const co = await inspectCheckout(w.mac);
    const snap = await takeSnapshot(co, { storePath: storeDir('mac') });
    if (!snap.ok) throw new Error(snap.detail);
    return { co, snap: snap.snapshot, bundle: await createBundles(co, snap.snapshot, { storePath: storeDir('mac'), outDir: join(w.dir, 'out') }) };
  }

  it('refuses a snapshot whose id is not the one the header claims', async () => {
    world = makeWorld();
    const { bundle } = await bundleFor(world);
    const r = await receiveSnapshot(await inspectCheckout(world.cloud), {
      storePath: storeDir('cloud'),
      bundlePath: bundle.snapshotBundle,
      header: { ...bundle.header, snapshotId: 'f'.repeat(40) },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('mismatch');
    expect(sh(storeDir('cloud'), 'for-each-ref', 'refs/mirror')).toBe('');
  });

  it('asks for the commit it lacks when the base is not in its clone, and for a fuller bundle when a snapshot is gone', async () => {
    world = makeWorld();
    put(world.mac, 'c.txt', 'x\n');
    commitAll(world.mac, 'local only');
    sh(world.mac, 'push', '-q', 'origin', 'HEAD:main');
    const { bundle } = await bundleFor(world);
    // The cloud clone never fetched the commit the base is built from.
    const r = await receiveSnapshot(await inspectCheckout(world.cloud), { storePath: storeDir('cloud'), bundlePath: bundle.snapshotBundle, header: bundle.header });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('missing-base');
      expect(r.need).toMatch(/^[0-9a-f]{40}$/);
    }
    const forged = { ...bundle.header, prerequisite: { kind: 'snapshot' as const, id: 'e'.repeat(40) } };
    const r2 = await receiveSnapshot(await inspectCheckout(world.cloud), { storePath: storeDir('cloud'), bundlePath: bundle.snapshotBundle, header: forged });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.reason).toBe('missing-prerequisite');
  });

  it('reports needs-commits, and writes nothing, when the unpushed commits did not come', async () => {
    world = makeWorld();
    put(world.mac, 'c.txt', 'x\n');
    commitAll(world.mac, 'unpushed');
    const { bundle } = await bundleFor(world);
    expect(bundle.commitBundle).not.toBeNull();
    const cloud = await inspectCheckout(world.cloud);
    const got = await receiveSnapshot(cloud, { storePath: storeDir('cloud'), bundlePath: bundle.snapshotBundle, header: bundle.header });
    expect(got.ok).toBe(true);
    const before = sh(world.cloud, 'status', '--porcelain');
    const r = await applyIncoming(world.cloud, { storePath: storeDir('cloud') });
    expect(r.status).toBe('needs-commits');
    expect(sh(world.cloud, 'status', '--porcelain')).toBe(before);
    expect(existsSync(join(world.cloud, 'c.txt'))).toBe(false);
  });

  it('refuses a truncated bundle without touching the store’s refs', async () => {
    world = makeWorld();
    const { bundle } = await bundleFor(world);
    const { truncateSync } = await import('node:fs');
    truncateSync(bundle.snapshotBundle, 200);
    const r = await receiveSnapshot(await inspectCheckout(world.cloud), { storePath: storeDir('cloud'), bundlePath: bundle.snapshotBundle, header: bundle.header });
    expect(r.ok).toBe(false);
    expect(sh(storeDir('cloud'), 'for-each-ref', 'refs/mirror')).toBe('');
  });
});
