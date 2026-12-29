/**
 * F17 slice 5: each firing happens once, on one side
 * (docs/system/cloud-automations-claims.md). One test per row of its two
 * tables, counting who fired each occurrence.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteCommandAutomation, fireCommandAutomation } from '../../orchestrator/command-runner.js';
import { GATE_WAITING_ERROR } from '../../orchestrator/schedule-gate.js';
import { setCommandEnabled } from '../../store/command-automations.js';
import { AutomationWorld, MIN, SLOT, type Side } from '../testing/automation-world.js';

let world: AutomationWorld;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  world.close();
  vi.useRealTimers();
});

const start = (opts?: ConstructorParameters<typeof AutomationWorld>[0]) => (world = new AutomationWorld(opts));
const each = (count: number, sides: Side[]) => Array.from({ length: count }, () => sides);
const ticks = [
  ['ticked safe to run twice', true],
  ['not ticked', false],
] as const;

describe.each(ticks)('when the two sides cannot talk, %s', { timeout: 60_000 }, (_name, safeToRunTwice) => {
  it('fires once, on the Mac, while both are up and talking', async () => {
    const w = start({ safeToRunTwice });
    await w.until(4, MIN);
    expect(w.fired(1, 4)).toEqual(each(4, ['mac']));
  });

  it.each(['sleeps', 'quits', 'loses power'])('fires once, in the cloud, while the Mac %s', async (how) => {
    const w = start({ safeToRunTwice });
    await w.until(2, MIN);
    if (how === 'sleeps') await w.sleepMac(3 * SLOT);
    else {
      if (how === 'quits') await w.quitMac();
      else w.killMac();
      await w.advance(3 * SLOT);
    }
    expect(w.fired(1, 4)).toEqual([['mac'], ['mac'], ['cloud'], ['cloud']]);
    // And back to the Mac once it is heard again.
    if (how === 'sleeps') await w.wakeMac();
    else w.startMac();
    await w.until(7, MIN);
    expect(w.fired(3, 7)).toEqual([['cloud'], ['cloud'], ['cloud'], ['mac'], ['mac']]);
  });

  it('fires once, on the Mac, while the host is away and the Mac knows the cloud never took over', async () => {
    const w = start({ safeToRunTwice });
    await w.until(2, MIN);
    w.hostAlive = false;
    await w.until(6, MIN);
    expect(w.fired(1, 6)).toEqual(each(6, ['mac']));
  });

  it(`fires ${safeToRunTwice ? 'twice' : 'once, in the cloud'} when the host alone lost the relay after taking over`, async () => {
    const w = start({ safeToRunTwice });
    await w.until(1, MIN);
    await w.sleepMac(2 * SLOT);
    w.hostOnRelay = false;
    await w.wakeMac();
    await w.until(6, MIN);
    expect(w.fired(4, 6)).toEqual(each(3, safeToRunTwice ? ['cloud', 'mac'] : ['cloud']));
    // Talking again: the Mac leads, and nothing is fired a second time.
    w.hostOnRelay = true;
    await w.until(9, MIN);
    expect(w.fired(7, 9)).toEqual(each(3, ['mac']));
  });

  it(`fires ${safeToRunTwice ? 'twice' : 'once, in the cloud'} when the Mac’s own path to a serving host breaks`, async () => {
    const w = start({ safeToRunTwice });
    await w.until(1, MIN);
    w.macPath = false;
    await w.until(5, 3 * MIN);
    expect(w.fired(2, 5)).toEqual(each(4, safeToRunTwice ? ['cloud', 'mac'] : ['cloud']));
  });

  it(`fires ${safeToRunTwice ? 'once, on the Mac' : 'not at all'} when the Mac cannot tell and the host is dead`, async () => {
    const w = start({ safeToRunTwice });
    await w.until(1, MIN);
    // The Mac restarts: nothing it was told before says anything now.
    w.killMac();
    w.hostAlive = false;
    w.startMac();
    await w.until(4, MIN);
    expect(w.fired(2, 4)).toEqual(each(3, safeToRunTwice ? ['mac'] : []));
  });

  it(`fires ${safeToRunTwice ? 'once, on the Mac' : 'not at all'} while the relay is down before the cloud took over`, async () => {
    const w = start({ safeToRunTwice });
    await w.until(1, MIN);
    w.macOnRelay = false;
    w.hostOnRelay = false;
    await w.until(4, MIN);
    expect(w.fired(2, 4)).toEqual(each(3, safeToRunTwice ? ['mac'] : []));
    w.macOnRelay = true;
    w.hostOnRelay = true;
    await w.until(7, MIN);
    // What the Mac ran while cut off is not fired again; what it held fires once, now.
    expect(w.fired(2, 4)).toEqual(safeToRunTwice ? each(3, ['mac']) : [[], [], ['mac']]);
    expect(w.fired(5, 7)).toEqual(each(3, ['mac']));
    expect(w.fires.filter((f) => f.side === 'cloud')).toEqual([]);
  });

  it('fires nowhere when the relay goes down and then the Mac goes off before the cloud took over', async () => {
    const w = start({ safeToRunTwice });
    await w.until(1, MIN);
    w.macOnRelay = false;
    w.hostOnRelay = false;
    w.killMac();
    await w.until(5, MIN);
    expect(w.fired(2, 5)).toEqual(each(4, []));
  });

  it('goes on firing once in the cloud when the relay goes down after it took over, the Mac off', async () => {
    const w = start({ safeToRunTwice });
    await w.until(1, MIN);
    w.killMac();
    await w.until(3, MIN);
    w.hostOnRelay = false;
    await w.until(6, MIN);
    expect(w.fired(2, 6)).toEqual(each(5, ['cloud']));
  });

  it('fires nothing on a restarted host in hold with the Mac off, until a device attests', async () => {
    const w = start({ safeToRunTwice });
    await w.until(1, MIN);
    w.killMac();
    w.hostServing = false;
    w.restartHost();
    await w.until(6, MIN);
    expect(w.fired(2, 6)).toEqual(each(5, []));
    w.hostServing = true;
    await w.until(9, MIN);
    // What was missed fires once, not once each.
    expect(w.fires.filter((f) => f.side === 'cloud' && f.at < w.slotAt(7))).toHaveLength(1);
    expect(w.fired(7, 9)).toEqual(each(3, ['cloud']));
  });
});

describe('the claim', { timeout: 60_000 }, () => {
  it('leaves an occurrence the cloud claimed, and claims Run now the same way', async () => {
    const w = start();
    w.cloudRunMs = 3 * MIN;
    await w.until(1, MIN);
    await w.sleepMac(SLOT);
    await w.wakeMac();
    // The cloud's run of the second occurrence is still going.
    await w.runNow();
    await w.advance(20_000);
    expect(w.fired(2, 2)).toEqual([['cloud']]);
    await w.until(2, 4 * MIN);
    await w.runNow();
    expect(w.fired(2, 2)).toEqual([['cloud', 'mac']]);
    // An early run by hand leaves the next occurrence to fire.
    await w.until(3, MIN);
    expect(w.fired(3, 3)).toEqual([['mac']]);
  });

  it.each(ticks)('waits 15 seconds at launch for an answer, then, %s, decides', async (_name, safeToRunTwice) => {
    const w = start({ safeToRunTwice });
    await w.until(1, MIN);
    w.killMac();
    w.macPath = false;
    w.hostServing = false;
    await w.until(2, -10_000);
    w.startMac();
    await w.until(2, 10_000);
    expect(w.fired(2, 2)).toEqual([[]]);
    await w.until(2, 20_000);
    expect(w.fired(2, 2)).toEqual([safeToRunTwice ? ['mac'] : []]);
  });

  it('claims at the due time for a silent Mac, on disk before the run starts', async () => {
    const w = start();
    await w.until(1, MIN);
    await w.quitMac();
    await w.until(2, 10_000);
    const fire = w.fires.find((f) => f.side === 'cloud')!;
    expect(fire.at - w.slotAt(2)).toBeLessThanOrEqual(1000);
    const onDisk = JSON.parse(w.diskAtStart[0]!) as { automations: Record<string, { claim: Record<string, number | string> }> };
    expect(onDisk.automations[w.id]!.claim).toMatchObject({ by: 'cloud', due: w.slotAt(2) });
    expect(Number(onDisk.automations[w.id]!.claim.until) - fire.at).toBe(25 * MIN);
  });

  it('fires, two minutes after due, what a heard Mac never claimed, and says the Mac missed it', async () => {
    const w = start({ safeToRunTwice: false });
    await w.until(1, MIN);
    w.loseClaims = 99;
    await w.until(2, 2 * MIN - 10_000);
    expect(w.fired(2, 2)).toEqual([[]]);
    await w.until(2, 2 * MIN + 10_000);
    expect(w.fired(2, 2)).toEqual([['cloud']]);
    expect(w.outcomes.at(-1)).toMatchObject({ by: 'cloud', missedByMac: true });
    expect(w.audited).toContain('automation-missed-by-mac');
  });

  it.each(ticks)('fires once when the claim’s reply is lost, %s', async (_name, safeToRunTwice) => {
    const w = start({ safeToRunTwice });
    await w.until(1, MIN);
    w.loseReplies = 1;
    await w.until(3, MIN);
    // Ticked: the Mac fires without its answer. Not ticked: the grant was never taken up, so the host fires it.
    expect(w.fired(2, 3)).toEqual([safeToRunTwice ? ['mac'] : ['cloud'], ['mac']]);
  });

  it('records a grant the Mac never started as dropped, a minute later, and fires it', async () => {
    const w = start({ safeToRunTwice: false });
    await w.until(1, MIN);
    w.loseReplies = 1;
    await w.until(2, 50_000);
    expect(w.fired(2, 2)).toEqual([[]]);
    await w.until(2, 100_000);
    expect(w.fired(2, 2)).toEqual([['cloud']]);
  });

  it.each(ticks)('cannot say a run ran when the app restarts during it, %s', async (_name, safeToRunTwice) => {
    const w = start({ safeToRunTwice });
    w.macRunMs = null;
    await w.until(1, MIN);
    w.killMac();
    w.macRunMs = 2000;
    w.startMac();
    await w.until(3, MIN);
    expect(w.outcomes[0]).toMatchObject({ by: 'mac', due: w.slotAt(1), alert: !safeToRunTwice, outcome: safeToRunTwice ? 'unknown' : 'failed' });
    // The next occurrence covers it: the cut one is not fired again.
    expect(w.fired(1, 3)).toEqual(each(3, ['mac']));
  });

  it('cannot say a run ran when the claimant goes silent', async () => {
    const w = start({ safeToRunTwice: false });
    w.macRunMs = null;
    await w.until(1, MIN);
    w.killMac();
    await w.until(2, 2 * MIN);
    expect(w.outcomes[0]).toMatchObject({ by: 'mac', outcome: 'failed', alert: true });
    expect(w.fired(1, 2)).toEqual([['mac'], ['cloud']]);
  });

  it.each([...ticks])('runs a one-time job again only when it is safe to, %s', async (_name, safeToRunTwice) => {
    const at = new Date(Date.UTC(2027, 0, 4, 12, 5)).toISOString();
    const w = start({ safeToRunTwice, when: { kind: 'once', at } });
    w.macRunMs = null;
    await w.until(1, MIN);
    w.killMac();
    await w.until(5, MIN);
    expect(w.fires.map((f) => f.side)).toEqual(safeToRunTwice ? ['mac', 'cloud'] : ['mac']);
  });

  it('ends a hung Mac run after 25 minutes, records it failed, and fires the next', async () => {
    const w = start();
    w.macRunMs = null;
    await w.until(1, MIN);
    w.macRunMs = 2000;
    await w.until(5, 3 * MIN);
    expect(w.fired(1, 5)).toEqual([['mac'], [], [], [], []]);
    expect(w.stopped).toBe(0);
    await w.until(7, MIN);
    expect(w.stopped).toBe(1);
    expect(w.outcomes.find((o) => o.by === 'mac')).toMatchObject({ outcome: 'failed' });
    expect(w.row().runs.at(-1)!.error).toContain('past its limit');
    expect(w.fired(7, 7)).toEqual([['mac']]);
  });

  it('frees the next occurrence 25 minutes after a cloud claim that never ends', async () => {
    const w = start();
    await w.until(1, MIN);
    w.killMac();
    w.cloudRunMs = null;
    await w.until(2, MIN);
    w.cloudRunMs = 0;
    await w.until(6, MIN);
    expect(w.fired(2, 6)).toEqual([['cloud'], [], [], [], []]);
    await w.until(8, MIN);
    expect(w.outcomes.find((o) => o.due === w.slotAt(2))).toMatchObject({ by: 'cloud', outcome: 'failed' });
    expect(w.fired(7, 8)).toEqual([['cloud'], ['cloud']]);
  });

  it('ends, on wake, a Mac run whose claim ended while it slept', async () => {
    const w = start();
    w.macRunMs = null;
    await w.until(1, MIN);
    await w.sleepMac(SLOT);
    expect(w.stopped).toBe(0);
    w.macRunMs = 2000;
    await w.wakeMac();
    await w.advance(10_000);
    expect(w.stopped).toBe(1);
    expect(w.row().pendingRun).toBeNull();
    await w.until(3, MIN);
    expect(w.fired(1, 3)).toEqual([['mac'], ['cloud'], ['mac']]);
  });

  it('fires once when the app restarts for an update before reporting a finished run', async () => {
    const w = start({ safeToRunTwice: false });
    await w.until(1, MIN);
    w.macPath = false;
    w.killMac();
    w.macPath = true;
    w.startMac();
    await w.until(3, MIN);
    expect(w.fired(1, 3)).toEqual(each(3, ['mac']));
  });

  it('does not back off a failing automation, on either side', async () => {
    const w = start();
    w.runsFail = true;
    await w.until(6, MIN);
    // Each Mac run is two attempts.
    expect(w.fired(1, 6)).toEqual(each(6, ['mac', 'mac']));
    await w.quitMac();
    await w.until(12, MIN);
    expect(w.fired(7, 12)).toEqual(each(6, ['cloud']));
  });

  it('fires once when the claim’s reply is lost and the host drops before the relay notices', async () => {
    const w = start({ safeToRunTwice: false });
    await w.until(1, MIN);
    w.loseReplies = 1;
    await w.until(2, 1000);
    w.unnoticed = true;
    w.hostOnRelay = false;
    await w.until(2, 20_000);
    w.unnoticed = false;
    await w.until(2, 2 * MIN);
    // The Mac knows by now, and fires under the run id it first asked with.
    expect(w.fired(2, 2)).toEqual([['mac']]);
    w.hostOnRelay = true;
    await w.until(3, MIN);
    expect(w.fired(2, 3)).toEqual([['mac'], ['mac']]);
  });

  it('does not take for missed what fell due during the Mac’s own long run', async () => {
    const w = start({ safeToRunTwice: false });
    w.macRunMs = 8 * MIN;
    await w.until(1, MIN);
    await w.until(2, 4 * MIN);
    // The second fell due three minutes before the first ended: still the Mac's.
    expect(w.fired(1, 2)).toEqual([['mac'], ['mac']]);
    expect(w.fires.filter((f) => f.side === 'cloud')).toEqual([]);
    expect(w.outcomes.filter((o) => o.missedByMac)).toEqual([]);
  });

  it('does not start a run that was paused while its claim waited', async () => {
    const w = start({ safeToRunTwice: false });
    await w.until(1, MIN);
    w.claimDelayMs = 5000;
    await w.until(2, 2000);
    setCommandEnabled(w.id, false);
    await w.until(2, 30_000);
    expect(w.fired(2, 2)).toEqual([[]]);
    // The claim is closed, so the cloud does not fire it in the Mac's place.
    await w.until(2, 3 * MIN);
    expect(w.fired(2, 2)).toEqual([[]]);
  });

  it('closes the claim of one deleted while its claim waited, so the host hears of it', async () => {
    const w = start({ safeToRunTwice: false });
    await w.until(1, MIN);
    w.claimDelayMs = 5000;
    await w.until(2, 2000);
    deleteCommandAutomation(w.id);
    await w.until(2, 30_000);
    expect(w.fired(2, 2)).toEqual([[]]);
    expect(w.outcomes.at(-1)).toMatchObject({ by: 'mac', outcome: 'failed' });
  });

  it('leaves a clock schedule with no time zone to the Mac, which fires it as before', async () => {
    const w = start({ safeToRunTwice: false });
    w.noZone = true;
    w.killMac();
    w.restartHost();
    w.hostFile = null;
    w.startMac();
    await w.until(3, MIN);
    expect(w.fired(1, 3)).toEqual(each(3, ['mac']));
    await w.quitMac();
    await w.until(5, MIN);
    expect(w.fired(4, 5)).toEqual(each(2, []));
  });

  it('adds no wait, and sends no claim, for one that is not ready for the cloud', async () => {
    const w = start({ safeToRunTwice: false });
    w.ready = false;
    w.killMac();
    w.macOnRelay = false;
    w.startMac();
    await w.until(1, 1000);
    expect(w.fires).toHaveLength(1);
    expect(w.fires[0]!.at - w.slotAt(1)).toBeLessThanOrEqual(1000);
    expect(w.claimsSent).toBe(0);
  });
});

describe('a firing held for want of an answer', { timeout: 60_000 }, () => {
  it('is said: Run now fails with why, and it reads as waiting until the cloud answers', async () => {
    const w = start({ safeToRunTwice: false });
    await w.until(1, MIN);
    expect(w.beat!.waiting(w.id)).toBe(false);
    w.macPath = false;
    const said = expect(fireCommandAutomation(w.id)).rejects.toThrow(GATE_WAITING_ERROR);
    await w.advance(20_000);
    await said;
    expect(w.fired(1, 1)).toEqual([['mac']]);
    expect(w.beat!.waiting(w.id)).toBe(true);
    w.macPath = true;
    await w.advance(30_000);
    expect(w.beat!.waiting(w.id)).toBe(false);
  });

  it('is not said of one ticked safe to run twice, which runs', async () => {
    const w = start({ safeToRunTwice: true });
    await w.until(1, MIN);
    w.macPath = false;
    const run = fireCommandAutomation(w.id);
    await w.advance(20_000);
    await expect(run).resolves.toMatchObject({ id: w.id });
    expect(w.beat!.waiting(w.id)).toBe(false);
  });
});
