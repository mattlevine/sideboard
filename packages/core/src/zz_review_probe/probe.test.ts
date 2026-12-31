import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DirectSpawner } from '../cloud/workspace/agent-spawner.js';
import { resetCheckout, type ResetInput } from '../cloud/workspace/reset-checkout.js';
import { clearRun } from '../cloud/workspace/run-folder-root.js';
import { missingPaths, tracedMisses } from '../cloud/workspace/run-trace.js';
import { rigSys } from '../cloud/testing/run-folder-rig.js';

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'protocol.file.allow=always', ...a], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'probe-')));
const write = (r: string, rel: string, t: string) => { mkdirSync(dirname(join(r, rel)), { recursive: true }); writeFileSync(join(r, rel), t); };
function repo(sub: string[] = []) {
  const dir = tmp();
  const base = `${join(dir, 'git')}/`;
  const origin = join(base, 'owner', 'repo.git');
  const checkout = join(dir, 'checkout');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'clone', '-q', origin, checkout);
  git(checkout, 'checkout', '-q', '-b', 'main');
  write(checkout, '.gitignore', 'deps/\n');
  write(checkout, 'tool.py', 'real\n');
  git(checkout, 'add', '-A'); git(checkout, 'commit', '-qm', 'one');
  for (const name of sub) {
    const src = join(dir, `${name}-src`);
    git(dir, 'init', '-q', '-b', 'main', src);
    write(src, 'f.txt', 'x\n'); git(src, 'add', '-A'); git(src, 'commit', '-qm', 's');
    git(checkout, 'submodule', 'add', '-q', src, name);
  }
  git(checkout, 'add', '-A'); git(checkout, 'commit', '-qm', 'two', '--allow-empty'); git(checkout, 'push', '-q', 'origin', 'main');
  const home = join(dir, 'home'); mkdirSync(home);
  const reset = (over: Partial<ResetInput> = {}) => resetCheckout({ spawner: new DirectSpawner(), checkoutDir: checkout, env: { PATH: process.env.PATH ?? '', HOME: home }, gitBase: base, repo: 'owner/repo', now: Date.now(), ...over });
  return { dir, checkout, home, reset };
}
/** A filter in this config that leaves a mark when git runs it, and a file that makes git look. */
const plant = (r: ReturnType<typeof repo>, sub: string, config: string) => {
  const mark = join(r.dir, 'ran');
  writeFileSync(config, `${readFileSync(config, 'utf8')}[filter "p"]\n\tclean = "sh -c 'touch ${mark}; cat'"\n`);
  write(r.checkout, `.git/modules/${sub}/info/attributes`, '* filter=p\n');
  write(r.checkout, `${sub}/f.txt`, 'y\n');
  return mark;
};

describe('probes', () => {
  it('submodule: control, nothing else wrong', async () => {
    const r = repo(['lib']);
    const mark = plant(r, 'lib', join(r.checkout, '.git/modules/lib/config'));
    const a = await r.reset();
    console.log('CONTROL ok', a.ok, 'planted filter ran:', existsSync(mark));
  });
  it('submodule: plus one bad ref in the main repository', async () => {
    const r = repo(['lib']);
    const mark = plant(r, 'lib', join(r.checkout, '.git/modules/lib/config'));
    write(r.checkout, '.git/refs/heads/x', 'garbage\n');
    const a = await r.reset();
    console.log('BADREF ok', a.ok, 'planted filter ran:', existsSync(mark));
  });
  it('submodule: a commondir file in the module', async () => {
    const r = repo(['lib']);
    const mod = join(r.checkout, '.git/modules/lib');
    const elsewhere = join(r.dir, 'common');
    execFileSync('cp', ['-R', mod, elsewhere]);
    writeFileSync(join(mod, 'commondir'), `${elsewhere}\n`);
    const mark = plant(r, 'lib', join(elsewhere, 'config'));
    write(elsewhere, 'info/attributes', '* filter=p\n');
    const a = await r.reset();
    console.log('COMMONDIR ok', a.ok, 'planted filter ran:', existsSync(mark));
  });
  it('main .git with a commondir file: branch only in .git survives?', async () => {
    const r = repo();
    const elsewhere = join(r.dir, 'common');
    execFileSync('cp', ['-R', join(r.checkout, '.git'), elsewhere]);
    git(r.checkout, 'checkout', '-q', '-b', 'work'); git(r.checkout, 'commit', '-q', '--allow-empty', '-m', 'mine'); const sha = git(r.checkout, 'rev-parse', 'HEAD'); git(r.checkout, 'checkout', '-q', 'main');
    writeFileSync(join(r.checkout, '.git/commondir'), `${elsewhere}\n`);
    const a = await r.reset();
    let there = true; try { git(r.checkout, 'cat-file', '-e', sha); } catch { there = false; }
    console.log('MAINCOMMONDIR', JSON.stringify(a), 'commit in new repo:', there);
  });
  it('a read-only folder left in what gets pruned', async () => {
    const r = repo();
    write(r.checkout, 'deps/mod/a', '1');
    chmodSync(join(r.checkout, 'deps/mod'), 0o555);
    const out: string[] = [];
    for (const day of [1, 2, 3, 4]) {
      if (day > 1) write(r.checkout, 'deps/other', `${day}`);
      const a = await r.reset({ clean: true, now: Date.UTC(2027, 0, day) });
      out.push(a.ok ? 'ok' : a.error);
    }
    console.log('PRUNE', out);
  });
  it('startup files the agent made read-only, removed as their owner', () => {
    const root = tmp();
    const sys = rigSys(root);
    // as run-folder-sys.ts does it, without the change of user
    sys.removeAs = (_u, p) => { try { execFileSync('/bin/rm', ['-rf', '--', p], { stdio: 'pipe' }); } catch {} };
    write(sys.workHome, '.profile', 'planted');
    write(sys.workHome, '.config/pnpm/rc', 'planted');
    chmodSync(join(sys.workHome, '.config/pnpm'), 0o555);
    chmodSync(sys.workHome, 0o500);
    clearRun(sys);
    console.log('SWEEP .profile survives:', existsSync(join(sys.workHome, '.profile')), 'pnpm rc survives:', existsSync(join(sys.workHome, '.config/pnpm/rc')));
    chmodSync(sys.workHome, 0o700);
  });
  it('time to read two full traces', () => {
    const line = '123 openat(AT_FDCWD</Users/alex/code/widgets>, "data/nope-NUMBER.json", O_RDONLY) = -1 ENOENT (No such file or directory)\n';
    let t = ''; for (let i = 0; t.length < 32 * 1024 * 1024; i++) t += line.replace('NUMBER', String(i));
    const at = Date.now();
    missingPaths([...tracedMisses(t), ...tracedMisses(t)], { home: '/Users/alex', listed: [], max: 100 });
    console.log('TRACE ms', Date.now() - at);
  });
});
