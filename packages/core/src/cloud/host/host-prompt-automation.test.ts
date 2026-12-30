import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatScheduledPrompt } from '../../orchestrator/schedule-runner.js';
import { ALERT_MESSAGES, alertReplyType } from '../automation/alert-wire.js';
import { PROMPT_RUN_PRINCIPAL } from '../workspace/prompt-run-wire.js';
import { opFingerprint } from '../op-envelope.js';
import { until } from '../testing/cloud-stack.js';
import { finishes, HOUR, MIN, promptRig, type PromptRig, type RigOptions } from '../testing/prompt-run-rig.js';
import { takeoverLimits } from './machine-registry.js';
import { promptRunsOf, PromptRuns, STILL_WAITING } from './host-prompt-automation-run.js';
import { promptStore } from './host-prompt-automation-store.js';

/** A switched-on prompt automation fires in the cloud (docs/system/cloud-automations-prompts.md). */

let open: PromptRig | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

const rig = async (opts?: RigOptions) => (open = await promptRig(opts));
/** Long enough for work that should not happen to have happened. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

describe('with the Mac off', () => {
  it('fires once when due, in its own workspace, with exactly what was approved', async () => {
    const r = await rig();
    const spec = r.spec();
    expect((await r.put(spec)).result).toMatchObject({ id: spec.id, ready: true, missing: [] });
    r.pass(30 * MIN);
    await settle();
    expect(r.ops()).toEqual([]);

    r.pass(91 * MIN);
    await until(() => r.runsOf().length === 1, 5000, 'the run recorded');
    const [op] = r.ops();
    expect(op).toMatchObject({ kind: 'prompt-run', principal: PROMPT_RUN_PRINCIPAL });
    expect(op!.payload).toMatchObject({ title: spec.name, text: formatScheduledPrompt(spec.name, spec.prompt), attachments: spec.attachments, effort: 'high', planMode: false, reset: true });
    expect(op!.fp).toBe(opFingerprint(op!));
    expect(r.runsOf()[0]).toMatchObject({ ok: true, error: null });
    const [row] = r.rows();
    expect(row).toMatchObject({ kind: 'automation', repo: 'example/widgets', promptAutomation: { id: spec.id, macPath: '/Users/alex/code/widgets' }, askedBy: 'person' });
    expect(takeoverLimits(row)).toBe(true);
    await until(() => r.rows()[0]!.state === 'stopped', 5000, 'the machine stopped after its run');
    expect(r.alerts()).toEqual([]);

    // The same occurrence is never fired again, however often the clock looks.
    for (let i = 0; i < 5; i++) r.tick();
    r.pass(30 * MIN);
    await settle();
    expect(r.ops()).toHaveLength(1);
  });

  it('keeps one workspace and starts a new chat each time', async () => {
    const r = await rig();
    await r.put();
    r.pass(2 * HOUR);
    await until(() => r.runsOf().length === 1 && r.rows()[0]?.state === 'stopped', 5000, 'first run');
    r.pass(2 * HOUR);
    await until(() => r.runsOf().length === 2, 5000, 'second run');
    expect(r.rows()).toHaveLength(1);
    const chats = r.ops().map((op) => op.payload.chatId);
    expect(new Set(chats).size).toBe(2);
    expect(r.runsOf().every((run) => run.ok)).toBe(true);
  });

  it('runs one with no project as an orchestration machine', async () => {
    const r = await rig();
    await r.put(r.spec({ project: null }));
    r.pass(2 * HOUR);
    await until(() => r.runsOf().length === 1, 5000, 'the run');
    expect(r.rows()[0]).toMatchObject({ kind: 'orchestration', repo: '' });
    expect(takeoverLimits(r.rows()[0])).toBe(true);
  });

  it('never fires one that is paused, or that was switched off', async () => {
    const r = await rig();
    await r.put(r.spec({ id: 'paused-one' }), true);
    await r.put(r.spec({ id: 'removed-one' }));
    await r.send({ cmd: 'prompt-remove', id: 'removed-one', at: r.now() + 1 });
    r.tick();
    r.pass(5 * HOUR);
    await settle();
    expect(r.ops()).toEqual([]);
    expect(r.rows()).toEqual([]);
  });

  it('does not fire what it cannot do yet, and says why', async () => {
    const r = await rig();
    const reply = await r.put(r.spec({ chatId: 'chat-1' }));
    expect(reply.result).toMatchObject({ ready: false, missing: ['continuing one chat does not work in your cloud yet'] });
    r.pass(5 * HOUR);
    await settle();
    expect(r.ops()).toEqual([]);
  });
});

describe('the Mac and the claim', () => {
  it('leaves an occurrence the Mac claims to the Mac', async () => {
    const r = await rig();
    await r.put();
    r.pass(2 * HOUR - 2 * MIN);
    let seq = 0;
    const say = (message: Record<string, unknown>) => ({ boot: 'b', seq: ++seq, prompts: true, ...message });
    r.lead().hear(say({ type: 'automation-beat', runs: [] }));
    r.clock.skew += 3 * MIN;
    const due = r.now();
    const run = { run: 'mac-1', id: 'morning-notes', due, ago: 0 };
    expect(r.lead().claim(say({ type: 'automation-claim', ...run }))?.claim).toEqual({ granted: true });
    r.lead().hear(say({ type: 'automation-beat', runs: [{ ...run, end: 'counted' }] }));
    r.pass(10 * MIN);
    await settle();
    expect(r.ops()).toEqual([]);
  });

  it('sends a run whose answer was lost again under the same id, and runs it once', async () => {
    const r = await rig();
    r.swallow = 1;
    await r.put();
    r.pass(2 * HOUR);
    await until(() => r.runsOf().length === 1, 8000, 'the run');
    const ops = r.ops();
    expect(ops.length).toBe(2);
    expect(ops[1]).toEqual(ops[0]);
    expect(r.runsOf()[0]!.ok).toBe(true);
  });

  it('starts no second run while one is going', async () => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'running');
    await r.put(r.spec({ when: { kind: 'every', every: '5m' } }));
    r.pass(6 * MIN);
    await until(() => r.ops().length === 1, 5000, 'the first run');
    for (let i = 0; i < 4; i++) r.pass(6 * MIN);
    await settle();
    expect(r.ops()).toHaveLength(1);
    expect(r.runsOf()).toEqual([]);
  });
});

/** The host restarted: a fresh runner, which knows only what was written down. */
describe('a host restart during a run', () => {
  const afterRestart = (r: PromptRig) => new PromptRuns(r.stack.host, r.runner, { retryMs: 30 });
  const fired = async (behave: PromptRig['behave']) => {
    const r = await rig();
    r.behave = behave;
    await r.put();
    r.pass(2 * HOUR);
    await until(() => r.ops().length === 1, 5000, 'the run');
    await settle();
    return r;
  };
  const occurrence = { id: 'morning-notes', due: 0 };
  /** What a host that stopped before the run's end was told leaves written down. */
  const asLeft = (r: PromptRig, run: string) => promptStore(r.stack.host).setRunNote('morning-notes', { run, deadline: r.now() + HOUR, workspaceId: r.rows()[0]!.workspaceId });

  it('sends the same operation again and waits for its turn', async () => {
    const r = await fired((stand, op) => stand.turn(op, 'running'));
    const [op] = r.ops();
    const resumed = afterRestart(r).resume(occurrence, op!.payload.run);
    await until(() => r.ops().length === 2, 5000, 'sent again');
    // What a receipt is matched on; only the time it was sent differs.
    expect(r.ops()[1]).toMatchObject({ opId: op!.opId, fp: op!.fp, payload: op!.payload });
    [...r.stands.values()][0]!.turn(op!, 'done');
    await expect(resumed).resolves.toBeUndefined();
  });

  it('takes the end of a turn that finished meanwhile from the journal', async () => {
    const r = await fired((stand, op) => stand.turn(op, 'done', 'the script it names is not here'));
    await until(() => r.runsOf().length === 1, 5000, 'the run recorded');
    const { run } = r.ops()[0]!.payload;
    asLeft(r, run);
    await expect(afterRestart(r).resume(occurrence, run)).rejects.toThrow('it could not do its work');
    expect(r.ops()).toHaveLength(1);
  });

  it('starts one that never reached a workspace, and refuses one it has no record of', async () => {
    const r = await rig();
    await r.put();
    const run = 'cloud-made-up';
    await expect(afterRestart(r).resume(occurrence, run)).rejects.toThrow('restarted before the run started');
    promptStore(r.stack.host).setRunNote('morning-notes', { run, deadline: r.now() + HOUR, workspaceId: null });
    await afterRestart(r).resume(occurrence, run);
    expect(r.ops().map((op) => op.payload.run)).toEqual([run]);
  });

  it('cannot say yet while the workspaces are not ready, and leaves the claim', async () => {
    const r = await fired((stand, op) => stand.turn(op, 'running'));
    const { run } = r.ops()[0]!.payload;
    r.pool.pool.ready = false;
    expect(() => afterRestart(r).resume(occurrence, run)).toThrow('cannot say yet');
    expect(r.ops()).toHaveLength(1);
  });

  it('stops the turn of a run whose claim ended before it was followed', async () => {
    const r = await fired((stand, op) => stand.turn(op, 'running'));
    const { run } = r.ops()[0]!.payload;
    afterRestart(r).ended({ id: 'morning-notes', run, due: 0, by: 'cloud', outcome: 'failed', alert: false, missedByMac: false });
    await until(() => r.rows()[0]!.state === 'stopped', 5000, 'stopped');
    expect(promptStore(r.stack.host).runNote('morning-notes')).toBeNull();
  });

  it('stops one that was paused since', async () => {
    const r = await fired((stand, op) => stand.turn(op, 'running'));
    const { run } = r.ops()[0]!.payload;
    await r.send({ cmd: 'prompt-pause', id: 'morning-notes', paused: true });
    await until(() => r.rows()[0]!.state === 'stopped' && r.runsOf().length === 1, 5000, 'stopped');
    asLeft(r, run);
    await expect(afterRestart(r).resume(occurrence, run)).rejects.toThrow('paused');
    expect(r.ops()).toHaveLength(1);
  });
});

describe('a run that does not count', () => {
  it('is said at once, with why', async () => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'done', 'the script it names is not here');
    await r.put();
    r.pass(2 * HOUR);
    await until(() => r.runsOf().length === 1, 5000, 'the run');
    expect(r.runsOf()[0]).toMatchObject({ ok: false, error: 'the script it names is not here' });
    expect(r.alerts()).toMatchObject([{ kind: 'alert', title: 'Morning notes did not run' }]);
    expect(r.pushed).toContain('alert');
    // A model's words stay out of the plaintext journal.
    expect(JSON.stringify(r.stack.host.journal.all())).not.toContain('the script it names');
  });

  it('is stopped at its time limit', async () => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'running');
    await r.put();
    r.pass(2 * HOUR);
    await until(() => r.ops().length === 1, 5000, 'the run');
    await settle();
    r.pass(59 * MIN);
    await until(() => r.runsOf().length === 1 && r.rows()[0]!.state === 'stopped', 5000, 'stopped');
    expect(r.runsOf()[0]).toMatchObject({ ok: false, error: 'it ran past the time a run may take' });
    expect(r.alerts().map((a) => a.kind)).toEqual(['alert']);
  });

  it('pushes a question, and at the limit leaves it to be answered without calling it a failure', async () => {
    const r = await rig();
    r.behave = (stand, op) => {
      stand.turn(op, 'running');
      stand.ask(op);
    };
    await r.put();
    r.pass(2 * HOUR);
    await until(() => r.pushed.includes('ask'), 5000, 'the question pushed');
    r.pass(59 * MIN);
    await until(() => r.runsOf().length === 1, 5000, 'the run recorded');
    expect(r.runsOf()[0]).toMatchObject({ ok: false, error: STILL_WAITING });
    expect(r.alerts()).toEqual([]);
    expect(r.pushed.filter((kind) => kind === 'ask')).toHaveLength(1);
    await settle();
    expect(r.rows()[0]!.state).toBe('started');
  });

  it('waits for a sign-in the host does not have', async () => {
    const r = await rig();
    await r.put(r.spec({ agent: 'codex' }));
    const vault = r.stack.host.store.vault();
    r.stack.host.store.saveVault({ ...vault, items: vault.items.filter((i) => i.kind !== 'sign-in') });
    r.pass(2 * HOUR);
    await until(() => r.runsOf().length === 1, 5000, 'the run recorded');
    expect(r.runsOf()[0]!.error).toMatch(/^sign in to /);
    expect(r.rows()).toEqual([]);
  });
});

describe('the automations’ own money and room', () => {
  /** Twenty-five dollars of CPU on a command automation's Sprite, at list price. */
  const spent = { sprite: 'test-ws-a-other', cpuSec: (25 / 0.0385) * 3600, memoryByteSec: 0, hotStorageByteSec: 0, writeRequests: 0, lastRecordedAt: null };
  const regular = (r: PromptRig, opId = 'regular-1') => r.pool.pool.create(opId, { project: '/Users/alex/code/other', repo: 'example/other', branch: '', title: 'Other', harness: 'claude' });

  it('starts nothing once the month’s budget is spent', async () => {
    const r = await rig();
    r.usage.rows = [spent];
    await r.put();
    r.pass(2 * HOUR);
    await until(() => r.runsOf().length === 1, 5000, 'the run recorded');
    expect(r.runsOf()[0]!.error).toMatch(/budget/);
    expect(r.rows()).toEqual([]);
    expect(r.alerts().map((a) => a.kind)).toEqual(['stopped']);
  });

  it('starts nothing while the spend cannot be read', async () => {
    const r = await rig();
    r.usage.fails = true;
    await r.put();
    r.pass(2 * HOUR);
    await until(() => r.runsOf().length === 1, 5000, 'the run recorded');
    expect(r.rows()).toEqual([]);
  });

  it('stops its own machines at its budget and leaves the workspaces running', async () => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'running');
    await regular(r);
    await r.put();
    r.pass(2 * HOUR);
    await until(() => r.ops().length === 1, 5000, 'the run');
    r.usage.rows = [spent];
    r.pass(2 * MIN);
    await until(() => r.runsOf().length === 1, 5000, 'the run ended');
    expect(r.runsOf()[0]!.error).toMatch(/automation budget reached/);
    const [other, run] = [r.rows().find((x) => !x.promptAutomation)!, r.rows().find((x) => x.promptAutomation)!];
    await until(() => r.stack.host.machines.byWorkspace(run.workspaceId)!.state === 'stopped', 5000, 'its machine stopped');
    expect(r.stack.host.machines.byWorkspace(other.workspaceId)!.state).not.toBe('stopped');
    expect(r.pool.pool.mayRenewLease(run.machineId!)).toBe(false);
    expect(await r.pool.pool.wake(run.workspaceId)).toBe(false);
  });

  it('keeps going through the workspaces’ budget stop', async () => {
    const r = await rig({ limits: { maxMachineHours: 0.5 } });
    r.behave = (stand, op) => stand.turn(op, 'running');
    await regular(r);
    await r.put();
    r.pass(2 * HOUR);
    await until(() => r.ops().length === 1, 5000, 'the run');
    const run = r.rows().find((x) => x.promptAutomation)!;
    const other = r.rows().find((x) => !x.promptAutomation)!;
    await r.pool.pool.meter();
    expect(r.pool.pool.budgetStopped).not.toBeNull();
    expect(r.stack.host.machines.byWorkspace(other.workspaceId)!.state).toBe('stopped');
    expect(r.stack.host.machines.byWorkspace(run.workspaceId)!.state).toBe('started');
    expect(r.pool.pool.mayRenewLease(run.machineId!)).toBe(true);
    // Its hours are the automations', not the workspaces'.
    expect(r.pool.pool.hoursThisMonth()).toBeLessThan(2.5);
  });

  it('neither takes a workspace’s place nor waits for one', async () => {
    const r = await rig({ limits: { maxRunning: 1, maxMachines: 1 } });
    expect((await regular(r)).state).toBe('applied');
    r.behave = finishes;
    await r.put();
    r.pass(2 * HOUR);
    await until(() => r.runsOf().length === 1, 5000, 'the run');
    expect(r.runsOf()[0]!.ok).toBe(true);
    expect(r.rows()).toHaveLength(2);
  });
});

describe('stopping and deleting reach the run', () => {
  const running = async (opts?: RigOptions) => {
    const r = await rig(opts);
    r.behave = (stand, op) => stand.turn(op, 'running');
    await r.put();
    r.pass(2 * HOUR);
    await until(() => r.ops().length === 1, 5000, 'the run');
    return r;
  };

  it('Lock stops its machine', async () => {
    const r = await running();
    const { lockNow } = await import('./host-effects.js');
    lockNow(r.stack.host);
    await until(() => r.pool.fly.apps.get(r.pool.app)!.machines.every((m) => m.state === 'stopped'), 5000, 'machine stopped');
  });

  it('a pause from the Mac ends it and stops the machine, keeping the workspace', async () => {
    const r = await running();
    await r.send({ cmd: 'prompt-pause', id: 'morning-notes', paused: true });
    await until(() => r.runsOf().length === 1 && r.rows()[0]!.state === 'stopped', 5000, 'stopped');
    expect(r.runsOf()[0]).toMatchObject({ ok: false, error: 'paused' });
    expect(r.alerts()).toEqual([]);
    r.pass(5 * HOUR);
    await settle();
    expect(r.ops()).toHaveLength(1);
  });

  it('a delete ends it, and archives the workspace so a Mac keeps its chats', async () => {
    const r = await running();
    // Its end still goes to the prompt side, not to the command automations'.
    const ended = vi.spyOn(promptRunsOf(r.stack.host)!, 'ended');
    await r.send({ cmd: 'prompt-remove', id: 'morning-notes', at: r.now() + 1 });
    await until(() => Boolean(r.rows()[0]?.archiving), 5000, 'archiving');
    await until(() => ended.mock.calls.length === 1, 5000, 'the end told');
    expect(promptRunsOf(r.stack.host)!.holds('morning-notes')).toBe(false);
    expect((await r.send({ cmd: 'prompt-remove', id: 'morning-notes', at: r.now() + 2 })).result).toBeNull();
  });
});

describe('uploads', () => {
  it('lists what it holds beside the command automations', async () => {
    const r = await rig();
    await r.put();
    const list = await r.mac.request({ type: 'automation-list' }, ['automation-rows'], 5000);
    expect(list.prompts).toMatchObject([{ id: 'morning-notes', ready: true, paused: false }]);
    expect(list.newest).toBeGreaterThan(0);
  });

  it('refuses an approval older than one it has seen, after a delete too', async () => {
    const r = await rig();
    const { signPromptSpec } = await import('../automation/prompt-spec.js');
    const at = r.now();
    const approval = signPromptSpec(r.mac.device, { spec: r.spec(), host: r.stack.host.identity.publicKey, at });
    await r.send({ cmd: 'prompt-put', approval, paused: false });
    await r.send({ cmd: 'prompt-remove', id: 'morning-notes', at });
    await expect(r.send({ cmd: 'prompt-put', approval, paused: false })).rejects.toThrow();
  });

  it('takes none where the host does not list prompt automations', async () => {
    const r = await rig({ lists: ['automations'] });
    await expect(r.put()).rejects.toThrow(/prompt automations/);
    const list = await r.mac.request({ type: 'automation-list' }, ['automation-rows'], 5000);
    expect(list.prompts).toBeUndefined();
  });
});

describe('what the devices are told', () => {
  it('lists it as running with its last run, and a pause from an alert stops the next one', async () => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'failed');
    await r.put();
    r.pass(2 * HOUR);
    await until(() => r.alerts().length === 1, 5000, 'the alert');
    const list = () => r.mac.request({ type: ALERT_MESSAGES.list, req: 'l' }, [alertReplyType('l')], 5000);
    const before = await list();
    expect(before.running).toEqual(['morning-notes']);
    expect(before.states).toMatchObject([{ automationId: 'morning-notes', test: 'none', version: null, last: { ok: false, error: 'the turn ended failed' } }]);
    expect(before.runs).toMatchObject([{ automationId: 'morning-notes', ok: false }]);

    const paused = await r.mac.request({ type: ALERT_MESSAGES.act, req: 'p', act: 'pause', alertId: r.alerts()[0]!.id }, [alertReplyType('p')], 5000);
    expect(paused.ok).toBe(true);
    expect((await list()).paused).toEqual(['morning-notes']);
    r.pass(5 * HOUR);
    await settle();
    expect(r.ops()).toHaveLength(1);
    // The Mac saying it is on does not undo a phone's pause; turning it off and on there does.
    await r.send({ cmd: 'prompt-pause', id: 'morning-notes', paused: false });
    expect((await list()).paused).toEqual(['morning-notes']);
    await r.send({ cmd: 'prompt-pause', id: 'morning-notes', paused: true });
    await r.send({ cmd: 'prompt-pause', id: 'morning-notes', paused: false });
    expect((await list()).running).toEqual(['morning-notes']);
  });
});
