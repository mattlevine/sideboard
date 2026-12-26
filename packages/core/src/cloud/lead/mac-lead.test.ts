import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Thread } from '../../types/thread.js';
import { leadOf } from '../host/host-lead-wiring.js';
import { startCloudStack, until, type CloudStack } from '../testing/cloud-stack.js';
import { approveAsOwner } from '../testing/flows.js';
import { fenceKey, leadHold, readFence } from './fence-file.js';
import { MacLead } from './mac-lead.js';
import { leadLink } from './mac-lead-wiring.js';
import { kill, systemProcessOps, treeOf } from './process-tree.js';
import { startWatchdog, watchdogRunnerPath } from './watchdog-client.js';

/**
 * F11 end to end: this Mac's coordinator and real watchdog, real processes, a
 * real relay and cloud host, with the takeover itself stood in for. Minutes
 * are seconds here.
 */

const TIMES = { pauseAfterMs: 2000, takeoverAfterMs: 5000, stoppedTakeoverMs: 1000, beatMs: 200 };
const WS = 'a'.repeat(32);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const members = (pid: number) => treeOf(systemProcessOps.list(), [{ pid, started: null }]);
const allStopped = (pid: number) => members(pid).length >= 3 && members(pid).every((p) => p.stat.startsWith('T'));
const noneStopped = (pid: number) => members(pid).length >= 3 && members(pid).every((p) => !p.stat.startsWith('T'));

async function mac(opts: { canContinue?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mac-lead-'));
  const checkout = join(dir, 'checkout');
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawn('bash', ['-c', 'set -m; sleep 60 & sleep 61 & wait'], { detached: true, stdio: 'ignore' });
  child.unref();
  const turn = child.pid!;
  cleanups.push(() => kill(systemProcessOps, [{ pid: turn, started: null }]));
  await until(() => members(turn).length >= 3, 5000, 'the turn’s commands');

  const taken: Array<{ id: string; wasPaused: boolean }> = [];
  const stack: CloudStack = await startCloudStack();
  cleanups.push(() => stack.close());
  await stack.startHost({
    lead: {
      leadTimes: TIMES,
      leadTickMs: 50,
      ...(opts.canContinue === false ? {} : { leadTakeover: { blocker: () => null, take: (id) => void taken.push({ id, wasPaused: allStopped(turn) }) } }),
    },
  });
  await until(() => stack.host.relayMerged, 5000, 'host registered');
  const { mac: client } = await approveAsOwner(stack);

  const thread = { id: 'chat1', agent: 'claude', status: 'running', worktreePath: checkout, agentPid: turn, agentPidStartedAt: null } as unknown as Thread;
  const stops: string[] = [];
  const notes: string[] = [];
  let adopted = 0;
  let offline = false;
  const link = leadLink(() => client);
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  const lead = new MacLead({
    dir: () => dir,
    host: () => 'host-entry',
    connected: () => !offline && link.connected(),
    request: (command) => (offline ? Promise.reject(new Error('offline')) : link.request(command)),
    // Offline, this Mac reaches no relay, so it hears nothing about the host either.
    hostAway: async () => (offline ? false : link.hostAway()),
    mirrored: () => [{ id: WS, path: checkout }],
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
    startWatchdog: (events) => startWatchdog(events, watchdogRunnerPath(dirname(fileURLToPath(import.meta.url))), tsx),
    times: TIMES,
  });
  lead.start(50);
  cleanups.push(() => lead.stop());
  const entry = () => readFence(dir).workspaces[fenceKey(checkout)];
  return {
    dir,
    checkout,
    turn,
    lead,
    taken,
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
    expect(leadHold(t.checkout, false, t.dir)).toBe('paused');
    t.offline(false);
    await until(() => noneStopped(t.turn), 10_000, 'resumed');
    await until(() => leadHold(t.checkout, false, t.dir) === null, 5000, 'nothing held');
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
    expect(leadHold(t.checkout, true, t.dir)).toBe('cloud');
    expect(t.lead.keep(t.checkout)).toBe(false);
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
    expect(leadHold(t.checkout, false, t.dir)).toBeNull();
  }, 60_000);
});
