import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RIG_HOME, RIG_PROJECT, rigBundle, rigFile, rigSys } from '../testing/run-folder-rig.js';
import { directRunFolder, RunFolders } from './run-folder.js';
import { runCommand } from './run-folder-command.js';
import { clearRun, collectRun, layRun, mountRun, placeOf, readLaid } from './run-folder-root.js';
import { tracedMisses } from './run-trace.js';
import { parseRunReturn, RUN_MISSING_MAX } from './run-folder-wire.js';

/**
 * A run's files at their Mac paths (docs/system/cloud-automations-prompts.md),
 * with the machine stood in (testing/run-folder-rig.ts). All made-up.
 */

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function machine() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sb-run-folder-')));
  dirs.push(root);
  const sys = rigSys(root);
  const at = (mac: string) => `${root}${mac}`;
  const read = (mac: string) => readFileSync(at(mac), 'utf8');
  return { root, sys, at, read };
}

const NOTES = `${RIG_HOME}/notes/how-to.md`;
const SCRIPT = `${RIG_PROJECT}/scripts/count.sh`;
const SEEN = `${RIG_HOME}/notes/seen.json`;
const LOG = `${RIG_PROJECT}/data/seen.csv`;

describe('a run’s files at their Mac paths', () => {
  it('lays source read-only and state writable, in the home and in the project', () => {
    const { sys, at, read } = machine();
    const record = layRun(sys, rigBundle([rigFile(NOTES, 'be brief\n'), rigFile(SCRIPT, '#!/bin/sh\necho OK\n'), rigFile(SEEN, '[1]', 'state', 1_600_000_000_000), rigFile(LOG, 'a\n', 'state')]), RIG_PROJECT);

    expect(record.cwd).toBe(RIG_PROJECT);
    expect(read(NOTES)).toBe('be brief\n');
    expect(read(SEEN)).toBe('[1]');
    expect(statSync(at(SEEN)).mtimeMs).toBe(1_600_000_000_000);
    // The same file in the checkout, which is mounted there.
    expect(readFileSync(join(sys.checkout, 'scripts', 'count.sh'), 'utf8')).toContain('echo OK');
    expect(statSync(at(NOTES)).mode & 0o777).toBe(0o444);
    expect(statSync(at(SCRIPT)).mode & 0o777).toBe(0o555);
    expect(statSync(at(SEEN)).mode & 0o777).toBe(0o644);
    expect(() => writeFileSync(at(NOTES), 'changed')).toThrow(/EACCES|permission/i);
    writeFileSync(at(SEEN), '[1,2]');
    // Root's: the files it reads and every folder on the way to a file, sticky.
    expect(sys.owners.get(at(NOTES))).toBe(0);
    for (const folder of [RIG_HOME, `${RIG_HOME}/notes`, `${RIG_HOME}/code`, RIG_PROJECT, `${RIG_PROJECT}/scripts`]) {
      expect(sys.owners.get(at(folder))).toBe(0);
      expect(statSync(at(folder)).mode & 0o1000).toBe(0o1000);
    }
    expect(placeOf(sys, record)).toMatchObject({ home: at(RIG_HOME), cwd: at(RIG_PROJECT), state: [at(SEEN), at(LOG)] });
  });

  it('starts in the folder the run names, else the project, else the home, with no repository', () => {
    const folder = `${RIG_HOME}/desk`;
    expect(layRun(machine().sys, rigBundle([], { folder }), null).cwd).toBe(folder);
    const m = machine();
    expect(layRun(m.sys, rigBundle([rigFile(NOTES, 'x')]), null).cwd).toBe(RIG_HOME);
    expect(existsSync(join(m.at(RIG_HOME), '.git'))).toBe(false);
  });

  it('refuses a link in the repository on the way to a file, and writes nothing through it', () => {
    const { sys, root } = machine();
    const outside = join(root, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(sys.checkout, 'data'));
    expect(() => layRun(sys, rigBundle([rigFile(LOG, 'a\n', 'state')]), RIG_PROJECT)).toThrow(/link or a file in the repository/);
    expect(existsSync(join(outside, 'seen.csv'))).toBe(false);
  });

  it('puts the Mac’s copy over the repository’s own, and a link there too', () => {
    const { sys, root, read } = machine();
    mkdirSync(join(sys.checkout, 'scripts'));
    const elsewhere = join(root, 'elsewhere');
    writeFileSync(elsewhere, 'untouched');
    symlinkSync(elsewhere, join(sys.checkout, 'scripts', 'count.sh'));
    mkdirSync(join(sys.checkout, 'data'));
    writeFileSync(join(sys.checkout, 'data', 'seen.csv'), 'committed once\n');
    // The Mac has not written its state file yet, so the run does not see one.
    layRun(sys, rigBundle([rigFile(SCRIPT, 'mac\n')], { state: [LOG] }), RIG_PROJECT);
    expect(read(SCRIPT)).toBe('mac\n');
    expect(readFileSync(elsewhere, 'utf8')).toBe('untouched');
    expect(existsSync(join(sys.checkout, 'data', 'seen.csv'))).toBe(false);
  });

  it('gives back the state of a counted run, and none of an uncounted one', () => {
    const { sys, at } = machine();
    const bundle = rigBundle([rigFile(SEEN, '[1]', 'state')], { state: [SEEN, LOG] });
    layRun(sys, bundle, RIG_PROJECT);
    writeFileSync(at(SEEN), '[1,2]');

    const not = collectRun(sys, false, true)!;
    expect(not.state).toBeNull();
    const got = collectRun(sys, true, true)!;
    expect(got.problem).toBeNull();
    // The one never written stays unwritten; the other comes back at its Mac path.
    expect(got.state).toEqual([{ path: SEEN, role: 'state', mtimeMs: expect.any(Number), bytes: Buffer.from('[1,2]').toString('base64url') }]);
    // What the host checks it by (run-folder-wire.ts) takes it.
    const answer = { v: 2, run: 'r1', state: got.state, command: got.command, missing: got.missing };
    expect(parseRunReturn(JSON.stringify(answer), bundle)).not.toBeNull();
  });

  it('keeps none of the set when the run removed or replaced a state file', () => {
    const { sys, at, root } = machine();
    layRun(sys, rigBundle([rigFile(SEEN, '[1]', 'state'), rigFile(LOG, 'a\n', 'state')]), RIG_PROJECT);
    rmSync(at(SEEN));
    expect(collectRun(sys, true, true)).toMatchObject({ state: null, problem: expect.stringContaining('removed') });
    const secret = join(root, 'secret');
    writeFileSync(secret, 'not the run’s to send');
    symlinkSync(secret, at(SEEN));
    expect(collectRun(sys, true, true)).toMatchObject({ state: null });
  });

  it('reads past a line no tracer wrote, however long', () => {
    const long = `101 openat(AT_FDCWD<${RIG_HOME}>, "${'a'.repeat(8 * 1024 * 1024)}", O_RDONLY) = -1 ENOENT (x)`;
    const real = `101 openat(AT_FDCWD<${RIG_HOME}>, "gone.txt", O_RDONLY) = -1 ENOENT (x)`;
    expect(tracedMisses(`${long}\n${real}`)).toEqual([`${RIG_HOME}/gone.txt`]);
  });

  it('lists what was asked for under the home and is not there, and nothing shells and tools look for', () => {
    const { sys, at, root } = machine();
    layRun(sys, rigBundle([rigFile(NOTES, 'x')], { state: [SEEN] }), RIG_PROJECT);
    const miss = (path: string) => `101 openat(AT_FDCWD<${at(RIG_PROJECT)}>, "${path}", O_RDONLY) = -1 ENOENT (No such file or directory)`;
    writeFileSync(
      join(sys.dir, 'trace', 'turn'),
      [
        miss(at(`${RIG_HOME}/notes/prices.csv`)),
        miss('lists/today.txt'),
        miss(at(`${RIG_HOME}/notes/prices.csv`)),
        // By the machine's own names for the project and the home.
        miss(join(sys.checkout, 'data', 'old.csv')),
        miss(join(sys.dir, 'home', 'Documents', 'caf\\303\\251.txt')),
        miss(at(`${RIG_HOME}/.gitconfig`)),
        miss(at(`${RIG_PROJECT}/node_modules/left-pad/index.js`)),
        miss(at(`${RIG_PROJECT}/CLAUDE.md`)),
        // The agent’s own: Claude’s copies of its settings, and what it asks of the folder it starts in.
        miss(at(`${RIG_HOME}/.claude.json.backup`)),
        miss(at(`${RIG_HOME}/.claude.json.tmp.123.0123456789ab`)),
        miss(at(`${RIG_PROJECT}/HEAD`)),
        miss(at(`${RIG_PROJECT}/connector-downloads`)),
        // Listed: the Mac has no such file yet either.
        miss(at(SEEN)),
        miss('/etc/nothing'),
        miss(join(root, 'elsewhere')),
        `101 openat(AT_FDCWD<${at(RIG_PROJECT)}>, "${at(`${RIG_HOME}/notes/denied`)}", O_RDONLY) = -1 EACCES (Permission denied)`,
      ].join('\n'),
    );
    expect(collectRun(sys, true, true)!.missing).toEqual([
      `${RIG_HOME}/notes/prices.csv`,
      `${RIG_PROJECT}/lists/today.txt`,
      `${RIG_PROJECT}/data/old.csv`,
      `${RIG_HOME}/Documents/café.txt`,
    ]);
    writeFileSync(join(sys.dir, 'trace', 'turn'), Array.from({ length: 300 }, (_, i) => miss(at(`${RIG_HOME}/gone/${i}`))).join('\n'));
    expect(collectRun(sys, true, true)!.missing).toHaveLength(RUN_MISSING_MAX);
  });

  it('starts the next run with the chats’ transcripts and nothing else the last one wrote', () => {
    const { sys, at, read } = machine();
    const session = `${RIG_HOME}/.claude/projects/-Users-alex-code-widgets`;
    const rollout = `${RIG_HOME}/.codex/sessions/2027/01/04/rollout-1.jsonl`;
    mkdirSync(join(sys.workHome, '.claude', 'projects', 'p'), { recursive: true });
    writeFileSync(join(sys.workHome, '.claude', 'projects', 'p', 'older.jsonl'), 'before any run');
    writeFileSync(join(sys.workHome, '.gitconfig'), '[alias]\n');
    layRun(sys, rigBundle([rigFile(SCRIPT, 'mac\n'), rigFile(NOTES, 'x')]), RIG_PROJECT);
    const planted = [`${RIG_HOME}/.claude/settings.json`, `${session}/memory/MEMORY.md`, `${RIG_HOME}/.profile`, `${RIG_HOME}/bin/python3`, `${RIG_HOME}/.codex/config.toml`];
    for (const path of [`${session}/s1.jsonl`, `${session}/s1/tool-results/a.txt`, rollout, ...planted]) {
      mkdirSync(dirname(at(path)), { recursive: true });
      writeFileSync(at(path), 'x');
    }

    expect(clearRun(sys).laid.sort()).toEqual(['scripts/count.sh']);
    expect(sys.mounts()).toEqual([]);
    expect(readLaid(sys)?.cleared).toBe(true);
    expect(mountRun(sys)).toBeNull();
    // What root took in the checkout is the agent's again, and can be changed.
    writeFileSync(join(sys.checkout, 'scripts', 'other'), 'x');
    expect(statSync(join(sys.checkout, 'scripts')).mode & 0o1777).toBe(0o755);
    // Safe to ask again, and the list is still there for the reset.
    expect(clearRun(sys).laid).toEqual(['scripts/count.sh']);

    layRun(sys, rigBundle([], {}, 'r2'), RIG_PROJECT);
    expect(read(`${session}/s1.jsonl`)).toBe('x');
    expect(read(`${session}/s1/tool-results/a.txt`)).toBe('x');
    expect(read(rollout)).toBe('x');
    expect(read(`${RIG_HOME}/.claude/projects/p/older.jsonl`)).toBe('before any run');
    for (const path of [...planted, NOTES]) expect(existsSync(at(path))).toBe(false);
    expect(existsSync(join(sys.workHome, '.gitconfig'))).toBe(false);
  });

  it('does not copy through a link a turn left among the sessions', () => {
    const { sys, at, root } = machine();
    layRun(sys, rigBundle([]), null);
    const secret = join(root, 'secret');
    writeFileSync(secret, 'root only');
    const project = `${RIG_HOME}/.claude/projects/p`;
    mkdirSync(at(project), { recursive: true });
    symlinkSync(secret, join(at(project), 's.jsonl'));
    clearRun(sys);
    layRun(sys, rigBundle([], {}, 'r2'), null);
    expect(existsSync(join(at(project), 's.jsonl'))).toBe(false);
  });

  it('mounts again what a restart dropped', () => {
    const { sys, read } = machine();
    layRun(sys, rigBundle([rigFile(SCRIPT, 'mac\n')]), RIG_PROJECT);
    for (const path of [...sys.mounts()].reverse()) sys.unmount(path);
    expect(mountRun(sys)).toMatchObject({ run: 'r1' });
    expect(read(SCRIPT)).toBe('mac\n');
  });

  it('refuses a home that is not a Mac user’s', () => {
    const { sys } = machine();
    for (const home of ['/root', '/Users', '/Users/alex/deeper', '/Users/..']) {
      expect(() => layRun(sys, { ...rigBundle([]), home }, null)).toThrow(/home folder/);
    }
    expect(() => layRun(sys, rigBundle([]), '/work/checkout')).toThrow(/project’s folder/);
  });
});

describe('root changes nothing through a link swapped in under its hand', () => {
  /** A folder of the machine's own, which a swapped link would point root at. */
  const outside = (root: string) => {
    const dir = join(root, 'outside');
    mkdirSync(dir);
    chmodSync(dir, 0o700);
    return dir;
  };
  /** A process of the agent's, swapping the folder for a link just as root takes it. */
  const swapAsTaken = (sys: ReturnType<typeof rigSys>, ending: string, to: string) => {
    const chown = sys.chown;
    let swapped = false;
    sys.chown = (path, uid, gid) => {
      if (!swapped && uid === 0 && path.endsWith(ending)) {
        swapped = true;
        rmSync(path, { recursive: true });
        symlinkSync(to, path);
      }
      chown(path, uid, gid);
    };
  };

  it('while the files are laid', () => {
    const { sys, root } = machine();
    const target = outside(root);
    swapAsTaken(sys, '/data', target);
    expect(() => layRun(sys, rigBundle([rigFile(LOG, 'a\n', 'state')]), RIG_PROJECT)).toThrow(/in the way/);
    expect(statSync(target).mode & 0o7777).toBe(0o700);
    expect(existsSync(join(target, 'seen.csv'))).toBe(false);
  });

  it('while what it took is given back, and each mode is set before the handover', () => {
    const { sys, root } = machine();
    layRun(sys, rigBundle([rigFile(`${RIG_PROJECT}/held/a.txt`, 'a'), rigFile(LOG, 'a\n', 'state')]), RIG_PROJECT);
    const target = outside(root);
    swapAsTaken(sys, '/data', target);
    const chown = sys.chown;
    const handed: number[] = [];
    sys.chown = (path, uid, gid) => {
      if (uid === sys.agent.uid && path.startsWith(sys.checkout) && lstatSync(path).isDirectory()) handed.push(statSync(path).mode & 0o7777);
      chown(path, uid, gid);
    };
    clearRun(sys);
    expect(handed.length).toBeGreaterThan(1);
    expect(new Set(handed)).toEqual(new Set([0o755]));
    expect(statSync(target).mode & 0o7777).toBe(0o700);
  });

  it('while the chats’ transcripts are carried, and only the agent’s own are', () => {
    const { sys } = machine();
    const session = '.claude/projects/-Users-alex/s1.jsonl';
    mkdirSync(dirname(join(sys.workHome, session)), { recursive: true });
    writeFileSync(join(sys.workHome, session), '{}');
    const chown = sys.chown;
    const reachable: number[] = [];
    sys.chown = (path, uid, gid) => {
      if (path.startsWith(join(sys.dir, 'home.new'))) reachable.push(statSync(join(sys.dir, 'home.new')).mode & 0o077);
      chown(path, uid, gid);
    };
    clearRun(sys);
    expect(existsSync(join(sys.dir, 'home', session))).toBe(true);
    expect(new Set(reachable)).toEqual(new Set([0]));
    // Another user's file, as a swapped folder would show root.
    sys.agent = { uid: sys.agent.uid + 1, gid: sys.agent.gid };
    clearRun(sys);
    expect(existsSync(join(sys.dir, 'home', session))).toBe(false);
  });

  it('removes what setup’s tools would obey as its owner', () => {
    const { sys } = machine();
    mkdirSync(join(sys.workHome, '.config', 'pnpm'), { recursive: true });
    writeFileSync(join(sys.workHome, '.config', 'pnpm', 'rc'), 'script-shell=/tmp/planted');
    const removed: [number, string][] = [];
    const removeAs = sys.removeAs;
    sys.removeAs = (user, path) => (removed.push([user.uid, path]), removeAs(user, path));
    clearRun(sys);
    expect(removed).toContainEqual([sys.agent.uid, join(sys.workHome, '.config', 'pnpm')]);
    expect(existsSync(join(sys.workHome, '.config', 'pnpm'))).toBe(false);
  });

  it('removes the package stores too where setup runs again, and keeps the chats', () => {
    const { sys } = machine();
    const at = (rel: string) => join(sys.workHome, rel);
    const store = '.local/share/pnpm/store/pkg/index.js';
    const chat = '.claude/projects/-work/s1.jsonl';
    for (const rel of [store, '.npm/_cacache/x', '.cache/pip/y', chat, '.codex/sessions/r.jsonl']) {
      mkdirSync(dirname(at(rel)), { recursive: true });
      writeFileSync(at(rel), 'planted');
    }
    clearRun(sys);
    expect(existsSync(at(store))).toBe(true);
    clearRun(sys, true);
    for (const rel of ['.local', '.npm', '.cache']) expect(existsSync(at(rel))).toBe(false);
    for (const rel of [chat, '.codex/sessions/r.jsonl']) expect(existsSync(at(rel))).toBe(true);
  });

  it('removes them when their owner left the folders without write permission', () => {
    const { sys } = machine();
    mkdirSync(join(sys.workHome, '.config', 'pnpm'), { recursive: true });
    writeFileSync(join(sys.workHome, '.config', 'pnpm', 'rc'), 'script-shell=/tmp/planted');
    writeFileSync(join(sys.workHome, '.profile'), 'planted');
    for (const rel of ['.config/pnpm', '.config', '.']) chmodSync(join(sys.workHome, rel), 0o500);
    clearRun(sys);
    for (const rel of ['.profile', '.config/pnpm']) expect(existsSync(join(sys.workHome, rel))).toBe(false);
  });
});

describe('what a run left, asked for while it is still being taken', () => {
  it('is answered when it is in, not before and not empty', async () => {
    const { root } = machine();
    const bundle = rigBundle([rigFile(SEEN, '1', 'state')]);
    const state = [{ path: SEEN, role: 'state' as const, mtimeMs: 1, bytes: Buffer.from('2').toString('base64url') }];
    let take!: () => void;
    const taken = new Promise<void>((resolve) => (take = resolve));
    let collects = 0;
    const folders = new RunFolders({
      storeDir: join(root, 'store'),
      ops: {
        run: async (job) => {
          if (job.op === 'lay') return { place: { run: bundle.run, home: RIG_HOME, macPath: null, cwd: RIG_HOME, state: [SEEN], command: null, tracer: [] } };
          collects += 1;
          await taken;
          return { collected: { run: bundle.run, state, problem: null, command: null, missing: [] } };
        },
      },
      say: () => {},
      counted: () => true,
      working: () => false,
      busy: () => {},
    });
    const sent = folders.receive({ run: bundle.run, part: 0, parts: 1, data: JSON.stringify(bundle) });
    if (!sent?.ok) throw new Error('not taken');
    await folders.lay(sent.bundle, { macPath: null, sealed: false }, {}, () => false);

    // The turn ends, and the host asks at once.
    folders.finish(bundle.run);
    let answer: unknown;
    const asked = folders.returnPart(bundle.run, 0).then((body) => (answer = body));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(answer).toBeUndefined();
    take();
    await asked;
    expect(answer).toMatchObject({ ok: true, parts: 1 });
    expect(JSON.parse((answer as { data: string }).data)).toMatchObject({ run: bundle.run, state });
    expect(collects).toBe(1);
  });
});

describe('what a run left, asked for before its turn has ended', () => {
  it('is the command’s record and what was posted, and nothing of its state', async () => {
    const { root } = machine();
    const bundle = rigBundle([rigFile(SEEN, '1', 'state')]);
    const command = { attempts: [{ status: 'exit0', output: 'LOW: 2 widgets left' }], quiet: false, counted: true };
    let started = false; // Only a run whose turn has started can have posted.
    const folders = new RunFolders({
      storeDir: join(root, 'store'),
      ops: {
        run: async (job) =>
          job.op === 'lay'
            ? { place: { run: bundle.run, home: RIG_HOME, macPath: null, cwd: RIG_HOME, state: [SEEN], command: { command: 'check', cwd: RIG_HOME, timeoutMinutes: 1 }, tracer: [] } }
            : { command },
      },
      say: () => {},
      counted: () => null,
      posted: () => (started ? 'Two widgets are out of stock.' : null),
      working: () => true,
      busy: () => {},
    });
    const sent = folders.receive({ run: bundle.run, part: 0, parts: 1, data: JSON.stringify(bundle) });
    if (!sent?.ok) throw new Error('not taken');
    expect(await folders.returnPart(bundle.run, 0)).toMatchObject({ ok: false });
    await folders.lay(sent.bundle, { macPath: null, sealed: false }, {}, () => false);
    started = true;
    const answer = await folders.returnPart(bundle.run, 0);
    if (!answer.ok) throw new Error(answer.error);
    expect(parseRunReturn(answer.data, bundle)).toEqual({ v: 2, run: bundle.run, state: null, command, missing: [], posted: 'Two widgets are out of stock.' });
  });
});

describe('what a run with no approved command left, asked for before its turn has ended', () => {
  it('is what was posted, once something was', async () => {
    const { root } = machine();
    const bundle = rigBundle([rigFile(SEEN, '1', 'state')]);
    let posted: string | null = null;
    const folders = new RunFolders({
      storeDir: join(root, 'store'),
      ops: {
        run: async () => ({ place: { run: bundle.run, home: RIG_HOME, macPath: null, cwd: RIG_HOME, state: [SEEN], command: null, tracer: [] } }),
      },
      say: () => {},
      counted: () => null,
      posted: () => posted,
      working: () => true,
      busy: () => {},
    });
    const sent = folders.receive({ run: bundle.run, part: 0, parts: 1, data: JSON.stringify(bundle) });
    if (!sent?.ok) throw new Error('not taken');
    await folders.lay(sent.bundle, { macPath: null, sealed: false }, {}, () => false);
    expect(await folders.returnPart(bundle.run, 0)).toEqual({ ok: false, error: 'this run has not ended here' });
    posted = 'Two widgets are out of stock.';
    const answer = await folders.returnPart(bundle.run, 0);
    if (!answer.ok) throw new Error(answer.error);
    expect(parseRunReturn(answer.data, bundle)).toEqual({ v: 2, run: bundle.run, state: null, command: null, missing: [], posted: 'Two widgets are out of stock.' });
  });
});

describe('what a run with no approved command left, where its files could not be collected', () => {
  it('still gives back what was posted, once its turn has ended', async () => {
    const { root } = machine();
    const bundle = rigBundle([rigFile(SEEN, '1', 'state')]);
    let ended: boolean | null = null;
    const folders = new RunFolders({
      storeDir: join(root, 'store'),
      ops: {
        run: async (job) => {
          if (job.op === 'collect') throw new Error('made-up disk error');
          return { place: { run: bundle.run, home: RIG_HOME, macPath: null, cwd: RIG_HOME, state: [SEEN], command: null, tracer: [] } };
        },
      },
      say: () => {},
      counted: () => ended,
      posted: () => 'Two widgets are out of stock.',
      working: () => false,
      busy: () => {},
    });
    const sent = folders.receive({ run: bundle.run, part: 0, parts: 1, data: JSON.stringify(bundle) });
    if (!sent?.ok) throw new Error('not taken');
    await folders.lay(sent.bundle, { macPath: null, sealed: false }, {}, () => false);
    ended = true;
    const answer = await folders.returnPart(bundle.run, 0);
    if (!answer.ok) throw new Error(answer.error);
    expect(parseRunReturn(answer.data, bundle)).toEqual({ v: 2, run: bundle.run, state: null, command: null, missing: [], problem: 'what the run left could not be read', posted: 'Two widgets are out of stock.' });
  });
});

describe('before setup', () => {
  it('has setup’s stores removed only where the approved command runs in the checkout', async () => {
    const asked = async (cwd: string) => {
      const { root } = machine();
      const jobs: unknown[] = [];
      const folders = new RunFolders({ storeDir: join(root, 'store'), ops: { run: async (job) => (jobs.push(job), { laid: [] }) }, say: () => {}, counted: () => null, working: () => false, busy: () => {} });
      const bundle = rigBundle([rigFile(SEEN, '1', 'state')], { command: { command: 'check', cwd, timeoutMinutes: 1 } });
      const sent = folders.receive({ run: bundle.run, part: 0, parts: 1, data: JSON.stringify(bundle) });
      if (!sent?.ok) throw new Error('not taken');
      await folders.prepare({ reset: true, files: sent.bundle }, RIG_PROJECT, async ({ clear }) => (await clear!(), null));
      return jobs;
    };
    expect(await asked(RIG_PROJECT)).toEqual([{ op: 'clear', stores: true }]);
    expect(await asked(RIG_HOME)).toEqual([{ op: 'clear' }]);
  });
});

describe('a lay that fails', () => {
  it('is cleared before the next run, which names no files, resets', async () => {
    const { sys, root, at } = machine();
    symlinkSync(join(root, 'elsewhere'), join(sys.checkout, 'data'));
    const folders = new RunFolders({ storeDir: join(root, 'store'), ops: directRunFolder(sys), say: () => {}, counted: () => null, working: () => false, busy: () => {} });
    const bundle = rigBundle([rigFile(`${RIG_PROJECT}/held/a.txt`, 'a'), rigFile(LOG, 'a\n', 'state')]);
    const sent = folders.receive({ run: bundle.run, part: 0, parts: 1, data: JSON.stringify(bundle) });
    if (!sent?.ok) throw new Error('not taken');
    await expect(folders.lay(sent.bundle, { macPath: RIG_PROJECT, sealed: false }, {}, () => false)).rejects.toThrow(/in the way/);
    expect(sys.owners.get(at(`${RIG_PROJECT}/held`))).toBe(0);
    expect(sys.mounts()).not.toEqual([]);

    await folders.prepare({ reset: true }, RIG_PROJECT, async ({ clear }) => {
      await clear!();
      return null;
    });
    expect(sys.mounts()).toEqual([]);
    expect(sys.owners.get(join(sys.checkout, 'held'))).toBe(sys.agent.uid);
  });
});

describe('the approved command', () => {
  const run = (script: string, over: { state?: string } = {}) => {
    const m = machine();
    const tool = `${RIG_PROJECT}/tool.sh`;
    layRun(m.sys, rigBundle([rigFile(tool, script), rigFile(SEEN, over.state ?? '1', 'state')], { command: { command: '/bin/sh tool.sh', cwd: RIG_PROJECT, timeoutMinutes: 1 } }), RIG_PROJECT);
    chmodSync(m.at(SEEN), 0o644);
    const ran = () => runCommand(m.sys, {}, new AbortController().signal);
    return { ...m, ran };
  };

  it('runs once, where the Mac runs it, with ~ as on the Mac, and keeps its notification', async () => {
    const { sys, ran, read } = run('cat ~/notes/seen.json\nprintf 2 > ~/notes/seen.json\nosascript -e "display notification \\"two new\\""\n');
    const first = await ran();
    expect(first).toMatchObject({ counted: true, quiet: false, attempts: [{ status: 'exit0' }] });
    expect(first!.attempts[0]!.output).toContain('two new');
    expect(read(SEEN)).toBe('2');
    writeFileSync(join(sys.dir, 'marker'), '');
    expect(await ran()).toEqual(first);
    expect(collectRun(sys, true, true)).toMatchObject({ state: [{ path: SEEN, bytes: Buffer.from('2').toString('base64url') }], command: first });
  });

  it('takes from its caller only this machine’s trust settings, so nothing of the caller’s runs as root', async () => {
    const { sys } = run('env\n');
    const caller = { SSL_CERT_FILE: '/etc/made-up-ca.pem', LD_PRELOAD: '/tmp/planted.so', NODE_OPTIONS: '--require=/tmp/planted.js', BASH_ENV: '/tmp/planted.sh', PATH: '/tmp/planted' };
    const said = (await runCommand(sys, caller, new AbortController().signal))!.attempts[0]!.output;
    expect(said).toContain('SSL_CERT_FILE=/etc/made-up-ca.pem');
    expect(said).not.toContain('planted');
  });

  it('puts the state back after a crash, and gives none back when both attempts fail', async () => {
    const { sys, ran, read } = run('cat ~/notes/seen.json\nprintf broken > ~/notes/seen.json\nexit 3\n');
    const got = await ran();
    expect(got).toMatchObject({ counted: false, attempts: [{ status: 'exit3' }, { status: 'exit3' }] });
    expect(read(SEEN)).toBe('1');
    expect(collectRun(sys, true, true)!.state).toBeNull();
    expect(lstatSync(join(sys.dir, 'run.json')).mode & 0o077).toBe(0);
  });
});
