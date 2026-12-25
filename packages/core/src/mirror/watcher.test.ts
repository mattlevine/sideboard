import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDebouncer, ignoredInCheckout, relevantInGitDir, watchWorkspace, type Timers } from './watcher.js';
import { makeWorld, put, sh, type World } from './testing.js';

/** A clock the test moves by hand. */
function fakeTimers() {
  let now = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  let next = 1;
  const timers: Timers = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = next++;
      pending.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (h) => void pending.delete(h as number),
  };
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = [...pending.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      pending.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = end;
  };
  return { timers, advance };
}

describe('debouncer: 2 seconds after the last change, at least every 10 while they continue', () => {
  it('fires once, 2s after the last change', () => {
    const t = fakeTimers();
    let fired = 0;
    const d = createDebouncer(() => fired++, { quietMs: 2000, maxWaitMs: 10_000 }, t.timers);
    d.poke();
    t.advance(1500);
    d.poke();
    t.advance(1500);
    expect(fired).toBe(0);
    t.advance(600);
    expect(fired).toBe(1);
    t.advance(60_000);
    expect(fired).toBe(1);
  });

  it('fires at least every 10s while changes keep coming', () => {
    const t = fakeTimers();
    const times: number[] = [];
    let clock = 0;
    const d = createDebouncer(() => times.push(clock), { quietMs: 2000, maxWaitMs: 10_000 }, t.timers);
    for (let i = 0; i < 100; i++) {
      d.poke();
      t.advance(500);
      clock += 500;
    }
    expect(times.length).toBeGreaterThanOrEqual(4);
    expect(times.length).toBeLessThanOrEqual(6);
    for (let i = 1; i < times.length; i++) expect((times[i] as number) - (times[i - 1] as number)).toBeLessThanOrEqual(10_500);
  });

  it('can be cancelled', () => {
    const t = fakeTimers();
    let fired = 0;
    const d = createDebouncer(() => fired++, {}, t.timers);
    d.poke();
    d.cancel();
    t.advance(60_000);
    expect(fired).toBe(0);
    expect(d.pending()).toBe(false);
  });
});

describe('what counts as a change', () => {
  it('ignores dependencies, git’s own folder and the mirror’s noise in the checkout', () => {
    expect(ignoredInCheckout('node_modules/x/y.js')).toBe(true);
    expect(ignoredInCheckout('a/node_modules/x')).toBe(true);
    expect(ignoredInCheckout('.git/index')).toBe(true);
    expect(ignoredInCheckout('.context/cli/dump.json')).toBe(true);
    expect(ignoredInCheckout('.context/.sideboard/x')).toBe(true);
    expect(ignoredInCheckout('.context/attachments/a.png')).toBe(false);
    expect(ignoredInCheckout('src/app.ts')).toBe(false);
  });

  it('counts git’s own state, a commit, a stage or a merge, and not its objects or locks', () => {
    for (const p of ['HEAD', 'index', 'refs/heads/main', 'packed-refs', 'MERGE_HEAD', 'rebase-merge/done', 'REBASE_HEAD', 'CHERRY_PICK_HEAD']) {
      expect(relevantInGitDir(p), p).toBe(true);
    }
    for (const p of ['objects/ab/cdef', 'logs/HEAD', 'index.lock', 'refs/heads/main.lock', 'hooks/pre-commit', 'info/exclude', 'lfs/objects/x']) {
      expect(relevantInGitDir(p), p).toBe(false);
    }
  });
});

describe('the watcher on real files', () => {
  let world: World | null = null;
  let dir: string | null = null;
  afterEach(() => {
    world?.clean();
    world = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  const until = async (ok: () => boolean, ms = 8000) => {
    const end = Date.now() + ms;
    while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    return ok();
  };
  const quiet = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('fires for an edit, a new file, and a commit in a linked worktree’s git directory outside the checkout', async () => {
    world = makeWorld();
    const wt = join(world.dir, 'wt');
    sh(world.mac, 'worktree', 'add', '-q', '-b', 'topic', wt);
    const gitDir = sh(wt, 'rev-parse', '--absolute-git-dir').trim();
    expect(gitDir.startsWith(wt)).toBe(false);
    let fired = 0;
    const w = watchWorkspace({ checkout: wt, gitDir, onChange: () => fired++, quietMs: 60, maxWaitMs: 400, sweepMs: 0 });
    try {
      await quiet(200);
      put(wt, 'a.txt', 'edited\n');
      expect(await until(() => fired >= 1)).toBe(true);
      const after = fired;
      put(wt, 'new/deep/file.txt', 'x\n');
      expect(await until(() => fired > after)).toBe(true);
      // A stage and a commit touch only the git directory, which is not in the checkout.
      const beforeGit = fired;
      await quiet(250);
      const settled = fired;
      sh(wt, 'add', '-A');
      expect(await until(() => fired > settled)).toBe(true);
      const afterStage = fired;
      await quiet(250);
      const settled2 = fired;
      sh(wt, 'commit', '-qm', 'c');
      expect(await until(() => fired > settled2)).toBe(true);
      expect(afterStage).toBeGreaterThan(beforeGit - 1);
    } finally {
      w.close();
    }
  });

  it('does not fire for dependency folders, and keeps firing while changes continue', async () => {
    dir = mkdtempSync(join(tmpdir(), 'sb-watch-'));
    const checkout = join(dir, 'co');
    const gitDir = join(dir, 'gitdir');
    mkdirSync(checkout);
    mkdirSync(gitDir);
    let fired = 0;
    const w = watchWorkspace({ checkout, gitDir, onChange: () => fired++, quietMs: 60, maxWaitMs: 200, sweepMs: 0 });
    try {
      await quiet(200);
      mkdirSync(join(checkout, 'node_modules/pkg'), { recursive: true });
      writeFileSync(join(checkout, 'node_modules/pkg/i.js'), 'x');
      mkdirSync(join(gitDir, 'objects/ab'), { recursive: true });
      writeFileSync(join(gitDir, 'objects/ab/cd'), 'x');
      await quiet(400);
      expect(fired).toBe(0);
      // A steady stream of edits fires more than once, not only when it stops.
      for (let i = 0; i < 30; i++) {
        writeFileSync(join(checkout, 'busy.txt'), String(i));
        await quiet(30);
      }
      expect(fired).toBeGreaterThanOrEqual(2);
    } finally {
      w.close();
    }
  });

  it('a slow sweep fires with no change at all, and close stops everything', async () => {
    dir = mkdtempSync(join(tmpdir(), 'sb-watch-'));
    mkdirSync(join(dir, 'co'));
    mkdirSync(join(dir, 'g'));
    let fired = 0;
    const w = watchWorkspace({ checkout: join(dir, 'co'), gitDir: join(dir, 'g'), onChange: () => fired++, quietMs: 20, maxWaitMs: 100, sweepMs: 150 });
    expect(await until(() => fired >= 1)).toBe(true);
    w.close();
    const stopped = fired;
    await quiet(500);
    expect(fired).toBe(stopped);
  });
});
