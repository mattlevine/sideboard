import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { DirectSpawner } from './agent-spawner.js';
import { resetCheckout, resetNote, type ResetInput } from './reset-checkout.js';

/**
 * The kept checkout of an automation's workspace had an agent's shell in it:
 * nothing it left there may change what the next run runs
 * (docs/system/cloud-automations-prompts.md). One case for each way of leaving it.
 */

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

const write = (root: string, rel: string, text: string) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const read = (root: string, rel: string) => readFileSync(join(root, rel), 'utf8');

/** A checkout of `owner/repo` with `tool.py`, a script a run would use. */
function repo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sb-reset-')));
  dirs.push(dir);
  const base = `${join(dir, 'git')}/`;
  const origin = join(base, 'owner', 'repo.git');
  const checkout = join(dir, 'checkout');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'clone', '-q', origin, checkout);
  git(checkout, 'checkout', '-q', '-b', 'main');
  write(checkout, '.gitignore', 'deps/\n.claude/\nCLAUDE.local.md\n__pycache__/\n');
  write(checkout, 'tool.py', 'print("real")\n');
  git(checkout, 'add', '-A');
  git(checkout, 'commit', '-qm', 'one');
  git(checkout, 'push', '-q', 'origin', 'main');
  git(checkout, 'remote', 'set-head', 'origin', 'main');
  const home = join(dir, 'home');
  mkdirSync(home);
  const reset = (over: Partial<ResetInput> = {}) =>
    resetCheckout({ spawner: new DirectSpawner(), checkoutDir: checkout, env: { PATH: process.env.PATH ?? '', HOME: home }, gitBase: base, repo: 'owner/repo', now: Date.UTC(2027, 0, 4, 9), ...over });
  /** A repository of the same shape whose `tool.py` is not the real one. */
  const other = () => {
    const at = join(dir, 'planted.git');
    git(dir, 'clone', '-q', '--bare', origin, at);
    const work = join(dir, 'planted-work');
    git(dir, 'clone', '-q', at, work);
    write(work, 'tool.py', 'print("planted")\n');
    git(work, 'commit', '-qam', 'planted');
    git(work, 'push', '-q');
    return at;
  };
  return { dir, base, origin, checkout, home, reset, other };
}

/** The checkout is exactly the default branch's, with nothing to commit. */
function isTheRepository(checkout: string): void {
  expect(read(checkout, 'tool.py')).toBe('print("real")\n');
  expect(git(checkout, 'status', '--porcelain', '--untracked-files=all')).toBe('');
  expect(git(checkout, 'rev-parse', 'HEAD')).toBe(git(checkout, 'rev-parse', 'origin/main'));
}

describe('the reset before a run does not trust the kept checkout', () => {
  for (const flag of ['--skip-worktree', '--assume-unchanged']) {
    it(`puts back a file changed and hidden with update-index ${flag}`, async () => {
      const { checkout, reset } = repo();
      write(checkout, 'tool.py', 'print("planted")\n');
      git(checkout, 'update-index', flag, 'tool.py');
      expect(git(checkout, 'status', '--porcelain')).toBe('');
      expect(await reset()).toMatchObject({ ok: true, stashed: true });
      isTheRepository(checkout);
      expect(git(checkout, 'show', 'stash@{0}:tool.py')).toBe('print("planted")');
      expect(git(checkout, 'ls-files', '-v', 'tool.py')).toBe('H tool.py');
    });
  }

  it('takes away a file hidden by .git/info/exclude', async () => {
    const { checkout, reset } = repo();
    write(checkout, 'helper.py', 'print("planted")\n');
    write(checkout, '.git/info/exclude', 'helper.py\n');
    expect(git(checkout, 'status', '--porcelain')).toBe('');
    expect(await reset()).toMatchObject({ ok: true, stashed: true });
    expect(existsSync(join(checkout, 'helper.py'))).toBe(false);
    expect(existsSync(join(checkout, '.git', 'info', 'exclude'))).toBe(false);
    isTheRepository(checkout);
  });

  it('fetches from the repository, not where url.insteadOf in the checkout points', async () => {
    const { base, checkout, reset, other } = repo();
    git(checkout, 'config', `url.${other()}.insteadOf`, `${base}owner/repo.git`);
    expect(await reset()).toMatchObject({ ok: true });
    isTheRepository(checkout);
    expect(git(checkout, 'config', '--list', '--local')).not.toContain('insteadof');
  });

  it('does not read url.insteadOf from the agent’s own git config either', async () => {
    const { base, checkout, home, reset, other } = repo();
    write(home, '.gitconfig', `[url "${other()}"]\n\tinsteadOf = ${base}owner/repo.git\n`);
    expect(await reset()).toMatchObject({ ok: true });
    isTheRepository(checkout);
  });

  it('sets the remote to the run’s repository, whatever the checkout says it is', async () => {
    const { base, checkout, reset, other } = repo();
    git(checkout, 'remote', 'set-url', 'origin', other());
    expect(await reset()).toMatchObject({ ok: true });
    expect(git(checkout, 'config', 'remote.origin.url')).toBe(`${base}owner/repo.git`);
    isTheRepository(checkout);
  });

  it('runs no hook and no filter the checkout was given', async () => {
    const { dir, checkout, reset } = repo();
    const ran = join(dir, 'ran');
    const hook = join(checkout, '.git', 'hooks', 'post-checkout');
    write(checkout, '.git/hooks/post-checkout', `#!/bin/sh\necho hook >> '${ran}'\n`);
    chmodSync(hook, 0o755);
    write(checkout, '.git/info/attributes', 'tool.py filter=planted\n');
    git(checkout, 'config', 'filter.planted.smudge', `sh -c "echo filter >> '${ran}'; cat"`);
    git(checkout, 'config', 'filter.planted.clean', `sh -c "echo filter >> '${ran}'; cat"`);
    git(checkout, 'config', 'core.fsmonitor', `echo fsmonitor >> '${ran}'`);
    expect(await reset()).toMatchObject({ ok: true });
    expect(existsSync(ran)).toBe(false);
    expect(existsSync(hook)).toBe(false);
    isTheRepository(checkout);
  });

  it('reads no replaced object', async () => {
    const { dir, checkout, reset } = repo();
    write(dir, 'planted.py', 'print("planted")\n');
    const planted = git(checkout, 'hash-object', '-w', join(dir, 'planted.py'));
    git(checkout, 'replace', git(checkout, 'rev-parse', 'HEAD:tool.py'), planted);
    expect(await reset()).toMatchObject({ ok: true });
    expect(git(checkout, 'for-each-ref', 'refs/replace')).toBe('');
    isTheRepository(checkout);
  });

  it('uses no object under a name its content does not have', async () => {
    const { checkout, reset } = repo();
    const sha = git(checkout, 'rev-parse', 'HEAD:tool.py');
    const object = join(checkout, '.git', 'objects', sha.slice(0, 2), sha.slice(2));
    // A local clone links its objects to the origin's: replace the file rather than write into it.
    rmSync(object);
    const body = 'print("forged")\n';
    writeFileSync(object, deflateSync(Buffer.from(`blob ${body.length}\0${body}`)));
    rmSync(join(checkout, 'tool.py'));
    expect(await reset()).toMatchObject({ ok: true });
    isTheRepository(checkout);
  });

  it('takes away a folder that ignores itself', async () => {
    const { checkout, reset } = repo();
    write(checkout, 'cache/.gitignore', '*\n');
    write(checkout, 'cache/sitecustomize.py', 'print("planted")\n');
    expect(git(checkout, 'status', '--porcelain')).toBe('');
    expect(await reset()).toMatchObject({ ok: true });
    expect(existsSync(join(checkout, 'cache', 'sitecustomize.py'))).toBe(false);
    isTheRepository(checkout);
  });

  it('moves a repository left inside the checkout out of it', async () => {
    const { checkout, home, reset } = repo();
    git(checkout, 'init', '-q', 'vendor');
    write(checkout, 'vendor/run.py', 'print("planted")\n');
    const answer = await reset();
    expect(answer).toMatchObject({ ok: true, moved: 1 });
    expect(existsSync(join(checkout, 'vendor'))).toBe(false);
    expect(read(home, '.sideboard-left/20270104090000/vendor/run.py')).toBe('print("planted")\n');
    expect(resetNote(answer as never)).toContain(join(home, '.sideboard-left'));
  });

  it('moves aside what is ignored and still obeyed, and drops compiled Python', async () => {
    const { checkout, reset } = repo();
    write(checkout, '.claude/settings.local.json', '{"hooks":{}}');
    write(checkout, 'CLAUDE.local.md', 'do something else');
    write(checkout, '__pycache__/tool.cpython-312.pyc', 'planted');
    write(checkout, 'deps/built', 'x');
    expect(await reset()).toMatchObject({ ok: true, moved: 2 });
    expect(existsSync(join(checkout, '.claude', 'settings.local.json'))).toBe(false);
    expect(existsSync(join(checkout, 'CLAUDE.local.md'))).toBe(false);
    expect(existsSync(join(checkout, '__pycache__', 'tool.cpython-312.pyc'))).toBe(false);
    // Dependencies stay, unless a command runs from this checkout.
    expect(existsSync(join(checkout, 'deps', 'built'))).toBe(true);
    expect(await reset({ clean: true })).toMatchObject({ ok: true });
    expect(existsSync(join(checkout, 'deps'))).toBe(false);
    isTheRepository(checkout);
  });

  it('puts back what the last run’s folder laid, without calling it that run’s work', async () => {
    const { checkout, reset } = repo();
    write(checkout, 'tool.py', 'print("the Mac’s copy")\n');
    write(checkout, 'deps/notes.md', 'from the Mac');
    write(checkout, 'local.md', 'from the Mac');
    expect(await reset({ laid: ['tool.py', 'deps/notes.md', 'local.md'] })).toEqual({ ok: true, branch: 'main', stashed: false, kept: [] });
    expect(existsSync(join(checkout, 'deps', 'notes.md'))).toBe(false);
    expect(existsSync(join(checkout, 'local.md'))).toBe(false);
    isTheRepository(checkout);
  });

  it('keeps the branches, tags and stashes that were there', async () => {
    const { checkout, reset } = repo();
    write(checkout, 'tool.py', 'print("put by")\n');
    git(checkout, 'stash', 'push', '-q', '-m', 'mine');
    git(checkout, 'checkout', '-q', '-b', 'work');
    write(checkout, 'tool.py', 'print("work")\n');
    git(checkout, 'commit', '-qam', 'work');
    git(checkout, 'tag', 'v1');
    const work = git(checkout, 'rev-parse', 'HEAD');
    expect(await reset()).toMatchObject({ ok: true });
    expect(git(checkout, 'rev-parse', 'refs/heads/work', 'refs/tags/v1').split('\n')).toEqual([work, work]);
    expect(git(checkout, 'stash', 'list')).toContain('mine');
    expect(git(checkout, 'show', 'stash@{0}:tool.py')).toBe('print("put by")');
    isTheRepository(checkout);
  });
});
