/**
 * The trial run an approval needs before it arms, on a whole cloud host
 * (docs/system/cloud-automations-prompts.md). The workspace is a stand-in that
 * speaks the control channel. All data is made up.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { signSet } from '../automation/grant.js';
import { promptSpecHash, promptVersionOf } from '../automation/prompt-spec.js';
import { PROMPT_TRIAL_RUN_PREFIX, type HostPromptRow, type PromptAutomationSpec, type PromptTrial } from '../automation/prompt-types.js';
import { until } from '../testing/cloud-stack.js';
import { HOUR, madeFile, promptRig, type Behave, type PromptRig, type RigOptions } from '../testing/prompt-run-rig.js';
import { USES_NOTHING } from '../testing/run-uses-fixture.js';
import type { RunReturn } from '../workspace/run-folder-wire.js';
import { promptStore } from './host-prompt-automation-store.js';
import { trialHolds } from './host-prompt-automation-trial.js';
import { pushOf } from './host-push.js';
import { signInRejected, signInViews } from './host-sign-in.js';

let open: PromptRig | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

const ID = 'morning-notes';
const AT = '/Users/alex/code/widgets';
const SCRIPT = `${AT}/count.py`;
const SEEN = `${AT}/seen.json`;
const WITH_COMMAND = {
  ...USES_NOTHING,
  folder: AT,
  source: [SCRIPT],
  state: [SEEN],
  command: { command: `python3 ${SCRIPT}`, cwd: AT, timeoutMinutes: 5 },
};
const FILES = [madeFile(SCRIPT, 'source', 'print("one")\n'), madeFile(SEEN, 'state', '[1]')];

/** The agent says it took the found path, as `automation_trial_found` records. */
const tries: Behave = (stand, op) => stand.turn(op, 'done', undefined, { tried: true });

const rig = async (opts?: RigOptions) => {
  open = await promptRig(opts);
  open.behave = tries;
  return open;
};

const rowOf = async (r: PromptRig): Promise<HostPromptRow> => (await r.send({ cmd: 'prompt-seen', id: ID, version: 'unreadable' })).result as HostPromptRow;
const trialOf = (r: PromptRig): PromptTrial | undefined => promptStore(r.stack.host).trialRecord(ID)?.trial;
const trialCommand = (r: PromptRig, spec: PromptAutomationSpec) => ({
  cmd: 'prompt-trial',
  id: spec.id,
  specHash: promptSpecHash(spec),
  approvedAt: promptStore(r.stack.host).rows()[0]!.approvedAt,
});
/** Uploaded paused, as the Mac does, and its trial asked for. */
const ask = async (r: PromptRig, spec = r.spec(), files = spec.uses.command ? FILES : undefined) => {
  await r.put(spec, true, files ? { files } : {});
  return (await r.send(trialCommand(r, spec))).result as HostPromptRow;
};
/**
 * Waits as the host's own timer would, which this rig leaves out: a trial asked
 * for before the pool is ready goes on a later tick.
 */
const ticking = (r: PromptRig, check: () => boolean, what: string) => until(() => (r.tick(), check()), 8000, what);
const judged = async (r: PromptRig): Promise<PromptTrial> => {
  await ticking(r, () => trialOf(r) !== undefined && trialOf(r)!.state !== 'running', 'the trial judged');
  await until(() => r.rows().every((row) => row.state === 'stopped'), 8000, 'its machine stopped');
  return trialOf(r)!;
};
const started = (r: PromptRig, n = 1) => ticking(r, () => r.ops().length === n, `${n} runs sent`);
/** A run whose command printed this: `quiet`, it found nothing. */
const counted = (quiet: boolean) => (bundle: { run: string }): RunReturn => ({ v: 2, run: bundle.run, state: [madeFile(SEEN, 'state', '[2]')], command: { counted: true, quiet, attempts: [] }, missing: [] });

describe('asking for a trial run', () => {
  it('has none until it is asked for, and takes only the approval it holds', async () => {
    const r = await rig();
    const spec = r.spec();
    expect((await r.put(spec, true)).result).toMatchObject({ paused: true, trial: null });
    const command = trialCommand(r, spec);
    await expect(r.send({ ...command, approvedAt: command.approvedAt - 1 })).rejects.toThrow('that is not the approval your cloud holds');
    await expect(r.send({ ...command, specHash: 'A'.repeat(43) })).rejects.toThrow('that is not the approval your cloud holds');
    expect(r.ops()).toEqual([]);
    expect(trialOf(r)).toBeUndefined();
  });

  it('runs the approved prompt while paused, on the cheapest model, and keeps and says nothing', async () => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'running');
    const spec = r.spec();
    const upload = r.putCommand(spec, true);
    await r.send(upload);
    r.tick();
    expect(((await r.send(trialCommand(r, spec))).result as HostPromptRow).trial).toMatchObject({ state: 'running', specHash: promptSpecHash(spec), found: 'not-exercised', why: null });
    await started(r);
    const [op] = r.ops();
    expect(op!.payload).toMatchObject({ trial: true, title: `Trial run: ${spec.name}`, model: 'haiku', effort: null });
    expect(op!.payload.run.startsWith(PROMPT_TRIAL_RUN_PREFIX)).toBe(true);
    const stand = [...r.stands.values()][0]!;
    stand.ask(op!);
    await settle();
    // What the Mac sends while it waits, none of which ends the run.
    await r.send({ cmd: 'prompt-pause', id: ID, paused: true });
    await r.send({ cmd: 'prompt-seen', id: ID, version: 'unreadable' });
    // The same approval with a newer set of its files.
    const again = signSet(r.mac.device, { id: ID, version: promptVersionOf(spec, upload.files), host: r.stack.host.identity.publicKey, at: upload.approval.at + 1000 });
    expect((await r.send({ ...upload, set: again })).result).toMatchObject({ paused: true, trial: { state: 'running' } });
    await r.send(trialCommand(r, spec));
    r.tick();
    await settle();
    expect(r.rows()[0]!.state).toBe('started');
    expect(trialOf(r)).toMatchObject({ state: 'running' });

    stand.turn(op!, 'done', undefined, { tried: true });
    // The stand-in's question is left open, so its machine is left as it is.
    await until(() => trialOf(r)!.state !== 'running', 8000, 'the trial judged');
    expect(trialOf(r)).toMatchObject({ state: 'passed', found: 'exercised', why: null, report: { refused: [], missing: [], queries: { approved: 0, attempted: 0, answered: 0, refused: 0 } } });
    expect(r.ops()).toHaveLength(1);
    expect(r.runsOf()).toEqual([]);
    expect(r.alerts()).toEqual([]);
    expect(r.pushed).toEqual([]);
    expect((await rowOf(r)).paused).toBe(true);
  });

  it('says what ended a turn that failed, and keeps it out of the journal', async () => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'failed', undefined, undefined, 'API Error: 403 made up for this test');
    await ask(r);
    const trial = await judged(r);
    expect(trial.state).toBe('failed');
    expect(trial.why).toContain('the turn ended failed: API Error: 403 made up for this test');
    expect(JSON.stringify(r.stack.host.journal.all())).not.toContain('made up for this test');
  });

  it('is made once for an approval, and again for the next one', async () => {
    const r = await rig();
    const spec = r.spec();
    await ask(r, spec);
    await judged(r);
    await r.send(trialCommand(r, spec));
    await settle();
    expect(r.ops()).toHaveLength(1);

    const next = r.spec({ prompt: 'Summarize today’s commits.' });
    expect((await r.put(next, true)).result).toMatchObject({ trial: null });
    await r.send(trialCommand(r, next));
    await started(r, 2);
    expect(await judged(r)).toMatchObject({ state: 'passed', specHash: promptSpecHash(next) });
  });

  it('arms nothing by itself: the pause is the Mac’s to lift', async () => {
    const r = await rig();
    await ask(r);
    await judged(r);
    r.pass(2 * HOUR);
    await settle();
    expect(r.ops()).toHaveLength(1);
  });
});

describe('whether the found path was tried', () => {
  it('was, where the approved command printed a finding and the run acted on one; the state it wrote is not kept', async () => {
    const r = await rig();
    r.returns = counted(false);
    await ask(r, r.spec({ uses: WITH_COMMAND }));
    expect(await judged(r)).toMatchObject({ state: 'passed', found: 'exercised' });
    expect(promptStore(r.stack.host).stateSet(ID)?.files.map((f) => Buffer.from(f.bytes, 'base64url').toString())).toEqual(['[1]']);
  });

  it('was not, where the command found nothing, and says so', async () => {
    const r = await rig();
    r.returns = counted(true);
    await ask(r, r.spec({ uses: WITH_COMMAND }));
    const trial = await judged(r);
    expect(trial).toMatchObject({ state: 'passed', found: 'not-exercised' });
    expect(trial.why).toContain('the approved command found nothing, and it cannot be made to find something');
    expect(trial.why).toContain('only what the agent does then was tried');
  });

  it('was not, where the command printed something and the agent says it did not take it, and keeps the reason', async () => {
    const r = await rig();
    r.returns = counted(false);
    r.behave = (stand, op) => stand.turn(op, 'done', undefined, { tried: false, why: 'the output was a progress line' });
    await ask(r, r.spec({ uses: WITH_COMMAND }));
    const trial = await judged(r);
    expect(trial).toMatchObject({ state: 'passed', found: 'not-exercised' });
    expect(trial.why).toContain('the command printed something, but the run did not do what the job does with a finding; the output was a progress line');
  });

  it('was not, where the command printed something and the run says nothing of it', async () => {
    const r = await rig();
    r.returns = counted(false);
    r.behave = (stand, op) => stand.turn(op, 'done', undefined, {});
    await ask(r, r.spec({ uses: WITH_COMMAND }));
    expect(await judged(r)).toMatchObject({ found: 'not-exercised' });
  });

  it('was not, where the agent did not take it, and says why', async () => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'done', undefined, { why: 'nothing to make one up from' });
    await ask(r);
    expect(await judged(r)).toMatchObject({ state: 'passed', found: 'not-exercised', why: 'nothing to make one up from' });
  });

  it('reports what the run did not find, and that it asked for the person', async () => {
    const r = await rig();
    r.returns = (bundle) => ({ ...counted(false)(bundle), missing: ['/Users/alex/notes.txt'] });
    r.behave = (stand, op) => stand.turn(op, 'done', undefined, { tried: true, asked: true });
    await ask(r, r.spec({ uses: WITH_COMMAND }));
    const trial = await judged(r);
    expect(trial).toMatchObject({ state: 'passed', report: { missing: ['/Users/alex/notes.txt'] } });
    expect(trial.why).toContain('it did not find /Users/alex/notes.txt');
    expect(trial.why).toContain('it asked for you');
  });
});

describe('what a trial run was refused', () => {
  it('is reported and said, from the host’s own record of that workspace', async () => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'running');
    await ask(r);
    await started(r);
    const workspaceId = r.rows()[0]!.workspaceId;
    r.stack.host.audit('github-refused', { workspace: workspaceId, method: 'POST', path: '/repos/example/widgets/issues', reason: 'a trial run only reads GitHub' });
    r.stack.host.audit('github-refused', { workspace: 'another', method: 'POST', path: '/repos/example/other/issues', reason: 'not this run’s' });
    [...r.stands.values()][0]!.turn(r.ops()[0]!, 'done', undefined, { tried: true });
    const trial = await judged(r);
    expect(trial).toMatchObject({ state: 'passed', report: { refused: ['GitHub POST /repos/example/widgets/issues: a trial run only reads GitHub'] } });
    expect(trial.why).toBe('it was refused: GitHub POST /repos/example/widgets/issues: a trial run only reads GitHub');
  });
});

describe('the approved command, which a trial runs for real', () => {
  const RAN = 'your command ran once, as a real run would';
  const left = (command: RunReturn['command']) => (bundle: { run: string }): RunReturn => ({ v: 2, run: bundle.run, state: [], command, missing: [] });

  it('is said in why and in the report, passed or failed', async () => {
    const r = await rig();
    r.returns = counted(false);
    await ask(r, r.spec({ uses: WITH_COMMAND }));
    expect(await judged(r)).toMatchObject({ state: 'passed', why: RAN, report: { command: RAN } });

    r.behave = (stand, op) => stand.turn(op, 'done', 'x'.repeat(900));
    const next = r.spec({ uses: WITH_COMMAND, prompt: 'Count again.' });
    await ask(r, next);
    await ticking(r, () => trialOf(r)?.specHash === promptSpecHash(next) && trialOf(r)!.state === 'failed', 'the second judged');
    // However long the rest, what ran is not cut off.
    expect(trialOf(r)!.why!.endsWith(`; ${RAN}`)).toBe(true);
    expect(trialOf(r)!.why!.length).toBeLessThanOrEqual(600);
  });

  it('says how many times it ran, and that it may have where nothing says', async () => {
    const r = await rig();
    const attempt = { status: 'failure' as const, output: 'no' };
    r.returns = left({ counted: true, quiet: true, attempts: [attempt, { status: 'success' as const, output: 'OK' }] });
    await ask(r, r.spec({ uses: WITH_COMMAND }));
    expect((await judged(r)).report!.command).toBe('your command ran 2 times, as a real run would');
  });

  it('is not spoken of for a job without one', async () => {
    const r = await rig();
    await ask(r);
    expect((await judged(r)).report!.command).toBeNull();
  });
});

describe('a trial run’s record', () => {
  it('holds the refusals heard as they happened, one past the audit budget included, and never reads the log back', async () => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'running');
    await ask(r);
    await started(r);
    const read = vi.spyOn(r.stack.host.store, 'audit');
    const workspaceId = r.rows()[0]!.workspaceId;
    const refuse = (workspace: string, path: string) =>
      r.stack.host.router.refusals.record('one-machine', 'github-refused', { workspace, method: 'POST', path, reason: 'no' }, { write: true, target: path });
    for (let i = 0; i < 300; i++) refuse('another', `/elsewhere/${i}`);
    refuse(workspaceId, '/past-the-budget');
    [...r.stands.values()][0]!.turn(r.ops()[0]!, 'done', undefined, { tried: true });
    expect((await judged(r)).report!.refused).toEqual(['GitHub POST /past-the-budget: no']);
    expect(read).not.toHaveBeenCalled();
    // Nothing goes on being heard once it is judged.
    expect(r.stack.host.store.heard.size).toBe(0);
  });

  it('is not taken back by a workspace whose create answers after its approval changed', async () => {
    const r = await rig();
    const pool = r.pool.pool;
    const create = pool.create.bind(pool);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let holding = false;
    // The first trial's create is made, and its answer comes late.
    pool.create = async (...args) => {
      const first = !holding;
      holding = true;
      const made = await create(...args);
      if (first) await held;
      return made;
    };
    await ask(r);
    await ticking(r, () => holding, 'the create in flight');

    // Approved again for a sealed network, which takes a workspace of its own.
    const next = r.spec({ uses: { ...r.spec().uses, network: { mode: 'sealed', hosts: ['example.com'] } } });
    await ask(r, next);
    expect(await judged(r)).toMatchObject({ state: 'passed', specHash: promptSpecHash(next) });
    release();
    await settle();
    r.tick();
    await settle();
    expect(trialOf(r)).toMatchObject({ state: 'passed', specHash: promptSpecHash(next) });
    expect(r.rows().filter((row) => trialHolds(r.stack.host, row.workspaceId))).toEqual([]);
    expect(r.stack.host.store.heard.size).toBe(0);
  });
});

describe('a sign-in refused during a trial run', () => {
  it('fails the trial and says to sign in, and pushes nothing', async () => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'running');
    await ask(r);
    await started(r);
    const card = vi.spyOn(pushOf(r.stack.host), 'card');
    const [row] = r.rows();
    const stand = [...r.stands.values()][0]!;
    const launch = await stand.launchEnv();
    signInRejected(r.stack.host, { machineId: row!.machineId!, workspaceId: row!.workspaceId, project: row!.project, address: null }, launch.launchId);
    expect(signInViews(r.stack.host.store.vault().items, new Set()).find((v) => v.service === 'claude')!.state).toBe('rejected');
    // A launch after it is withheld, and asks for nothing either.
    await expect(stand.launchEnv()).rejects.toThrow();
    stand.turn(r.ops()[0]!, 'failed');
    const trial = await judged(r);
    expect(trial.state).toBe('failed');
    expect(trial.why).toContain('sign in to Claude for your cloud');
    expect(card).not.toHaveBeenCalled();
    expect(r.pushed).toEqual([]);
  });
});

describe('a trial run that does not pass', () => {
  it('fails a turn that could not do the job', async () => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'done', 'the database could not be reached');
    await ask(r);
    const trial = await judged(r);
    expect(trial.state).toBe('failed');
    expect(trial.why).toContain('the database could not be reached');
    expect(r.alerts()).toEqual([]);
    expect(r.runsOf()).toEqual([]);
  });

  it('fails a command that did not succeed', async () => {
    const r = await rig();
    r.returns = (bundle) => ({ v: 2, run: bundle.run, state: [], command: { counted: false, quiet: false, attempts: [] }, missing: [] });
    await ask(r, r.spec({ uses: WITH_COMMAND }));
    expect(await judged(r)).toMatchObject({ state: 'failed', found: 'not-exercised' });
    expect(trialOf(r)!.why).toContain('its command did not succeed');
  });

  it('fails in a workspace that does not know a trial from a run', async () => {
    const r = await rig();
    // An older workspace leaves the mark off the end of the turn.
    r.behave = (stand, op) => stand.event('turn', { chatId: op.payload.chatId, turnId: 't_old', state: 'done', promptRun: { run: op.payload.run } });
    await ask(r);
    expect(await judged(r)).toMatchObject({ state: 'failed', why: expect.stringContaining('upgrade your cloud') });
  });

  it('fails without the agent’s sign-in, and pushes nothing for it', async () => {
    const r = await rig();
    const spec = r.spec({ agent: 'codex' });
    await r.put(spec, true);
    const vault = r.stack.host.store.vault();
    r.stack.host.store.saveVault({ ...vault, items: vault.items.filter((i) => i.kind !== 'sign-in') });
    await r.send(trialCommand(r, spec));
    expect(await judged(r)).toMatchObject({ state: 'failed', why: expect.stringMatching(/^sign in to /) });
    expect(r.ops()).toEqual([]);
    expect(r.pushed).toEqual([]);
  });

  it('is stopped by a change of approval, which starts with no result', async () => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'running');
    await ask(r);
    await started(r);
    expect((await r.put(r.spec({ prompt: 'Something else.' }), true)).result).toMatchObject({ trial: null });
    await until(() => r.rows()[0]!.state === 'stopped', 8000, 'its machine stopped');
    await settle();
    expect(trialOf(r)).toBeUndefined();
    expect(r.alerts()).toEqual([]);
  });

  it('goes away with the automation', async () => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'running');
    await ask(r);
    await started(r);
    await r.send({ cmd: 'prompt-remove', id: ID, at: r.now() });
    await until(() => promptStore(r.stack.host).rows().length === 0 && r.rows().every((row) => row.state !== 'started'), 8000, 'removed');
    await settle();
    expect(promptStore(r.stack.host).trialRecord(ID)).toBeNull();
  });
});

describe('a host restart during a trial run', () => {
  it('stops that machine and makes the trial once more, then gives up', async () => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'running');
    await ask(r);
    await started(r);
    const first = r.ops()[0]!.payload.run;

    const [{ workspaceId } = { workspaceId: '' }] = r.rows();
    expect(trialHolds(r.stack.host, workspaceId)).toBe(true);
    await r.restart();
    // Before the new process has touched it, the old trial's machine still writes nothing.
    expect(trialHolds(r.stack.host, workspaceId)).toBe(true);
    await started(r, 2);
    expect(r.ops()[1]!.payload.run).not.toBe(first);
    expect(trialOf(r)).toMatchObject({ state: 'running' });

    await r.restart();
    expect(await judged(r)).toMatchObject({ state: 'failed', why: 'your cloud host restarted during the trial run' });
    expect(trialHolds(r.stack.host, workspaceId)).toBe(false);
    expect(r.ops()).toHaveLength(2);
    expect(r.alerts()).toEqual([]);
  });

  it('keeps a machine it stopped as stopped, when its hello or ready was already on the way', async () => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'running');
    await ask(r);
    await started(r);
    const [row] = r.rows();
    const stand = [...r.stands.values()][0]!;
    const conn = r.stack.host.router.control(row!.machineId!)!;
    // Written by the machine before the host closes, read after.
    (stand as unknown as { channel: { send(message: unknown): void } }).channel.send({ type: 'ready' });
    conn.close('stopping');
    r.stack.host.machines.update(row!.workspaceId, { state: 'stopped' });
    await settle();
    expect(r.rows()[0]!.state).toBe('stopped');
  });
});
