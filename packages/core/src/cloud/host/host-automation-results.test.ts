import { afterEach, describe, expect, it, vi } from 'vitest';
import { sourcesDigest } from '../automation/grant.js';
import type { AutomationBundle, AutomationFile, AutomationRunResult } from '../automation/types.js';
import { automationMac } from '../testing/automation-mac.js';
import { startCloudStack, until, type CloudStack } from '../testing/cloud-stack.js';
import { approveAsOwner } from '../testing/flows.js';
import { keepRunEnd, ranBundle, tellRunEnds, type AutomationRunEnded } from './host-automation-results.js';
import { automationStore, HostAutomationStore } from './host-automation-store.js';

/**
 * A run's end on the host (docs/system/cloud-automations-run.md): written down,
 * then told, and only then is its state kept, across retries and restarts.
 */

describe('the end of a cloud run', { timeout: 60_000 }, () => {
  let stack: CloudStack;
  const closers: (() => void)[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const close of closers.splice(0).reverse()) close();
    await stack?.close();
  });

  const b64 = (value: string) => Buffer.from(value).toString('base64url');

  async function setup() {
    stack = await startCloudStack();
    await stack.startHost({ automations: true });
    await until(() => stack.host.relayMerged, 5000, 'host merged');
    const { mac } = await approveAsOwner(stack);
    const env = automationMac(() => mac);
    closers.push(() => mac.close(), () => env.close());
    env.tap(mac);
    await env.automations.pass();
    await env.approve();

    const store = () => automationStore(stack.host);
    const bundle = () => store().bundle(env.id)!;
    const state = () => bundle().files.filter((f) => f.role === 'state').map((f) => Buffer.from(f.bytes, 'base64url').toString());
    const stateFile = (value: string): AutomationFile => ({ ...bundle().files.find((f) => f.role === 'state')!, bytes: b64(value) });
    /** A counted cloud run of `from` that left `files`. */
    const end = (run: string, files: AutomationFile[] | null, from: AutomationBundle = bundle()) => {
      const result: AutomationRunResult = { attempts: [{ status: 'exit0', output: 'two new' }], notifications: [], quiet: false, counted: true, refused: [], state: files };
      ranBundle(result, from);
      keepRunEnd(stack.host, { id: env.id, run, due: 1_000, by: 'cloud', outcome: 'counted', result, alert: false, missedByMac: false });
    };
    /** What `onRunEnded` was given, and the state it found; `fail` makes it throw. */
    const told: { end: AutomationRunEnded; state: string[] }[] = [];
    const fail = { when: (_end: AutomationRunEnded) => false };
    const listen = () => {
      stack.host.opts.onRunEnded = async (ended) => {
        told.push({ end: structuredClone(ended), state: state() });
        if (fail.when(ended)) throw new Error('the alert was not stored');
      };
    };
    listen();
    /** Let the tell under way finish, then try once more, as the next tick does. */
    const tick = async () => {
      await new Promise((r) => setTimeout(r, 0));
      await tellRunEnds(stack.host);
    };
    const settle = () => new Promise((r) => setTimeout(r, 0));
    const restart = async () => {
      await stack.startHost({ automations: true });
      listen();
    };
    return { env, store, bundle, state, stateFile, end, told, fail, tick, settle, restart };
  }

  it('keeps the state only once the alert is stored, with the sources of the version that ran', async () => {
    const s = await setup();
    const before = s.state();
    // An earlier version of the script, as when the latest one failed its test.
    const ran = { ...s.bundle(), files: s.bundle().files.map((f) => (f.role === 'source' ? { ...f, bytes: b64('# an earlier version\n') } : f)) };
    s.fail.when = () => true;
    s.end('cloud-1', [s.stateFile('{"seen":[1]}')], ran);
    await s.tick();
    expect(s.told.length).toBeGreaterThanOrEqual(2);
    expect(s.state()).toEqual(before);
    expect(s.store().stateSet(s.env.id)).toMatchObject({ from: 'mac', sources: [] });

    s.fail.when = () => false;
    await s.tick();
    expect(s.told.every((t) => t.state[0] === before[0])).toBe(true);
    expect(s.told.at(-1)!.end.reason).toBeNull();
    expect(s.state()).toEqual(['{"seen":[1]}']);
    expect(s.store().stateSet(s.env.id)).toMatchObject({ from: 'cloud', sources: [sourcesDigest(ran.files)] });
  });

  it('does both after a restart that came before the alert was stored', async () => {
    const s = await setup();
    const before = s.state();
    s.fail.when = () => true;
    s.end('cloud-1', [s.stateFile('{"seen":[1]}')]);
    await s.settle();
    await s.restart();
    s.fail.when = () => false;
    s.told.length = 0;
    await tellRunEnds(stack.host);
    expect(s.told.map((t) => [t.end.occurrence.due, t.state])).toEqual([[1_000, before]]);
    expect(s.state()).toEqual(['{"seen":[1]}']);
    // Heard of again, it is neither told nor kept twice.
    s.end('cloud-1', [s.stateFile('{"seen":[9]}')]);
    await s.tick();
    expect(s.told).toHaveLength(1);
    expect(s.state()).toEqual(['{"seen":[1]}']);
  });

  it('keeps the state at a later try, after a restart too, without telling again', async () => {
    const s = await setup();
    const before = s.state();
    vi.spyOn(HostAutomationStore.prototype, 'keepRun').mockImplementationOnce(() => {
      throw new Error('the disk did not take it');
    });
    s.end('cloud-1', [s.stateFile('{"seen":[1]}')]);
    await s.settle();
    expect(s.told).toHaveLength(1);
    expect(s.state()).toEqual(before);
    await s.restart();
    await tellRunEnds(stack.host);
    expect(s.told).toHaveLength(1);
    expect(s.state()).toEqual(['{"seen":[1]}']);
  });

  it.each([
    ['a named state file gone', [], 'the state files are not the approved ones'],
    ['none the machine could keep', null, 'the run’s output says why'],
  ])('says on the record that the state is not kept, with %s', async (_case, files, why) => {
    const s = await setup();
    const before = s.state();
    s.end('cloud-1', files);
    await s.tick();
    expect(s.told.map((t) => t.end.reason)).toEqual([expect.stringContaining(why)]);
    expect(s.told[0]!.end).toMatchObject({ outcome: 'counted', reason: expect.stringMatching(/^its state was not kept/) });
    expect(s.state()).toEqual(before);
    expect(stack.host.store.audit().filter((a) => a.event === 'automation-state-not-kept')).toHaveLength(1);
  });

  it('tells it again when keeping the state turns up a reason the record did not have', async () => {
    const s = await setup();
    vi.spyOn(HostAutomationStore.prototype, 'keepRun').mockReturnValueOnce('a made up reason');
    s.end('cloud-1', [s.stateFile('{"seen":[1]}')]);
    await s.tick();
    await s.tick();
    expect(s.told.map((t) => t.end.reason)).toEqual([null, expect.stringContaining('a made up reason')]);
  });

  it('keeps the newer run’s state when an older one is told after it', async () => {
    const s = await setup();
    const from = s.bundle();
    s.fail.when = () => true;
    s.end('cloud-1', [s.stateFile('{"seen":["older"]}')], from);
    await s.settle();
    s.fail.when = () => false;
    s.end('cloud-2', [s.stateFile('{"seen":["newer"]}')], from);
    await s.tick();
    await s.tick();
    expect(s.state()).toEqual(['{"seen":["newer"]}']);
  });

  it('says so, and does not let it escape, when telling cannot start', async () => {
    const s = await setup();
    const said = vi.spyOn(stack.host, 'say');
    s.end('cloud-1', [s.stateFile('{"seen":[1]}')]);
    // Before the queued tell runs.
    vi.spyOn(HostAutomationStore.prototype, 'noteNames').mockImplementationOnce(() => {
      throw new Error('the folder did not read');
    });
    await until(() => said.mock.calls.some(([line]) => String(line).includes('the folder did not read')), 5000, 'said');
    await s.tick();
    expect(s.state()).toEqual(['{"seen":[1]}']);
  });
});
