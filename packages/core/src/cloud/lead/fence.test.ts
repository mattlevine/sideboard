import { describe, expect, it } from 'vitest';
import { Fence, type Paused, type Stamp } from './fence.js';
import { kill, parsePs, pause, resume, treeOf, type Proc, type ProcessOps } from './process-tree.js';

/** A process table that obeys signals. */
function fakeProcs(rows: Array<[pid: number, ppid: number, pgid: number]>) {
  const table = new Map<number, Proc>(rows.map(([pid, ppid, pgid]) => [pid, { pid, ppid, pgid, stat: 'S', started: `t${pid}` }]));
  const ops: ProcessOps = {
    list: () => [...table.values()].map((p) => ({ ...p })),
    signal: (pid, signal) => {
      if (signal === 'SIGKILL') table.delete(pid);
      else table.get(pid)!.stat = signal === 'SIGSTOP' ? 'T' : 'S';
    },
    command: () => '',
  };
  const states = () => Object.fromEntries([...table.values()].map((p) => [p.pid, p.stat]));
  return { ops, table, states };
}

/** A turn (10) whose commands run in their own group (11, its child 12), and a bystander (99). */
const turn = () => fakeProcs([[10, 1, 10], [11, 10, 11], [12, 11, 11], [99, 1, 99]]);

const MIN = 60_000;

function fence(procs: ReturnType<typeof fakeProcs>) {
  const clock: Stamp = { wall: 1_000_000, mono: 0 };
  const seen: Array<Record<string, Paused>> = [];
  const f = new Fence({ ops: procs.ops, now: () => ({ ...clock }), pauseAfterMs: 3 * MIN, protect: () => new Set([process.pid]), changed: (p) => seen.push(p) });
  const pass = (ms: number) => {
    clock.wall += ms;
    clock.mono += ms;
    f.tick();
  };
  const arm = () => f.arm([{ key: '/w', epoch: 1, path: '/w', roots: [{ pid: 10, started: 't10' }] }]);
  return { f, clock, pass, arm, seen };
}

const running = { 10: 'S', 11: 'S', 12: 'S', 99: 'S' };
const stopped = { 10: 'T', 11: 'T', 12: 'T', 99: 'S' };

describe('F11: the Mac’s fence', () => {
  it('moves nothing while beats are answered or a drop is short, and pauses the whole tree at three minutes', () => {
    const procs = turn();
    const t = fence(procs);
    t.arm();
    for (let i = 0; i < 40; i++) {
      t.pass(15_000);
      t.f.answered({ ...t.clock });
    }
    expect(procs.states()).toEqual(running);
    t.pass(3 * MIN - 1);
    expect(procs.states()).toEqual(running);
    t.pass(1);
    expect(procs.states()).toEqual(stopped);
    expect(t.f.pausedEntries['/w']).toMatchObject({ epoch: 1, why: 'silent' });
  });

  it('counts from when the answered beat was sent, not from when the answer came', () => {
    const procs = turn();
    const t = fence(procs);
    t.arm();
    t.pass(MIN);
    const sent = { ...t.clock };
    t.pass(2 * MIN - 1);
    t.f.answered(sent);
    t.pass(MIN);
    expect(procs.states()).toEqual(running);
    t.pass(2);
    expect(procs.states()).toEqual(stopped);
  });

  it('counts a sleep the monotonic clock did not see', () => {
    const procs = turn();
    const t = fence(procs);
    t.arm();
    t.clock.wall += 10 * MIN;
    t.f.tick();
    expect(procs.states()).toEqual(stopped);
  });

  it('resumes only on the same leader number, and never on an old answer', () => {
    const procs = turn();
    const t = fence(procs);
    t.arm();
    t.pass(3 * MIN);
    const old = { wall: t.clock.wall - 3 * MIN - 1, mono: t.clock.mono - 3 * MIN - 1 };
    t.f.answered(old);
    expect(t.f.resume('/w', 1)).toBe(false);
    t.f.answered({ ...t.clock });
    expect(t.f.resume('/w', 2)).toBe(false);
    expect(procs.states()).toEqual(stopped);
    expect(t.f.resume('/w', 1)).toBe(true);
    expect(procs.states()).toEqual(running);
  });

  it('pauses at once on a sleep notice, and an answer to a beat sent before it resumes nothing', () => {
    const procs = turn();
    const t = fence(procs);
    t.arm();
    t.pass(1000);
    const before = { ...t.clock };
    t.pass(10);
    t.f.sleep();
    expect(procs.states()).toEqual(stopped);
    t.f.answered(before);
    expect(t.f.resume('/w', 1)).toBe(false);
    t.pass(10);
    t.f.answered({ ...t.clock });
    expect(t.f.resume('/w', 1)).toBe(true);
  });

  it('ends what was paused when the cloud leads, and lets go when the person keeps working', () => {
    const kept = turn();
    const a = fence(kept);
    a.arm();
    a.pass(3 * MIN);
    a.f.keep('/w');
    expect(kept.states()).toEqual(running);
    a.pass(10 * MIN);
    expect(kept.states()).toEqual(running);

    const released = turn();
    const b = fence(released);
    b.arm();
    b.pass(3 * MIN);
    b.f.release('/w');
    expect(released.states()).toEqual({ 99: 'S' });
  });

  it('gives a workspace armed after a quiet spell a fresh three minutes', () => {
    const procs = turn();
    const t = fence(procs);
    t.arm();
    t.f.arm([]);
    t.pass(10 * MIN);
    t.arm();
    expect(procs.states()).toEqual(running);
  });
});

describe('F11: process trees', () => {
  it('reads ps', () => {
    expect(parsePs('  10     1    10 S    Mon Dec 28 10:00:00 2026\n  11    10    11 Z    Mon Dec 28 10:00:01 2026\n')).toEqual([
      { pid: 10, ppid: 1, pgid: 10, stat: 'S', started: 'Mon Dec 28 10:00:00 2026' },
      { pid: 11, ppid: 10, pgid: 11, stat: 'Z', started: 'Mon Dec 28 10:00:01 2026' },
    ]);
  });

  it('follows a dead turn’s group, skips a reused pid and never touches the protected', () => {
    const orphaned = fakeProcs([[11, 1, 10], [99, 1, 99]]);
    expect(treeOf(orphaned.ops.list(), [{ pid: 10, started: 't10' }]).map((p) => p.pid)).toEqual([11]);
    expect(treeOf(turn().ops.list(), [{ pid: 10, started: 'someone else' }])).toEqual([]);
    expect(treeOf(turn().ops.list(), [{ pid: 10, started: 't10' }], new Set([11])).map((p) => p.pid)).toEqual([10]);
  });

  it('continues only what it stopped', () => {
    const procs = turn();
    procs.table.get(12)!.stat = 'T';
    const mine = pause(procs.ops, [{ pid: 10, started: 't10' }]);
    expect(mine.map((r) => r.pid).sort()).toEqual([10, 11]);
    resume(procs.ops, mine);
    expect(procs.states()).toEqual({ ...running, 12: 'T' });
    kill(procs.ops, [{ pid: 10, started: 't10' }]);
    expect(procs.states()).toEqual({ 99: 'S' });
  });
});
