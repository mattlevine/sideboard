import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Thread } from '../../types/thread.js';
import { HostLead } from '../host/host-lead.js';
import { leadHold, pausedPath, readFence } from './fence-file.js';
import { Fence } from './fence.js';
import type { MacHandback } from './mac-handback.js';
import { MacLead } from './mac-lead.js';
import type { Proc, ProcessOps } from './process-tree.js';
import type { Watchdog } from './watchdog-client.js';

/**
 * What is still on its way when the watchdog is replaced: it was asked about
 * what the old one fenced, so it lifts nothing. This Mac's coordinator, its
 * fence and the cloud host's record of who leads, with the clock, the processes
 * and the messages between them held by the test.
 */

const TIMES = { pauseAfterMs: 2000, takeoverAfterMs: 5000, stoppedTakeoverMs: 1000, beatMs: 200, settleMs: 300, returnAfterMs: 800 };
const WS = 'a'.repeat(32);

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.unstubAllEnvs();
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** A promise the test settles by hand. */
function later<T>() {
  let settle!: { resolve: (value: T) => void; reject: (err: Error) => void };
  const promise = new Promise<T>((resolve, reject) => (settle = { resolve, reject }));
  return { promise, ...settle };
}

async function mac() {
  vi.stubEnv('ANTHROPIC_BASE_URL', '');
  vi.stubEnv('OPENAI_BASE_URL', '');
  const dir = mkdtempSync(join(tmpdir(), 'mac-lead-replaced-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const checkout = join(dir, 'checkout');

  const clock = { wall: 1_000_000, mono: 0 };
  const pass = (ms: number) => {
    clock.wall += ms;
    clock.mono += ms;
  };

  /** Each running chat is one process, which obeys signals. */
  const procs = new Map<number, Proc>();
  const run = (pid: number) => void procs.set(pid, { pid, ppid: 1, pgid: pid, stat: 'S', started: 't' });
  const ops: ProcessOps = {
    list: () => [...procs.values()].map((p) => ({ ...p })),
    signal: (pid, signal) => {
      const proc = procs.get(pid);
      if (!proc) return;
      if (signal === 'SIGKILL') procs.delete(pid);
      else proc.stat = signal === 'SIGSTOP' ? 'T' : 'S';
    },
    command: () => '',
  };

  const chat = (id: string, status: string, pid: number) => ({ id, agent: 'claude', status, worktreePath: checkout, agentPid: pid, agentPidStartedAt: 't' }) as unknown as Thread;
  const first = chat('chat1', 'running', 4_000_001);
  /** A second chat of the same checkout, with a message queued. */
  const sibling = chat('chat2', 'queued', 4_000_002);
  run(4_000_001);

  const host = new HostLead({
    load: () => null,
    save: () => undefined,
    takeover: { blocker: () => null, take: () => Promise.resolve() },
    times: TIMES,
    now: () => clock.wall,
    audit: () => undefined,
  });

  /** The watchdog in use: a new one for each launch, over the same record on disk. */
  let watchdog!: { fence: Fence; dead: boolean };
  const startWatchdog = async (): Promise<Watchdog> => {
    const fence = new Fence({
      ops,
      now: () => ({ ...clock }),
      pauseAfterMs: TIMES.pauseAfterMs,
      protect: () => new Set(),
      changed: (paused) => {
        const file = pausedPath(dir);
        writeFileSync(`${file}.tmp`, JSON.stringify({ v: 1, paused }));
        renameSync(`${file}.tmp`, file);
      },
    });
    const own = { fence, dead: false };
    watchdog = own;
    return {
      pid: null,
      alive: () => !own.dead,
      send: (m) => {
        if (own.dead) return;
        if (m.t === 'arm') fence.arm(m.workspaces);
        else if (m.t === 'answered') fence.answered({ wall: m.sentWall, mono: clock.mono - m.ageMs });
        else if (m.t === 'sleep') fence.sleep();
        else if (m.t === 'resume') fence.resume(m.key, m.epoch);
        else if (m.t === 'release') fence.release(m.key);
        else if (m.t === 'keep') fence.keep(m.key);
        else if (m.t === 'end') fence.end(m.refs);
      },
      paused: () => fence.pausedEntries,
      tick: () => fence.tick(),
      bye: async () => undefined,
      stop: () => void (own.dead = true),
    };
  };

  const link = { connected: true };
  /** Held by the test: the next answer to a beat, or to whether the host is away. */
  let held: ReturnType<typeof later<void>> | null = null;
  let away: ReturnType<typeof later<boolean>> | null = null;
  /** A return still being finished, for `handback.settle`. */
  let settling: ReturnType<typeof later<void>> | null = null;
  const handback = { settle: () => settling?.promise ?? null, offer: async () => undefined, unfinished: () => [] } as unknown as MacHandback;

  const stops: string[] = [];
  const lead = new MacLead({
    dir: () => dir,
    host: () => 'host-entry',
    connected: () => link.connected,
    request: async (command) => {
      const reply = { rid: command.rid, workspaces: host.hear(command)! };
      const wait = held;
      held = null;
      await wait?.promise;
      return reply;
    },
    hostAway: () => away?.promise ?? Promise.resolve(false),
    mirrored: () => [{ id: WS, path: checkout }],
    threads: () => [first, sibling],
    turns: {
      own: () => true,
      stop: (id) => {
        stops.push(id);
        const stopped = id === first.id ? first : sibling;
        procs.delete(stopped.agentPid!);
        stopped.status = 'stopped';
      },
      note: () => undefined,
      // The gate: a queued message starts only with nothing holding the checkout.
      adopt: () => {
        if (sibling.status !== 'queued' || leadHold(checkout, dir)) return;
        sibling.status = 'running';
        run(sibling.agentPid!);
      },
    },
    startWatchdog,
    handback,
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

  await lead.tick(); // the host says it could continue this workspace
  await lead.tick(); // armed
  expect(host.record(WS)).toMatchObject({ armed: true, epoch: 1, running: ['chat1'] });

  return {
    host,
    lead,
    link,
    beat,
    stops,
    pass,
    hold: () => leadHold(checkout, dir),
    answeredAt: () => readFence(dir).answeredAt,
    sibling: () => (sibling.status === 'running' ? procs.get(sibling.agentPid!)?.stat : sibling.status),
    holdBeat: () => (held = later<void>()),
    holdAway: () => (away = later<boolean>()),
    holdSettle: () => (settling = later<void>()),
    settled: () => void (settling = null),
    /** The watchdog dies and the next tick replaces it. */
    replace: async () => {
      const gone = watchdog;
      gone.dead = true;
      await lead.tick();
      await flush();
      expect(watchdog).not.toBe(gone);
    },
    /** The Mac goes unheard: its watchdog's time runs out, and then the host's. */
    silence: async () => {
      link.connected = false;
      pass(TIMES.pauseAfterMs);
      watchdog.fence.tick();
      pass(TIMES.takeoverAfterMs - TIMES.pauseAfterMs);
      host.tick(TIMES.takeoverAfterMs, true);
      await flush();
    },
  };
}

describe('F11: what was in flight when the watchdog was replaced', () => {
  /** A beat the old watchdog's arms went with, answered only after the replacement: the Mac leads. */
  async function lateAnswer() {
    const t = await mac();
    const answer = t.holdBeat();
    const beating = t.beat();
    await t.replace();
    expect(t.stops).toEqual(['chat1']);
    expect(t.hold()).toBe('unconfirmed');
    answer.resolve();
    await beating;
    return t;
  }

  it('keeps the hold on an answer to a beat from before, so the cloud takes over with nothing running here', async () => {
    const t = await lateAnswer();
    expect(t.hold()).toBe('unconfirmed');
    await t.silence();
    expect(t.host.record(WS)).toMatchObject({ leader: 'cloud' });
    expect(t.sibling()).toBe('queued');
  });

  it('lifts it on a fresh heartbeat, with what then starts fenced by the new watchdog', async () => {
    const t = await lateAnswer();
    await t.beat();
    expect(t.hold()).toBeNull();
    expect(t.sibling()).toBe('S');
    await t.lead.tick(); // its process is named to the watchdog
    await t.silence();
    expect(t.sibling()).toBe('T');
  });

  it('keeps the hold when an old host’s refusal of that beat arrives', async () => {
    const t = await mac();
    const answer = t.holdBeat();
    const beating = t.beat();
    await t.replace();
    answer.reject(new Error('unknown:lead-beat'));
    await beating;
    expect(t.hold()).toBe('unconfirmed');
    expect(t.sibling()).toBe('queued');
  });

  it('counts nothing as heard from a relay answer asked for before', async () => {
    const t = await mac();
    t.link.connected = false;
    const answer = t.holdAway();
    const heard = t.answeredAt();
    const beating = t.beat();
    await t.replace();
    answer.resolve(true);
    await beating;
    expect(t.answeredAt()).toBe(heard);
  });

  it.each(['the watchdog is replaced', 'this Mac goes to sleep', 'the app quits'])('does not lift the hold when a return finishes after %s', async (then) => {
    const t = await mac();
    await t.replace();
    const finishing = t.holdSettle();
    await t.beat(); // the host says the Mac leads, and the return is still being finished
    expect(t.hold()).toBe('unconfirmed');
    if (then === 'the watchdog is replaced') await t.replace();
    else if (then === 'this Mac goes to sleep') await t.lead.sleep();
    else await t.lead.quit('restart');
    finishing.resolve();
    await flush();
    expect(t.hold()).toBe('unconfirmed');
    expect(t.sibling()).toBe('queued');
  });
});
