import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALERT_MESSAGES, alertReplyType } from '../automation/alert-wire.js';
import { signGrant, signSet, sourceHashes, versionOf } from '../automation/grant.js';
import type { AutomationFile, AutomationGrant } from '../automation/types.js';
import { until } from '../testing/cloud-stack.js';
import { HOUR, MIN, promptRig, type Behave, type PromptRig, type RigOptions } from '../testing/prompt-run-rig.js';
import { onPromptRunEnded } from './host-automation-alerts.js';
import { automationStore } from './host-automation-store.js';
import { promptRunsOf, STILL_WAITING } from './host-prompt-automation-run.js';

/** What a prompt automation's cloud runs never do (docs/system/cloud-automations-prompts.md). */

let open: PromptRig | null = null;
afterEach(async () => {
  vi.restoreAllMocks();
  await open?.close();
  open = null;
});

const rig = async (opts?: RigOptions) => (open = await promptRig(opts));
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));
const running: Behave = (stand, op) => stand.turn(op, 'running');
const asks: Behave = (stand, op) => {
  stand.turn(op, 'running');
  stand.ask(op);
};
const state = (r: PromptRig) => r.rows()[0]?.state;
const recorded = (r: PromptRig, n: number) => until(() => r.runsOf().length === n, 8000, `${n} runs recorded`);
const sent = (r: PromptRig, n: number) => until(() => r.ops().length === n, 8000, `${n} runs sent`);
const errors = (r: PromptRig) => r.runsOf().map((run) => run.error);

/** The first run asks, and reaches its limit with the question unanswered. */
async function leftAsking() {
  const r = await rig();
  r.behave = asks;
  await r.put();
  r.pass(2 * HOUR);
  await until(() => r.pushed.includes('ask'), 5000, 'the question pushed');
  r.pass(59 * MIN);
  await recorded(r, 1);
  expect(errors(r)).toEqual([STILL_WAITING]);
  await settle();
  return r;
}

describe('a question left unanswered', () => {
  it('keeps its workspace from the next firing while it is up', async () => {
    const r = await leftAsking();
    r.pass(2 * HOUR);
    await recorded(r, 2);
    expect(errors(r)).toContain('an earlier run there has not finished');
    expect(r.ops()).toHaveLength(1);
    expect(state(r)).toBe('started');
  });

  it('says nothing of a later run that hangs', async () => {
    const r = await leftAsking();
    await r.pool.pool.stop(r.rows()[0]!.workspaceId, 'test');
    r.behave = running;
    r.pass(2 * HOUR);
    await sent(r, 2);
    await settle();
    r.pass(59 * MIN);
    await recorded(r, 2);
    expect(r.runsOf()[0]).toMatchObject({ ok: false, error: 'it ran past the time a run may take' });
    expect(r.alerts()).toMatchObject([{ title: 'Morning notes did not run' }]);
    await until(() => state(r) === 'stopped', 5000, 'its machine stopped');
  });
});

describe('a command automation under a prompt approval’s id', () => {
  it('runs as the command it now is, even with the approval held paused', async () => {
    const r = await rig();
    await r.put(r.spec(), true);
    const script = '/Users/alex/code/widgets/check.py';
    const files: AutomationFile[] = [{ path: script, role: 'source', mtimeMs: 1, bytes: Buffer.from('print("OK")\n').toString('base64url') }];
    const grant: AutomationGrant = {
      id: 'morning-notes',
      name: 'Morning notes',
      when: { kind: 'every', every: '2h' },
      chatId: 'chat-1',
      command: `python3 ${script}`,
      cwd: '/Users/alex/code/widgets',
      home: '/Users/alex',
      variables: {},
      keyNames: [],
      timeoutMinutes: 5,
      sourceFiles: [script],
      stateFiles: [],
      limits: { maxRequestsPerRun: 10 },
      safeToRunTwice: false,
    };
    const host = r.stack.host.identity.publicKey;
    const bundled = vi.spyOn(automationStore(r.stack.host), 'bundle');
    await r.send({
      cmd: 'put',
      approval: signGrant(r.mac.device, { grant, host, at: r.now() }),
      set: signSet(r.mac.device, { id: grant.id, version: versionOf(grant, sourceHashes(files)), host, at: r.now() }),
      files,
      keys: {},
      paused: false,
    });
    const list = await r.mac.request({ type: 'automation-list' }, ['automation-rows'], 5000);
    expect(list.prompts).toMatchObject([{ id: 'morning-notes', ready: false, missing: ['it is a command automation now'] }]);
    r.tick();
    r.pass(2 * HOUR);
    await until(() => bundled.mock.calls.some(([id]) => id === 'morning-notes'), 5000, 'the command fired');
    expect(r.ops()).toEqual([]);
  });
});

describe('one that keeps failing', () => {
  /** A five-minute schedule, its firing `n` times over. */
  const failing = async (behave: Behave) => {
    const r = await rig();
    r.behave = behave;
    await r.put(r.spec({ when: { kind: 'every', every: '5m' } }));
    const fire = async (after: number) => {
      const n = r.runsOf().length;
      r.pass(after);
      await recorded(r, n + 1);
      await until(() => state(r) === 'stopped', 5000, 'its machine stopped');
    };
    for (let i = 0; i < 3; i++) await fire(6 * MIN);
    const said = () => r.alerts().filter((a) => a.title === 'Morning notes did not run');
    return { r, fire, said, pushes: () => r.pushed.filter((kind) => kind === 'alert') };
  };

  it('is said once for one reason, and again a day later', async () => {
    const { r, fire, said, pushes } = await failing((stand, op) => stand.turn(op, 'failed'));
    expect(said()).toHaveLength(1);
    expect(pushes()).toHaveLength(1);
    // Every run is listed; only the telling is once.
    expect(r.runsOf().every((run) => !run.ok && run.alertId === said()[0]!.id)).toBe(true);
    await fire(25 * HOUR);
    expect(said()).toHaveLength(1);
    expect(pushes()).toHaveLength(2);
  });

  it('is one reason however the model puts it', async () => {
    let n = 0;
    const { said, pushes } = await failing((stand, op) => stand.turn(op, 'done', `the script is not here (try ${++n})`));
    expect(said()).toHaveLength(1);
    expect(pushes()).toHaveLength(1);
  });

  it('is not called stopped because the model wrote the word budget', async () => {
    const { r, said } = await failing((stand, op) => stand.turn(op, 'done', 'the budget file is missing'));
    expect(said()).toHaveLength(1);
    expect(r.alerts().filter((a) => a.kind === 'stopped')).toEqual([]);
    expect(r.runsOf()[0]!.alertId).toBe(said()[0]!.id);
  });
});

describe('one that fails once a day', () => {
  /** A run's end as the claims tell it, a failure for the same reason each time. */
  async function daily() {
    const r = await rig();
    const spec = r.spec({ when: { kind: 'every', every: '24h' } });
    let n = 0;
    const failed = (after: number, reason = 'the turn ended failed') => {
      r.clock.skew += after;
      onPromptRunEnded(r.stack.host, spec, { id: spec.id, run: `cloud-${++n}`, due: r.now(), by: 'cloud', outcome: 'failed', alert: false, missedByMac: false, reason });
    };
    return { failed, pushes: (kind: string) => r.pushed.filter((k) => k === kind).length };
  }

  it('is said again each day, also when it fails a little earlier than the day before', async () => {
    const { failed, pushes } = await daily();
    failed(0);
    failed(HOUR);
    expect(pushes('alert')).toBe(1);
    // Twenty-four hours after the first, less a few seconds.
    failed(23 * HOUR - 5000);
    expect(pushes('alert')).toBe(2);
    // The day the clocks go forward is an hour short.
    failed(23 * HOUR - 5000);
    expect(pushes('alert')).toBe(3);
  });

  it('says a spend limit again each day in the same way', async () => {
    const { failed, pushes } = await daily();
    failed(0, 'automations reached their $40.00 monthly budget');
    failed(24 * HOUR - 5000, 'automations reached their $40.00 monthly budget');
    expect(pushes('stopped')).toBe(2);
  });
});

describe('one run at a time', () => {
  it('refuses a second firing while one is going, and leaves the first alone', async () => {
    const r = await rig();
    r.behave = running;
    await r.put();
    r.pass(2 * HOUR);
    await sent(r, 1);
    await settle();
    await expect(promptRunsOf(r.stack.host)!.run({ id: 'morning-notes', due: r.now() }, 'cloud-other')).rejects.toThrow('a run of this automation is going');
    await settle();
    expect(r.ops()).toHaveLength(1);
    expect(state(r)).toBe('started');
    [...r.stands.values()][0]!.turn(r.ops()[0]!, 'done');
    await recorded(r, 1);
    expect(r.runsOf()[0]).toMatchObject({ ok: true });
  });

  it('gives a run of a schedule shorter than an hour a quarter of one', async () => {
    const r = await rig();
    r.behave = running;
    await r.put(r.spec({ when: { kind: 'every', every: '30m' } }));
    r.pass(31 * MIN);
    await sent(r, 1);
    await settle();
    r.pass(13 * MIN);
    await settle();
    expect(r.runsOf()).toEqual([]);
    // Stopped a minute short of the quarter hour, so the machine is stopped inside it.
    r.pass(1.5 * MIN);
    await recorded(r, 1);
    expect(errors(r)).toEqual(['it ran past the time a run may take']);
  });
});

describe('a run that is going', () => {
  it('is stopped by a phone’s pause', async () => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'failed');
    await r.put();
    r.pass(2 * HOUR);
    await until(() => r.alerts().length === 1 && state(r) === 'stopped', 8000, 'a first run to pause from');
    r.behave = running;
    r.pass(2 * HOUR);
    await sent(r, 2);
    await settle();
    await r.mac.request({ type: ALERT_MESSAGES.act, req: 'p', act: 'pause', alertId: r.alerts()[0]!.id }, [alertReplyType('p')], 5000);
    await recorded(r, 2);
    expect(r.runsOf()[0]).toMatchObject({ ok: false, error: 'paused' });
    await until(() => state(r) === 'stopped', 5000, 'its machine stopped');
  });

  it('is stopped by a changed approval', async () => {
    const r = await rig();
    r.behave = running;
    await r.put();
    r.pass(2 * HOUR);
    await sent(r, 1);
    await settle();
    await r.put(r.spec({ prompt: 'Something else, made up.' }));
    await recorded(r, 1);
    expect(r.runsOf()[0]).toMatchObject({ ok: false, error: 'its approval changed' });
    await until(() => state(r) === 'stopped', 5000, 'its machine stopped');
  });
});

describe('the workspace', () => {
  it('is replaced when the approval names another repository', async () => {
    const r = await rig();
    await r.put();
    r.pass(2 * HOUR);
    await until(() => r.runsOf().length === 1 && state(r) === 'stopped', 8000, 'a first run');
    const [first] = r.rows();
    await r.put(r.spec({ project: { projectId: 'proj_2', repo: 'example/gadgets', path: '/Users/alex/code/gadgets' } }));
    r.pass(2 * HOUR);
    await recorded(r, 2);
    const old = r.stack.host.machines.byWorkspace(first!.workspaceId)!;
    expect(Boolean(old.archiving) || old.state === 'archived').toBe(true);
    expect(r.rows().filter((row) => !row.archiving)).toMatchObject([{ repo: 'example/gadgets' }]);
  });

  it('is made once when the answer to its create is lost', async () => {
    const r = await rig();
    await r.put();
    const lost = vi.spyOn(r.pool.fly, 'createWorkspaceMachine').mockRejectedValue(new Error('the answer was lost'));
    r.pass(2 * HOUR);
    await until(() => lost.mock.calls.length > 0, 5000, 'the create asked');
    r.pass(59 * MIN);
    await recorded(r, 1);
    const [unconfirmed] = r.stack.host.machines.all();
    lost.mockRestore();
    r.pass(2 * HOUR);
    await recorded(r, 2);
    expect(r.runsOf()[0]).toMatchObject({ ok: true });
    expect(r.stack.host.machines.all().map((row) => row.createOpId)).toEqual([unconfirmed!.createOpId]);
  });

  it('is not woken for the next firing until an abandoned machine has stopped', async () => {
    const r = await rig();
    r.behave = running;
    await r.put();
    r.pass(2 * HOUR);
    await sent(r, 1);
    await settle();
    // Restarted, and unable to say until the claim ran out: the turn is stopped, not followed.
    await r.restart();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const stop = r.pool.pool.stop.bind(r.pool.pool);
    const held = vi.spyOn(r.pool.pool, 'stop').mockImplementationOnce(async (...args) => {
      await gate;
      return stop(...args);
    });
    r.pool.pool.ready = false;
    r.pass(61 * MIN);
    await recorded(r, 1);
    expect(held).toHaveBeenCalledTimes(1);
    r.pool.pool.ready = true;
    r.behave = (stand, op) => stand.turn(op, 'done');
    r.pass(2 * HOUR);
    await settle();
    expect(r.ops()).toHaveLength(1);
    expect(r.runsOf()).toHaveLength(1);
    release();
    await recorded(r, 2);
    expect(r.runsOf()[0]).toMatchObject({ ok: true });
  });
});

describe('a question in any other workspace', () => {
  it('is not pushed as an automation’s', async () => {
    const r = await rig();
    const made = await r.pool.pool.create('regular-1', { project: '/Users/alex/code/other', repo: 'example/other', branch: '', title: 'Other', harness: 'claude' });
    expect(made.state).toBe('applied');
    const machineId = r.stack.host.machines.all()[0]!.machineId!;
    await until(() => Boolean(r.stack.host.router.control(machineId)), 5000, 'its host connected');
    r.stands.get(machineId)!.event('ask', { chatId: 'chat-1', askId: 'q-1', header: 'Which list?', options: ['Open'] });
    await until(() => r.stack.host.journal.all().some((e) => e.kind === 'ask'), 5000, 'the question journaled');
    await settle();
    expect(r.pushed).not.toContain('ask');
  });
});
