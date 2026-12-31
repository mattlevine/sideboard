import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

  const noHead: [string, (checkout: string) => void][] = [
    ['a branch with no commit', (checkout) => git(checkout, 'checkout', '-q', '--orphan', 'fresh')],
    ['a ref that holds no commit', (checkout) => writeFileSync(join(checkout, '.git', 'refs', 'heads', 'main'), `${'1'.repeat(40)}\n`)],
    ['a ref that is not one', (checkout) => writeFileSync(join(checkout, '.git', 'refs', 'heads', 'main'), 'garbage\n')],
    ['a shallow mark', (checkout) => writeFileSync(join(checkout, '.git', 'shallow'), `${git(checkout, 'rev-parse', 'HEAD')}\n`)],
    ['no .git at all', (checkout) => rmSync(join(checkout, '.git'), { recursive: true })],
  ];
  for (const [what, leave] of noHead) {
    it(`keeps uncommitted work left with ${what}`, async () => {
      const { checkout, reset } = repo();
      write(checkout, 'tool.py', 'print("unsaved")\n');
      write(checkout, 'new.py', 'print("new")\n');
      leave(checkout);
      expect(await reset()).toMatchObject({ ok: true, stashed: true });
      isTheRepository(checkout);
      expect(git(checkout, 'show', 'stash@{0}:tool.py')).toBe('print("unsaved")');
      expect(git(checkout, 'show', 'stash@{0}^3:new.py')).toBe('print("new")');
    });
  }

  it('keeps what was staged and is in no file', async () => {
    const { checkout, reset } = repo();
    write(checkout, 'tool.py', 'print("staged")\n');
    git(checkout, 'add', 'tool.py');
    write(checkout, 'tool.py', 'print("then changed")\n');
    expect(await reset()).toMatchObject({ ok: true, stashed: true });
    expect(git(checkout, 'show', 'stash@{0}^2:tool.py')).toBe('print("staged")');
    expect(git(checkout, 'show', 'stash@{0}:tool.py')).toBe('print("then changed")');
    isTheRepository(checkout);
  });

  it('keeps the old .git whole when a commit in it cannot be carried over', async () => {
    const { checkout, home, reset } = repo();
    git(checkout, 'checkout', '-q', '-b', 'work');
    write(checkout, 'tool.py', 'print("work")\n');
    git(checkout, 'commit', '-qam', 'work');
    const work = git(checkout, 'rev-parse', 'HEAD');
    git(checkout, 'checkout', '-q', 'main');
    writeFileSync(join(checkout, '.git', 'refs', 'heads', 'main'), 'garbage\n');
    expect(await reset()).toMatchObject({ ok: true, moved: 1 });
    expect(git(checkout, 'rev-parse', 'refs/heads/work')).toBe(work);
    expect(git(join(home, '.sideboard-left/20270104090000/.git-before-run'), '--git-dir=.', 'cat-file', '-t', work)).toBe('commit');
    isTheRepository(checkout);
  });

  it('keeps the old .git when a submodule’s repository holds a commit nothing else has, and only then', async () => {
    const { checkout, home, reset, other } = repo();
    git(checkout, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', other(), 'lib');
    git(checkout, 'commit', '-qm', 'lib');
    git(checkout, 'push', '-q', 'origin', 'main');
    const left = join(home, '.sideboard-left/20270104090000');
    const update = () => git(checkout, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init');
    // As setup leaves it: nothing to keep, so it takes none of the two folders that are kept.
    expect(await reset()).toEqual({ ok: true, branch: 'main', stashed: false, kept: [], resetup: true });
    expect(existsSync(left)).toBe(false);

    update();
    write(checkout, 'lib/notes.txt', 'unsaved');
    expect(await reset()).toMatchObject({ ok: true, resetup: true, moved: 1 });
    expect(read(left, 'lib/notes.txt')).toBe('unsaved');
    expect(existsSync(join(left, '.git-before-run'))).toBe(false);

    update();
    git(join(checkout, 'lib'), 'commit', '-q', '--allow-empty', '-m', 'local');
    const local = git(join(checkout, 'lib'), 'rev-parse', 'HEAD');
    expect(await reset()).toMatchObject({ ok: true });
    expect(git(join(left, '.git-before-run', 'modules', 'lib'), '--git-dir=.', 'cat-file', '-t', local)).toBe('commit');
  });

  /** `repo()` with a submodule `lib`, and a filter for it that leaves a mark when git runs it. */
  const withModule = () => {
    const made = repo();
    const { dir, checkout, other } = made;
    git(checkout, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', other(), 'lib');
    git(checkout, 'commit', '-qm', 'lib');
    git(checkout, 'push', '-q', 'origin', 'main');
    const module = join(checkout, '.git', 'modules', 'lib');
    const ran = join(dir, 'ran');
    /** Gives the repository at `gitDir` the filter, and changes a file so git has to run it. */
    const plant = (gitDir: string) => {
      writeFileSync(join(gitDir, 'config'), `${readFileSync(join(gitDir, 'config'), 'utf8')}[filter "p"]\n\tclean = "sh -c 'echo ran >> ${ran}; cat'"\n`);
      write(gitDir, 'info/attributes', '* filter=p\n');
      write(checkout, 'lib/tool.py', 'changed\n');
    };
    return { ...made, module, ran, plant };
  };
  const copyOf = (from: string, to: string) => (execFileSync('cp', ['-R', from, to]), to);

  const planted: Record<string, (made: ReturnType<typeof withModule>) => void> = {
    'its config': ({ module, plant }) => plant(module),
    'its config, with a ref in the main repository that cannot be read': ({ checkout, module, plant }) => {
      plant(module);
      write(checkout, '.git/refs/heads/x', 'garbage\n');
    },
    'a commondir file in it': ({ dir, module, plant }) => {
      const elsewhere = copyOf(module, join(dir, 'common'));
      writeFileSync(join(module, 'commondir'), `${elsewhere}\n`);
      plant(elsewhere);
    },
    'a link in place of it': ({ dir, module, plant }) => {
      const elsewhere = copyOf(module, join(dir, 'common'));
      rmSync(module, { recursive: true });
      symlinkSync(elsewhere, module);
      plant(elsewhere);
    },
    'a repository under its objects that its folder points at': ({ checkout, module, plant }) => {
      const inner = copyOf(module, `${module}-copy`);
      const nested = join(module, 'objects', 'inner');
      execFileSync('mv', [inner, nested]);
      writeFileSync(join(checkout, 'lib', '.git'), 'gitdir: ../.git/modules/lib/objects/inner\n');
      plant(nested);
    },
  };
  for (const [what, leave] of Object.entries(planted)) {
    it(`runs nothing a submodule was given: ${what}`, async () => {
      const made = withModule();
      leave(made);
      // The folder is kept, and the old .git too when something in it is not read.
      expect(await made.reset()).toMatchObject({ ok: true, moved: what === 'its config' || what.startsWith('a repository under') ? 1 : 2 });
      expect(existsSync(made.ran)).toBe(false);
      expect(read(made.home, '.sideboard-left/20270104090000/lib/tool.py')).toBe('changed\n');
    });
  }

  it('keeps a submodule’s folder, and the old .git, when a change is only staged there', async () => {
    const { checkout, home, module, reset } = withModule();
    write(checkout, 'lib/tool.py', 'staged\n');
    git(join(checkout, 'lib'), 'add', 'tool.py');
    write(checkout, 'lib/tool.py', 'print("planted")\n');
    expect(await reset()).toMatchObject({ ok: true, moved: 2 });
    expect(existsSync(join(module, 'config'))).toBe(false);
    // The staged text is still there to be had.
    const kept = join(home, '.sideboard-left/20270104090000/.git-before-run/modules/lib');
    const blob = git(kept, '--git-dir=.', 'ls-files', '-s', 'tool.py').split(/\s+/)[1]!;
    expect(git(kept, '--git-dir=.', 'cat-file', '-p', blob)).toBe('staged');
  });

  it('keeps a branch when .git says to read somewhere else', async () => {
    const { dir, checkout, reset } = repo();
    const elsewhere = join(dir, 'common');
    execFileSync('cp', ['-R', join(checkout, '.git'), elsewhere]);
    git(checkout, 'checkout', '-q', '-b', 'work');
    git(checkout, 'commit', '-q', '--allow-empty', '-m', 'mine');
    const mine = git(checkout, 'rev-parse', 'HEAD');
    git(checkout, 'checkout', '-q', 'main');
    writeFileSync(join(checkout, '.git', 'commondir'), `${elsewhere}\n`);
    expect(await reset()).toMatchObject({ ok: true });
    expect(git(checkout, 'rev-parse', 'work')).toBe(mine);
  });

  it('clears and prunes folders left without write permission', async () => {
    const { checkout, home, reset } = repo();
    const readOnly = (rel: string) => {
      write(checkout, `${rel}/a.txt`, rel);
      chmodSync(join(checkout, rel), 0o555);
    };
    for (const day of [4, 5, 6, 7]) {
      // One stashed, one moved aside (ignored, for a run with a command), one deleted.
      readOnly('notes/mod');
      readOnly('deps/mod');
      write(checkout, '.gitignore', 'deps/\nnode_modules/\n');
      readOnly('node_modules/mod');
      expect(await reset({ clean: true, now: Date.UTC(2027, 0, day, 9) })).toMatchObject({ ok: true, stashed: true });
      for (const rel of ['notes', 'deps', 'node_modules']) expect(existsSync(join(checkout, rel))).toBe(false);
    }
    expect(readdirSync(join(home, '.sideboard-left')).sort()).toEqual(['20270106090000', '20270107090000']);
  });

  it('reads a missing index as nothing staged', async () => {
    const { checkout, reset } = repo();
    rmSync(join(checkout, '.git', 'index'));
    expect(await reset()).toEqual({ ok: true, branch: 'main', stashed: false, kept: [] });
    isTheRepository(checkout);
  });

  it('keeps the last two folders of what it moved aside, and no dependencies', async () => {
    const { checkout, home, reset } = repo();
    write(checkout, '.gitignore', 'deps/\n.claude/\nCLAUDE.local.md\n__pycache__/\nnode_modules/\n');
    git(checkout, 'commit', '-qam', 'ignore');
    git(checkout, 'push', '-q', 'origin', 'main');
    for (const day of [4, 5, 6]) {
      write(checkout, 'CLAUDE.local.md', `day ${day}`);
      expect(await reset({ now: Date.UTC(2027, 0, day, 9) })).toMatchObject({ ok: true, moved: 1 });
    }
    expect(readdirSync(join(home, '.sideboard-left')).sort()).toEqual(['20270105090000', '20270106090000']);
    write(checkout, 'node_modules/dep/index.js', 'x');
    const answer = await reset({ clean: true, now: Date.UTC(2027, 0, 7, 9) });
    expect(answer).toEqual({ ok: true, branch: 'main', stashed: false, kept: [] });
    expect(existsSync(join(checkout, 'node_modules'))).toBe(false);
  });

  it('moves nothing through a link left where it keeps things', async () => {
    const { checkout, home, reset } = repo();
    symlinkSync(checkout, join(home, '.sideboard-left'));
    write(checkout, 'CLAUDE.local.md', 'planted');
    expect(await reset()).toMatchObject({ ok: true, moved: 1 });
    expect(lstatSync(join(home, '.sideboard-left')).isDirectory()).toBe(true);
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
