import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Thread } from '../../types/thread.js';
import { createEmptyThread, writeThread } from '../../store/thread-store.js';
import { TakeoverRefused } from '../host/host-lead.js';
import { leadOf } from '../host/host-lead-wiring.js';
import { startCloudStack, until, type CloudStack } from '../testing/cloud-stack.js';
import { approveAsOwner } from '../testing/flows.js';
import { fenceKey, leadBlocks, leadHold, pausedNow, readFence, updateFence } from './fence-file.js';
import type { MacHandback } from './mac-handback.js';
import { MacLead } from './mac-lead.js';
import { leadLink } from './mac-lead-wiring.js';
import { kill, systemProcessOps, treeOf } from './process-tree.js';
import { startWatchdog, watchdogRunnerPath } from './watchdog-client.js';

/**
 * F11 end to end: this Mac's coordinator and real watchdog, real processes, a
 * real relay and cloud host, with the takeover itself stood in for. Minutes
 * are seconds here.
 */

const TIMES = { pauseAfterMs: 2000, takeoverAfterMs: 5000, stoppedTakeoverMs: 1000, beatMs: 200, settleMs: 300, returnAfterMs: 800 };
const WS = 'a'.repeat(32);
/** How often the app ticks here; once a second outside tests. */
const TICK_MS = 50;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const members = (pid: number) => treeOf(systemProcessOps.list(), [{ pid, started: null }]);
const allStopped = (pid: number) => members(pid).length >= 3 && members(pid).every((p) => p.stat.startsWith('T'));
const noneStopped = (pid: number) => members(pid).length >= 3 && members(pid).every((p) => !p.stat.startsWith('T'));

/** `take`: the takeover itself, which may take its time (a retry, a slow machine). */
async function mac(opts: { canContinue?: boolean; refuses?: string; filesAt?: () => number | null; take?: () => Promise<void>; full?: () => boolean; hourly?: boolean } = {}) {
  const offers: Array<{ workspaceId: string; epoch: number; kept: boolean; now?: boolean }> = [];
  const unreached: string[] = [];
  let stuck = false;
  const handback = { offer: async (job: (typeof offers)[number]) => void offers.push(job), cards: () => ({}), unfinished: () => [], why: () => undefined, working: () => false, stuck: () => stuck, settle: () => null, unreached: (path: string) => void (unreached.push(path), (stuck = true)) } as unknown as MacHandback;
  const dir = mkdtempSync(join(tmpdir(), 'mac-lead-'));
  const checkout = join(dir, 'checkout');
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawn('bash', ['-c', 'set -m; sleep 60 & sleep 61 & wait'], { detached: true, stdio: 'ignore' });
  child.unref();
  const turn = child.pid!;
  cleanups.push(() => void kill(systemProcessOps, [{ pid: turn, started: null }]));
  await until(() => members(turn).length >= 3, 5000, 'the turn’s commands');

  const taken: Array<{ id: string; wasPaused: boolean }> = [];
  const stack: CloudStack = await startCloudStack();
  cleanups.push(() => stack.close());
  await stack.startHost({
    lead: {
      leadTimes: TIMES,
      leadTickMs: 50,
      ...(opts.canContinue === false ? {} : { leadTakeover: {
        blocker: () => (!opts.full?.() ? null : opts.hourly ? '6 cloud workspaces were created in the last hour' : '3 cloud workspaces are already running'),
        onlyRoom: () => (opts.full?.() !== true ? false : opts.hourly ? 'hourly' : true),
        take: (id) => {
          taken.push({ id, wasPaused: allStopped(turn) });
          if (opts.refuses) throw new TakeoverRefused(opts.refuses);
          return opts.take?.();
        },
      } }),
    },
  });
  await until(() => stack.host.relayMerged, 5000, 'host registered');
  const { mac: client } = await approveAsOwner(stack);

  const thread = { id: 'chat1', agent: 'claude', status: 'running', worktreePath: checkout, agentPid: turn, agentPidStartedAt: null } as unknown as Thread;
  const stops: string[] = [];
  const notes: string[] = [];
  let adopted = 0;
  let offline = false;
  /** Set: the relay is there, and the cloud's answer is on its way. */
  let silent = false;
  const waiting: Array<() => void> = [];
  let sent = 0;
  let list: Array<{ id: string; path: string }> | null = [{ id: WS, path: checkout }];
  const link = leadLink(() => client);
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  const app = () => new MacLead({
    dir: () => dir,
    host: () => 'host-entry',
    connected: () => !offline && link.connected(),
    request: (command) => {
      sent += 1;
      if (silent) return new Promise<never>((_, reject) => waiting.push(() => reject(new Error('timed out'))));
      return offline ? Promise.reject(new Error('offline')) : link.request(command);
    },
    // Offline, this Mac reaches no relay, so it hears nothing about the host either.
    hostAway: async () => (offline ? false : link.hostAway()),
    mirrored: () => list,
    threads: () => [thread],
    turns: {
      own: () => true,
      stop: (id) => {
        stops.push(id);
        thread.status = 'stopped';
      },
      note: (_id, text) => void notes.push(text),
      adopt: () => void (adopted += 1),
    },
    startWatchdog: async (events) => {
      const dog = await startWatchdog(events, watchdogRunnerPath(dirname(fileURLToPath(import.meta.url))), tsx);
      // 30 of the app's ticks without a word is a dead watchdog, and it speaks each second. Counting
      // every TICK_MS would make that 1.5 s, and a slow one would end the turn: count once a second.
      let ticks = 0;
      return { ...dog, tick: () => void (++ticks % (1000 / TICK_MS) === 0 && dog.tick()) };
    },
    ...(opts.filesAt ? { filesAt: opts.filesAt } : {}),
    times: TIMES,
    handback,
  });
  let lead = app();
  lead.start(TICK_MS);
  cleanups.push(() => lead.stop());
  /** A follow-up in this chat's queue, flagged as the person's, as the desktop, phone, Slack and cloud all write it. */
  const followUp = () => {
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'app'));
    const chat = createEmptyThread({ title: 'follow', sourceType: 'branch', sourceRef: 'main', branchName: 'thread/follow', worktreePath: checkout, repoPath: join(dir, 'repo'), agent: 'claude' });
    writeThread({ ...chat, queue: ['and then this'], queuePerson: [true] });
    return chat.id;
  };
  const entry = () => readFence(dir).workspaces[fenceKey(checkout)];
  return {
    dir,
    checkout,
    turn,
    get lead() {
      return lead;
    },
    followUp,
    thread,
    sent: () => sent,
    silent: (value: boolean) => {
      silent = value;
      if (!value) for (const giveUp of waiting.splice(0)) giveUp();
    },
    listed: (value: typeof list) => void (list = value),
    drain: () => stack.host.stop('draining'),
    /** The app is gone, and the next one starts on the same data. */
    relaunch: () => {
      lead.stop();
      updateFence((file) => void (file.app = null), dir);
      lead = app();
      lead.start(TICK_MS);
    },
    offers,
    unreached,
    /** The work reached the Mac: the host gives it the lead back. */
    handBack: () => leadOf(stack.host).handBack(WS, 2),
    taken,
    stuck: (value: boolean) => void (stuck = value),
    stops,
    notes,
    entry,
    adopted: () => adopted,
    offline: (value: boolean) => void (offline = value),
    record: () => leadOf(stack.host).record(WS),
    armed: () => until(() => leadOf(stack.host).record(WS)?.armed === true && entry()?.state === 'armed', 15_000, 'armed on both sides'),
    cloud: () => until(() => entry()?.state === 'cloud', 15_000, 'the Mac hears the cloud leads'),
  };
}

describe('F11: losing the cloud and coming back', () => {
  it('moves nothing on a short drop, and pauses then resumes on a longer one that ends before the takeover', async () => {
    const t = await mac();
    await t.armed();
    t.offline(true);
    await wait(1000);
    t.offline(false);
    await wait(1500);
    expect(noneStopped(t.turn)).toBe(true);
    expect(t.lead.views()).toEqual([]);

    t.offline(true);
    await until(() => allStopped(t.turn) && t.lead.views().length === 1, 10_000, 'paused and recorded');
    expect(t.lead.views()).toMatchObject([{ path: t.checkout, state: 'paused' }]);
    expect(leadHold(t.checkout, t.dir)).toBe('paused');
    t.offline(false);
    await until(() => noneStopped(t.turn), 10_000, 'resumed');
    await until(() => leadHold(t.checkout, t.dir) === null, 5000, 'nothing held');
    expect(t.taken).toEqual([]);
    expect(t.stops).toEqual([]);
  }, 60_000);

  it('has paused everything before the cloud continues, and ends the turn when it hears', async () => {
    const t = await mac();
    await t.armed();
    t.offline(true);
    await until(() => t.taken.length === 1, 20_000, 'taken over');
    expect(t.taken[0]).toEqual({ id: WS, wasPaused: true });
    expect(t.record()).toMatchObject({ leader: 'cloud', epoch: 2 });
    await wait(500);
    expect(allStopped(t.turn)).toBe(true);
    t.offline(false);
    await t.cloud();
    await until(() => members(t.turn).length === 0, 10_000, 'the paused turn is ended, never resumed');
    expect(t.stops).toEqual(['chat1']);
    expect(t.notes[0]).toContain('your cloud took over');
    expect(leadHold(t.checkout, t.dir)).toBe('cloud');
    t.lead.typed(t.checkout);
    expect(t.entry()?.state).toBe('cloud');
    expect(t.lead.keep(t.checkout)).toBe(false);
    // Bringing it back failed: the person can take the checkout on here, and both histories are kept.
    t.stuck(true);
    expect(t.lead.keep(t.checkout)).toBe(true);
    expect(t.entry()?.state).toBe('kept');
    expect(leadHold(t.checkout, t.dir)).toBeNull();
  }, 60_000);

  it('shows when the cloud took over, not when this Mac heard of it', async () => {
    const t = await mac();
    await t.armed();
    t.offline(true);
    await until(() => t.taken.length === 1, 20_000, 'taken over');
    // Asleep well past the takeover: the Mac hears much later.
    await wait(2000);
    t.offline(false);
    await t.cloud();
    const took = t.record()!.since!;
    expect(t.lead.views()).toMatchObject([{ state: 'cloud', at: took }]);
    // The same time heads what ran there, once it is back.
    expect(t.entry()?.since).toBe(took);
  }, 60_000);

  it('says it cannot reach the cloud when Stop is pressed after a restart offline', async () => {
    const t = await mac();
    await t.armed();
    t.offline(true);
    await until(() => t.taken.length === 1, 20_000, 'taken over');
    t.offline(false);
    await t.cloud();
    t.offline(true);
    // The next app has heard nothing from the host.
    t.relaunch();
    const before = t.offers.length;
    await t.lead.takeBack(t.checkout);
    expect(t.unreached).toEqual([t.checkout]);
    expect(t.offers).toHaveLength(before);
    expect(t.lead.keep(t.checkout)).toBe(true);
  }, 60_000);

  it('pauses at once on sleep, and the cloud continues sooner', async () => {
    const t = await mac();
    await t.armed();
    await t.lead.sleep();
    await until(() => allStopped(t.turn), 5000, 'paused');
    await until(() => t.taken.length === 1, 10_000, 'taken over');
    expect(t.taken[0]!.wasPaused).toBe(true);
    await t.lead.wake();
    await t.cloud();
    expect(t.stops).toEqual(['chat1']);
  }, 60_000);

  it('ends its turns on quit, and the cloud continues at once', async () => {
    const t = await mac();
    await t.armed();
    await t.lead.quit('quit');
    expect(t.stops).toEqual(['chat1']);
    await until(() => members(t.turn).length === 0, 5000, 'ended');
    await until(() => t.taken.length === 1, 5000, 'taken over');
  }, 60_000);

  it('lets the person keep working on a cut-off Mac', async () => {
    const t = await mac();
    await t.armed();
    t.offline(true);
    await until(() => allStopped(t.turn), 10_000, 'paused');
    expect(t.lead.keep(t.checkout)).toBe(true);
    await until(() => noneStopped(t.turn), 5000, 'resumed');
    await wait(2500);
    expect(noneStopped(t.turn)).toBe(true);
    expect(t.entry()?.state).toBe('kept');
  }, 60_000);

  it('fences nothing for a host that cannot continue a workspace', async () => {
    const t = await mac({ canContinue: false });
    await wait(1000);
    expect(t.entry()).toBeUndefined();
    t.offline(true);
    await wait(3000);
    expect(noneStopped(t.turn)).toBe(true);
    expect(leadHold(t.checkout, t.dir)).toBeNull();
  }, 60_000);
});

describe('F11: queued for a full cloud', () => {
  it('fences it like any other, and lets the person keep working here while it waits', async () => {
    let full = true;
    const t = await mac({ full: () => full });
    await t.armed();
    t.offline(true);
    await until(() => allStopped(t.turn) && t.lead.views().length === 1, 10_000, 'paused');
    expect(t.lead.views()).toMatchObject([{ state: 'paused', queued: true, why: '3 cloud workspaces are already running' }]);
    await wait(TIMES.takeoverAfterMs);
    expect(t.taken).toEqual([]);
    // No need to type, or to wait for a return to fail.
    expect(t.lead.keep(t.checkout)).toBe(true);
    await until(() => noneStopped(t.turn), 10_000, 'resumed');
    expect(leadHold(t.checkout, t.dir)).toBeNull();
    expect(t.stops).toEqual([]);
  }, 60_000);

  it('hands over once a slot frees, and says on quit that it is only queued', async () => {
    let full = true;
    const t = await mac({ full: () => full });
    await t.armed();
    await t.lead.quit('quit');
    expect(t.notes[0]).toContain('your cloud continues it if a slot frees before you open Sideboard again');
    await wait(500);
    expect(t.taken).toEqual([]);
    full = false;
    await until(() => t.taken.length === 1, 10_000, 'taken over');
  }, 60_000);
});

describe('F11: queued for the hourly create limit', () => {
  it('tells this Mac which limit, pauses like any queued turn, and speaks of no slot on quit', async () => {
    const t = await mac({ full: () => true, hourly: true });
    await t.armed();
    t.offline(true);
    await until(() => allStopped(t.turn) && t.lead.views().length === 1, 10_000, 'paused');
    expect(t.lead.views()).toMatchObject([{ state: 'paused', queued: true, hourly: true, why: '6 cloud workspaces were created in the last hour' }]);
    t.offline(false);
    await until(() => noneStopped(t.turn), 10_000, 'resumed');
    await t.lead.quit('quit');
    expect(t.notes.at(-1)).toContain('your cloud continues it if its limits allow before you open Sideboard again');
    expect(t.notes.at(-1)).not.toContain('slot');
  }, 60_000);
});

describe('F11: only something the person does now lifts the fence', () => {
  it('does not for a follow-up queued while online, through a drop and a takeover', async () => {
    const t = await mac();
    await t.armed();
    const chat = t.followUp();
    t.offline(true);
    await until(() => allStopped(t.turn) && t.lead.views().length === 1, 10_000, 'paused and recorded');
    expect(leadBlocks(chat, t.dir)).toBe(true);
    expect(t.entry()?.state).toBe('armed');
    await until(() => t.taken.length === 1, 20_000, 'taken over');
    t.offline(false);
    await t.cloud();
    expect(leadBlocks(chat, t.dir)).toBe(true);
    await until(() => members(t.turn).length === 0, 10_000, 'the paused turn is ended, never resumed');
  }, 60_000);

  it('does not for a message typed right after the lid opens, before the cloud answers', async () => {
    const t = await mac();
    await t.armed();
    await t.lead.sleep();
    await until(() => t.taken.length === 1, 10_000, 'taken over');
    // The network is not up yet.
    t.offline(true);
    await t.lead.wake();
    t.lead.typed(t.checkout);
    expect(t.entry()?.state).toBe('armed');
    expect(allStopped(t.turn)).toBe(true);
    // The network is up and the answer is on its way.
    t.offline(false);
    t.silent(true);
    void t.lead.wake();
    await wait(600);
    t.lead.typed(t.checkout);
    expect(t.entry()?.state).toBe('armed');
    t.silent(false);
    await t.cloud();
    expect(t.stops).toEqual(['chat1']);
  }, 60_000);

  it('does for a message typed after an attempt to reach the cloud has failed', async () => {
    const t = await mac();
    await t.armed();
    t.offline(true);
    await until(() => allStopped(t.turn) && t.lead.views().length === 1, 10_000, 'paused and recorded');
    t.lead.typed(t.checkout);
    await until(() => noneStopped(t.turn), 5000, 'resumed');
    expect(t.entry()?.state).toBe('kept');
  }, 60_000);

  it('does not for a follow-up already queued at a relaunch, and says nothing to the host until the list is built', async () => {
    const t = await mac();
    await t.armed();
    const chat = t.followUp();
    await t.lead.quit('restart');
    t.listed(null);
    t.thread.status = 'stopped';
    const sent = t.sent();
    t.relaunch();
    expect(t.entry()?.state).toBe('unconfirmed');
    await wait(400);
    expect(t.sent()).toBe(sent);
    expect(t.record()).toMatchObject({ armed: true, running: ['chat1'] });
    expect(leadBlocks(chat, t.dir)).toBe(true);
    await until(() => t.taken.length === 1, 10_000, 'taken over');
    t.listed([{ id: WS, path: t.checkout }]);
    await t.cloud();
    expect(leadBlocks(chat, t.dir)).toBe(true);
  }, 60_000);

  it('asks the host about what is fenced when the list comes up empty, and disarms nothing by it', async () => {
    const t = await mac();
    await t.armed();
    t.listed([]);
    const sent = t.sent();
    await until(() => t.sent() > sent + 2, 5000, 'beats with the list empty');
    expect(t.record()).toMatchObject({ armed: true, running: ['chat1'] });
    expect(t.entry()?.state).toBe('armed');
  }, 60_000);

  it('takes work back once the cloud has been heard a while, or at once when asked', async () => {
    const t = await mac();
    await until(() => readFence(t.dir).workspaces[fenceKey(t.checkout)] !== undefined && t.sent() > 2, 8000, 'armed');
    t.offline(true);
    await until(() => t.taken.length === 1, 10_000, 'the takeover');
    t.offline(false);
    await until(() => t.entry()?.state === 'cloud', 5000, 'hearing the cloud');
    // Not at the first word: the connection has to hold.
    expect(t.offers).toEqual([]);
    await t.lead.takeBack(t.checkout);
    expect(t.offers[0]).toMatchObject({ workspaceId: WS, epoch: 2, kept: false, now: true });
    await until(() => t.offers.length > 1, 5000, 'the offer on its own');
    expect(t.offers.at(-1)).not.toHaveProperty('now');

    // Still fenced until the host says this Mac leads again; then what waited may start.
    const adopted = t.adopted();
    expect(t.handBack()).toBe(true);
    await until(() => t.entry() === undefined, 5000, 'the fence coming down');
    expect(t.adopted()).toBeGreaterThan(adopted);
  }, 60_000);

  it('keeps hearing an online Mac while the host drains, so nothing is paused or taken', async () => {
    const t = await mac();
    await t.armed();
    t.drain();
    await wait(3500);
    expect(noneStopped(t.turn)).toBe(true);
    expect(t.lead.views()).toEqual([]);
    expect(t.taken).toEqual([]);
  }, 60_000);

  it('lets its paused turns go on when the cloud had the lead and ran nothing, and says why', async () => {
    const t = await mac({ refuses: 'sign in to Claude for your cloud (Settings → Cloud)' });
    await t.armed();
    t.offline(true);
    await until(() => t.record()?.leader === 'mac' && t.record()?.epoch === 3, 20_000, 'given back');
    expect(t.taken).toEqual([{ id: WS, wasPaused: true }]);
    t.offline(false);
    await until(() => noneStopped(t.turn), 10_000, 'resumed');
    expect(t.stops).toEqual([]);
    expect(t.thread.status).toBe('running');
    expect(t.lead.views()).toEqual([{ path: t.checkout, state: 'uncovered', at: null, why: 'sign in to Claude for your cloud (Settings → Cloud)', failed: true }]);
  }, 60_000);

  it('is not armed while the cloud holds only an earlier turn’s files', async () => {
    let at: number | null = null;
    const t = await mac({ filesAt: () => at });
    t.lead.onEvent({ type: 'turn_started', threadId: 'chat1' } as never);
    await until(() => t.sent() >= 5, 10_000, 'beats');
    expect(t.record()?.armed).toBe(false);
    expect(t.entry()).toBeUndefined();
    at = Date.now();
    await t.armed();
  }, 60_000);

  /** The cloud leads but is still starting it: the takeover is held until the test lets it go. */
  async function lidOpensDuringTakeover() {
    let settle!: (err?: Error) => void;
    const t = await mac({ take: () => new Promise<void>((resolve, reject) => void (settle = (err) => (err ? reject(err) : resolve()))) });
    await t.armed();
    t.offline(true);
    await until(() => t.taken.length === 1, 20_000, 'taken over');
    t.offline(false);
    const before = t.sent();
    await until(() => t.sent() >= before + 5, 10_000, 'beats answered while the cloud leads');
    expect(t.record()).toMatchObject({ leader: 'cloud', continued: false });
    expect(allStopped(t.turn)).toBe(true);
    expect(t.stops).toEqual([]);
    expect(t.entry()?.state).toBe('armed');
    expect(leadHold(t.checkout, t.dir)).toBe('paused');
    expect(t.lead.views()).toEqual([expect.objectContaining({ path: t.checkout, state: 'paused', at: null, starting: true })]);
    return { t, settle };
  }

  it('keeps a turn paused while the cloud is still starting it, and lets it go on when the lead comes back', async () => {
    const { t, settle } = await lidOpensDuringTakeover();
    settle(new TakeoverRefused('your cloud has no room for another workspace'));
    await until(() => t.record()?.leader === 'mac', 20_000, 'given back');
    // A beat answered while the watchdog still counts the last one late resumes nothing; the next one does.
    await until(() => noneStopped(t.turn), 20_000, 'resumed');
    expect(t.stops).toEqual([]);
    expect(t.notes).toEqual([]);
    expect(t.thread.status).toBe('running');
  }, 60_000);

  it('ends the paused turn once the cloud has started it', async () => {
    const { t, settle } = await lidOpensDuringTakeover();
    settle();
    await t.cloud();
    await until(() => members(t.turn).length === 0, 10_000, 'the paused turn is ended, never resumed');
    expect(t.stops).toEqual(['chat1']);
    expect(t.notes[0]).toContain('your cloud took over');
  }, 60_000);
});

describe('F11: a pause record goes with the processes it names', () => {
  /** Armed again, and a few more beats answered: what is still shown now stays. */
  async function settled(t: Awaited<ReturnType<typeof mac>>) {
    await t.armed();
    const sent = t.sent();
    await until(() => t.sent() > sent + 3, 10_000, 'beats after it armed again');
  }

  /** The turn is over, and the host knows: what is paused from here on has no processes. */
  async function idle(t: Awaited<ReturnType<typeof mac>>) {
    kill(systemProcessOps, [{ pid: t.turn, started: null }]);
    t.thread.status = 'stopped';
    const sent = t.sent();
    await until(() => t.sent() > sent + 2 && t.record()?.running.length === 0, 10_000, 'the host hears it is idle');
  }

  it.each(['a turn running', 'nothing running'])('holds and shows nothing after a restart with %s, once the host says this Mac leads', async (what) => {
    const t = await mac();
    await t.armed();
    if (what === 'nothing running') await idle(t);
    await t.lead.quit('restart');
    expect(pausedNow(t.dir)[fenceKey(t.checkout)]).toMatchObject({ why: 'asleep' });
    t.thread.status = 'stopped';
    const chat = t.followUp();
    t.relaunch();
    await settled(t);
    expect(t.lead.views()).toEqual([]);
    expect(pausedNow(t.dir)).toEqual({});
    expect(leadBlocks(chat, t.dir)).toBe(false);
    expect(members(t.turn)).toEqual([]);
    expect(t.taken).toEqual([]);
  }, 60_000);

  it('starts nothing under a replaced watchdog until the host has said who leads', async () => {
    const t = await mac();
    await t.armed();
    const chat = t.followUp();
    t.offline(true);
    await until(() => t.lead.views().length === 1, 10_000, 'paused and recorded');
    // Reachable again, with the answer still on its way: it may be that the cloud took over.
    t.silent(true);
    t.offline(false);
    const first = readFence(t.dir).watchdog!.pid;
    process.kill(first, 'SIGKILL');
    await until(() => (readFence(t.dir).watchdog?.pid ?? first) !== first && members(t.turn).length === 0, 10_000, 'replaced, with what was paused ended');
    await wait(500);
    expect(leadHold(t.checkout, t.dir)).toBe('unconfirmed');
    expect(leadBlocks(chat, t.dir)).toBe(true);
    t.silent(false);
    await until(() => !leadBlocks(chat, t.dir) || t.entry()?.state === 'cloud', 15_000, 'the host has said who leads');
  }, 60_000);

  it.each(['a turn running', 'nothing running'])('holds and shows nothing after a watchdog that died while paused with %s', async (what) => {
    const t = await mac();
    await t.armed();
    if (what === 'nothing running') await idle(t);
    t.offline(true);
    await until(() => t.lead.views().length === 1, 10_000, 'paused and recorded');
    const first = readFence(t.dir).watchdog!.pid;
    process.kill(first, 'SIGKILL');
    await until(() => (readFence(t.dir).watchdog?.pid ?? first) !== first && members(t.turn).length === 0, 10_000, 'replaced, with what was paused ended');
    t.offline(false);
    await settled(t);
    expect(t.lead.views()).toEqual([]);
    expect(pausedNow(t.dir)).toEqual({});
    expect(leadHold(t.checkout, t.dir)).toBeNull();
  }, 60_000);
});
