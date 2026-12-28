import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Thread } from '../../types/thread.js';
import { HostLead, TakeoverRefused } from '../host/host-lead.js';
import { pausedPath } from './fence-file.js';
import { Fence } from './fence.js';
import { MacLead } from './mac-lead.js';
import type { Proc, ProcessOps } from './process-tree.js';
import type { Watchdog } from './watchdog-client.js';

/**
 * A give-back whose answer comes too late for the watchdog to resume on, or is
 * followed by the next before the resume is recorded. This Mac's coordinator, its fence and the cloud host's record of who leads, with
 * the clock, the processes and the messages between them held by the test.
 */

const TIMES = { pauseAfterMs: 2000, takeoverAfterMs: 5000, stoppedTakeoverMs: 1000, beatMs: 200, settleMs: 300, returnAfterMs: 800 };
const WS = 'a'.repeat(32);
const TURN = 4_000_000;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.unstubAllEnvs();
});

/** `slow`: what is slow after the give-back, the first answer or the watchdog's record of the resume. */
async function mac(slow: 'answer' | 'record' = 'answer') {
  vi.stubEnv('ANTHROPIC_BASE_URL', '');
  vi.stubEnv('OPENAI_BASE_URL', '');
  const dir = mkdtempSync(join(tmpdir(), 'mac-lead-resume-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const checkout = join(dir, 'checkout');

  const clock = { wall: 1_000_000, mono: 0 };
  const pass = (ms: number) => {
    clock.wall += ms;
    clock.mono += ms;
  };

  /** The turn's one process, which obeys signals. */
  const proc: Proc = { pid: TURN, ppid: 1, pgid: TURN, stat: 'S', started: 't' };
  let ended = false;
  const ops: ProcessOps = {
    list: () => (ended ? [] : [{ ...proc }]),
    signal: (pid, signal) => {
      if (pid !== TURN) return;
      if (signal === 'SIGKILL') ended = true;
      else proc.stat = signal === 'SIGSTOP' ? 'T' : 'S';
    },
    command: () => '',
  };

  /** Set: the record on disk stays as it is, whatever the watchdog has done since. */
  let unwritten = false;
  const paused = (entries: unknown) => {
    if (unwritten) return;
    const file = pausedPath(dir);
    writeFileSync(`${file}.tmp`, JSON.stringify({ v: 1, paused: entries }));
    renameSync(`${file}.tmp`, file);
  };
  /** Each answer the watchdog gave to a resume. */
  const resumed: boolean[] = [];
  const fence = new Fence({ ops, now: () => ({ ...clock }), pauseAfterMs: TIMES.pauseAfterMs, protect: () => new Set(), changed: paused });
  const watchdog: Watchdog = {
    pid: null,
    alive: () => true,
    send: (m) => {
      if (m.t === 'arm') fence.arm(m.workspaces);
      else if (m.t === 'answered') fence.answered({ wall: m.sentWall, mono: clock.mono - m.ageMs });
      else if (m.t === 'sleep') fence.sleep();
      else if (m.t === 'resume') resumed.push(fence.resume(m.key, m.epoch));
      else if (m.t === 'release') fence.release(m.key);
      else if (m.t === 'keep') fence.keep(m.key);
      else if (m.t === 'end') fence.end(m.refs);
    },
    paused: () => fence.pausedEntries,
    tick: () => fence.tick(),
    bye: async () => undefined,
    stop: () => undefined,
  };

  /** What the cloud does with the next takeover. */
  let cloud: 'refuses' | 'runs' = 'refuses';
  const host = new HostLead({
    load: () => null,
    save: () => undefined,
    takeover: { blocker: () => null, take: () => (cloud === 'refuses' ? Promise.reject(new TakeoverRefused('no room')) : Promise.resolve()) },
    times: TIMES,
    now: () => clock.wall,
    audit: () => undefined,
  });

  const thread = { id: 'chat1', agent: 'claude', status: 'running', worktreePath: checkout, agentPid: TURN, agentPidStartedAt: 't' } as unknown as Thread;
  const stops: string[] = [];
  const notes: string[] = [];
  /** How long the next answer takes to come back. */
  let late = 0;
  const lead = new MacLead({
    dir: () => dir,
    host: () => 'host-entry',
    connected: () => true,
    request: async (command) => {
      const workspaces = host.hear(command)!;
      pass(late);
      late = 0;
      return { rid: command.rid, workspaces };
    },
    hostAway: async () => false,
    mirrored: () => [{ id: WS, path: checkout }],
    threads: () => [thread],
    turns: {
      own: () => true,
      stop: (id) => {
        stops.push(id);
        thread.status = 'stopped';
      },
      note: (_id, text) => void notes.push(text),
      adopt: () => undefined,
    },
    startWatchdog: async () => watchdog,
    ops,
    now: () => ({ ...clock }),
    times: TIMES,
  });
  lead.start(0);
  cleanups.push(() => lead.stop());

  const beat = async () => {
    pass(TIMES.beatMs);
    await lead.beat();
  };
  /** The Mac goes unheard: it pauses its turn, and the host takes the workspace over. */
  const silence = async () => {
    pass(TIMES.pauseAfterMs);
    watchdog.tick();
    host.tick(TIMES.takeoverAfterMs, true);
    await new Promise((resolve) => setImmediate(resolve));
  };

  await lead.tick(); // the host says it could continue this workspace
  await lead.tick(); // armed
  expect(host.record(WS)).toMatchObject({ armed: true, epoch: 1, running: ['chat1'] });

  await silence();
  expect(proc.stat).toBe('T');
  expect(host.record(WS)).toMatchObject({ leader: 'mac', epoch: 3, resume: 1 });

  /** The first answer after the give-back comes too late: the watchdog refuses to resume on it. */
  const lateAnswer = async () => {
    late = TIMES.pauseAfterMs;
    await beat();
    expect(resumed).toEqual([false]);
    expect(proc.stat).toBe('T');
  };
  const unrecordedResume = async () => {
    unwritten = true;
    await beat();
    expect(resumed).toEqual([true]);
    expect(proc.stat).toBe('S');
  };
  await (slow === 'answer' ? lateAnswer() : unrecordedResume());

  return {
    host,
    lead,
    beat,
    silence,
    stops,
    notes,
    stat: () => (ended ? 'ended' : proc.stat),
    cloudRuns: () => void (cloud = 'runs'),
  };
}

describe('F11: a give-back the watchdog was too late to resume on', () => {
  it('resumes the paused turn on the next answer, though the host has forgotten it gave it back', async () => {
    const t = await mac();
    await t.beat(); // names the new number: the host drops `resume`
    expect(t.host.record(WS)?.resume).toBeUndefined();
    expect(t.stat()).toBe('S');
    expect(t.stops).toEqual([]);
    expect(t.notes).toEqual([]);
  });

  it('still resumes it after the lid shuts again and the cloud gives it back a second time', async () => {
    const t = await mac();
    await t.lead.sleep(); // the new number is named: the host may take it over again
    await t.silence();
    expect(t.host.record(WS)).toMatchObject({ leader: 'mac', epoch: 5 });
    await t.lead.wake();
    await t.beat();
    expect(t.stat()).toBe('S');
    expect(t.stops).toEqual([]);
    expect(t.notes).toEqual([]);
  });

  it('ends it if the cloud then takes the workspace and runs it', async () => {
    const t = await mac();
    t.cloudRuns();
    await t.lead.sleep();
    await t.silence();
    expect(t.host.record(WS)).toMatchObject({ leader: 'cloud', continued: true });
    await t.lead.wake();
    expect(t.stat()).toBe('ended');
    expect(t.stops).toEqual(['chat1']);
    expect(t.notes[0]).toContain('your cloud took over');
  });

  it('ends it if the cloud ran it and handed it back before this Mac heard it lead', async () => {
    const t = await mac();
    t.cloudRuns();
    await t.lead.sleep();
    await t.silence();
    expect(t.host.handBack(WS, 4)).toBe(true);
    await t.lead.wake();
    expect(t.stat()).toBe('ended');
    expect(t.stops).toEqual(['chat1']);
    expect(t.notes[0]).toContain('your cloud led this workspace in between');
  });
});

describe('F11: a give-back the watchdog has resumed on and not yet recorded', () => {
  it('leaves the turn running when the next answer arrives first', async () => {
    const t = await mac('record');
    await t.beat(); // the record still says paused under the old number, and the host has dropped `resume`
    expect(t.host.record(WS)?.resume).toBeUndefined();
    expect(t.stat()).toBe('S');
    expect(t.stops).toEqual([]);
    expect(t.notes).toEqual([]);
  });
});
