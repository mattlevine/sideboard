import { afterEach, describe, expect, it } from 'vitest';
import { ALERT_MESSAGES, alertReplyType } from '../automation/alert-wire.js';
import { promptSpecHash } from '../automation/prompt-spec.js';
import { UNAPPROVED_VERSION } from '../automation/upload-wire.js';
import { until } from '../testing/cloud-stack.js';
import { HOUR, MIN, promptRig, type PromptRig } from '../testing/prompt-run-rig.js';
import { USES_NOTHING } from '../testing/run-uses-fixture.js';
import { RESPONSE_CHAT_PREFIX } from '../workspace/prompt-run-wire.js';
import type { RunCommandRecord, RunReturn } from '../workspace/run-folder-wire.js';
import { alertsOf, COMMAND_FAILED } from './host-automation-alerts.js';
import { promptStore } from './host-prompt-automation-store.js';

/** A cloud run tells the owner what it found, and silence is noticed (docs/system/cloud-automations-alerts.md). */

let open: PromptRig | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

const rig = async () => (open = await promptRig());
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
const recorded = (r: PromptRig, n: number) => until(() => r.runsOf().length === n, 8000, `${n} runs recorded`);
const sent = (r: PromptRig, n: number) => until(() => r.ops().length === n, 8000, `${n} operations sent`);
const rested = (r: PromptRig) => until(() => r.rows()[0]?.state === 'stopped', 8000, 'the machine stopped');
/** Every alert of a finding or a failure, with its text. */
const told = (r: PromptRig) => r.alerts().map((a) => ({ kind: a.kind, title: a.title, text: alertsOf(r.stack.host).store.alert(a.id)!.text }));
const pushes = (r: PromptRig, kind: string) => r.pushed.filter((k) => k === kind).length;

const POSTS = { ...USES_NOTHING, postsTo: { chatId: 'chat-1', title: 'Stock room', agent: 'claude' as const, model: null } };
const SCRIPT = '/Users/alex/code/widgets/check.py';
const CHECKS = { ...USES_NOTHING, source: [SCRIPT], command: { command: `python3 ${SCRIPT}`, cwd: '/Users/alex/code/widgets', timeoutMinutes: 5 } };

const printed = (output: string, over: Partial<RunCommandRecord> = {}): RunCommandRecord => ({ attempts: [{ status: 'exit 0', output }], quiet: false, counted: true, ...over });
/** What a machine says a run left. */
const leaves = (r: PromptRig, over: Partial<RunReturn>) => {
  r.returns = (bundle) => ({ v: 2, run: bundle.run, state: [], command: null, missing: [], ...over });
};
const fire = async (r: PromptRig, n: number) => {
  r.pass(2 * HOUR);
  await recorded(r, n);
  await rested(r);
};

describe('a post to a chat the cloud does not have', () => {
  it('goes to one chat that says so, made once and used again', async () => {
    const r = await rig();
    await r.put(r.spec({ uses: POSTS }));
    leaves(r, { posted: 'Two widgets are out of stock.' });
    await fire(r, 1);
    await fire(r, 2);

    const [run, post, , again] = r.ops();
    expect(r.ops()).toHaveLength(4);
    expect(run!.payload.postsTo).toBe('Stock room');
    expect(post!.payload).toMatchObject({ title: 'Stock room (cloud)', reset: false, bundle: null, run: `${run!.payload.run}-post` });
    expect(post!.payload.chatId.startsWith(RESPONSE_CHAT_PREFIX)).toBe(true);
    expect(post!.payload.text).toContain('Your cloud does not have the chat “Stock room”');
    expect(post!.payload.text).toContain('Two widgets are out of stock.');
    expect(again!.payload.chatId).toBe(post!.payload.chatId);
    expect(post!.target).toBe(run!.target);
    // Each finding is its own alert, pushed to the phone.
    expect(told(r).map((a) => a.title)).toEqual(['Morning notes has an alert', 'Morning notes has an alert']);
    expect(pushes(r, 'alert')).toBe(2);
    expect(r.runsOf().every((x) => x.ok)).toBe(true);
  });

  it('starts another when that chat was archived', async () => {
    const r = await rig();
    await r.put(r.spec({ uses: POSTS }));
    leaves(r, { posted: 'Two widgets are out of stock.' });
    r.behave = (stand, op) => {
      stand.turn(op, 'done');
      // The workspace has that chat archived: only the post is refused.
      if (!op.payload.run.endsWith('-post')) r.refuseNext = 'archived';
    };
    r.pass(2 * HOUR);
    await recorded(r, 1);
    await sent(r, 3);
    const [, first, second] = r.ops();
    expect(second!.payload.chatId).not.toBe(first!.payload.chatId);
    expect(second!.opId).not.toBe(first!.opId);
    expect(told(r).map((a) => a.title)).toEqual(['Morning notes has an alert']);
  });

  it('is said to be unanswered when its turn fails', async () => {
    const r = await rig();
    await r.put(r.spec({ uses: POSTS }));
    leaves(r, { posted: 'Two widgets are out of stock.' });
    r.behave = (stand, op) => stand.turn(op, op.payload.run.endsWith('-post') ? 'failed' : 'done');
    await fire(r, 1);
    expect(told(r).map((a) => a.title).sort()).toEqual(['Morning notes has an alert', 'Morning notes: its post was not answered']);
    expect(r.runsOf()[0]!.ok).toBe(true);
  });

  it('sends nothing for a run that found nothing', async () => {
    const r = await rig();
    await r.put(r.spec({ uses: POSTS }));
    await fire(r, 1);
    expect(r.ops()).toHaveLength(1);
    expect(r.alerts()).toEqual([]);
  });
});

describe('the approved command’s own output', () => {
  it('is told, and posted, when the agent says nothing of it', async () => {
    const r = await rig();
    await r.put(r.spec({ uses: { ...CHECKS, postsTo: POSTS.postsTo } }));
    leaves(r, { command: printed('LOW: 2 widgets left') });
    await fire(r, 1);
    expect(told(r)).toEqual([{ kind: 'alert', title: 'Morning notes has an alert', text: expect.stringContaining('LOW: 2 widgets left') }]);
    expect(pushes(r, 'alert')).toBe(1);
    expect(r.ops()).toHaveLength(2);
    expect(r.ops()[1]!.payload.text).toContain('LOW: 2 widgets left');
    expect(r.runsOf()[0]!.ok).toBe(true);
  });

  it('says nothing when it was OK', async () => {
    const r = await rig();
    await r.put(r.spec({ uses: CHECKS }));
    leaves(r, { command: printed('OK', { quiet: true }) });
    await fire(r, 1);
    expect(r.alerts()).toEqual([]);
    expect(r.runsOf()[0]!.ok).toBe(true);
  });

  it('makes a run that never ran it a failed one', async () => {
    const r = await rig();
    await r.put(r.spec({ uses: CHECKS }));
    await fire(r, 1);
    expect(r.runsOf()[0]).toMatchObject({ ok: false, error: 'its command did not run' });
    expect(told(r)).toEqual([{ kind: 'alert', title: 'Morning notes did not run', text: 'its command did not run' }]);
    expect(pushes(r, 'alert')).toBe(1);
  });

  it('says a command that keeps failing once a day, and pushes when no run is good in 3 intervals', async () => {
    const r = await rig();
    await r.put(r.spec({ uses: CHECKS }));
    leaves(r, { command: printed('Traceback: no such list', { counted: false, attempts: [{ status: 'exit 1', output: 'Traceback: no such list' }] }) });
    // A few minutes at a time: a longer gap is time the host was down, which the watch does not count.
    for (let i = 0; i < 130 && pushes(r, 'stopped') === 0; i++) {
      r.pass(4 * MIN);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    expect(pushes(r, 'stopped')).toBe(1);
    expect(r.runsOf().length).toBeGreaterThan(1);
    expect(r.runsOf().every((x) => x.error === COMMAND_FAILED)).toBe(true);
    expect(told(r).filter((a) => a.kind === 'alert').map((a) => a.title)).toEqual(['Morning notes: its command failed']);
  }, 30_000);

  it('is told of a run that was cut off', async () => {
    const r = await rig();
    await r.put(r.spec({ uses: CHECKS }));
    leaves(r, { state: null, command: printed('LOW: 2 widgets left') });
    r.behave = (stand, op) => stand.turn(op, 'running');
    r.pass(2 * HOUR);
    await sent(r, 1);
    await settle();
    r.pass(61 * MIN);
    await recorded(r, 1);
    expect(r.runsOf()[0]!.ok).toBe(false);
    await until(() => told(r).some((a) => a.text.includes('LOW: 2 widgets left')), 5000, 'the output told');
  });
});

describe('a run that finished while the host was down', () => {
  it('is told and posted when it is back', async () => {
    const r = await rig();
    await r.put(r.spec({ uses: { ...CHECKS, postsTo: POSTS.postsTo } }));
    leaves(r, { command: printed('LOW: 2 widgets left') });
    r.behave = (stand, op) => stand.turn(op, 'running');
    r.pass(2 * HOUR);
    await sent(r, 1);
    await settle();
    const stand = [...r.stands.values()][0]!;
    const op = r.ops()[0]!;
    await r.restart(() => stand.turn(op, 'done'));
    await settle();
    r.behave = (s, o) => s.turn(o, 'done');
    r.tick();
    await recorded(r, 1);
    await sent(r, 2);
    expect(r.ops()[1]!.payload.text).toContain('LOW: 2 widgets left');
    expect(told(r).map((a) => a.title)).toEqual(['Morning notes has an alert']);
  });
});

describe('a run’s own words', () => {
  it('pushes a finding said only in the reply of a run with no command', async () => {
    const r = await rig();
    await r.put();
    r.says = 'Two widgets are out of stock.';
    await fire(r, 1);
    expect(told(r)).toEqual([{ kind: 'alert', title: 'Morning notes has an alert', text: 'Two widgets are out of stock.' }]);
    expect(pushes(r, 'alert')).toBe(1);
    expect(r.runsOf()[0]!.ok).toBe(true);
    await fire(r, 2);
    expect(pushes(r, 'alert')).toBe(2);
  });

  it('stays silent for a run that answers only OK', async () => {
    const r = await rig();
    await r.put();
    await fire(r, 1);
    expect(r.alerts()).toEqual([]);
    expect(r.pushed).toEqual([]);
    // Nor when what it left cannot be read: that it was quiet came with the turn’s end.
    r.returns = () => null;
    await fire(r, 2);
    expect(r.alerts()).toEqual([]);
  });

  it('pushes what the agent says where the command was quiet, and once where the command was not', async () => {
    const r = await rig();
    await r.put(r.spec({ uses: CHECKS }));
    r.says = 'The list it reads has not changed in a month.';
    leaves(r, { command: printed('OK', { quiet: true }) });
    await fire(r, 1);
    expect(told(r).map((a) => a.text)).toEqual(['The list it reads has not changed in a month.']);
    expect(pushes(r, 'alert')).toBe(1);
    r.says = 'Two widgets are left.';
    leaves(r, { command: printed('LOW: 2 widgets left') });
    await fire(r, 2);
    expect(pushes(r, 'alert')).toBe(2);
    expect(told(r)).toHaveLength(2);
  });

  it('pushes the words of a run that fails again after its failure was said', async () => {
    const r = await rig();
    await r.put();
    r.says = 'I stopped early: one list was already empty.';
    r.behave = (stand, op) => stand.turn(op, 'failed');
    await fire(r, 1);
    expect(told(r).map((a) => a.title)).toEqual(['Morning notes did not run']);
    expect(pushes(r, 'alert')).toBe(1);
    await fire(r, 2);
    expect(told(r).map((a) => a.title)).toEqual(['Morning notes has an alert', 'Morning notes did not run']);
    expect(pushes(r, 'alert')).toBe(2);
  });

  it('pushes for a run that ended without a reply, and where its words did not come back', async () => {
    const r = await rig();
    await r.put();
    r.says = '';
    await fire(r, 1);
    expect(told(r).map((a) => a.text)).toEqual([expect.stringContaining('without a reply')]);
    r.says = 'Two widgets are out of stock.';
    r.returns = () => null;
    await fire(r, 2);
    expect(told(r).map((a) => a.text)).toEqual([expect.stringContaining('could not be read'), expect.stringContaining('without a reply')]);
    expect(pushes(r, 'alert')).toBe(2);
  });
});

describe('one push for a run that did not end', () => {
  it('pushes once for a run that is cut off', async () => {
    const r = await rig();
    await r.put();
    r.behave = (stand, op) => stand.turn(op, 'running');
    r.pass(2 * HOUR);
    await sent(r, 1);
    await settle();
    r.pass(61 * MIN);
    await recorded(r, 1);
    await settle();
    expect(told(r).map((a) => a.title)).toEqual(['Morning notes did not run']);
    expect(pushes(r, 'alert')).toBe(1);
  });

  it('pushes the words of a run that finished while the host was down', async () => {
    const r = await rig();
    await r.put();
    r.says = 'Two widgets are out of stock.';
    r.behave = (stand, op) => stand.turn(op, 'running');
    r.pass(2 * HOUR);
    await sent(r, 1);
    await settle();
    const stand = [...r.stands.values()][0]!;
    const op = r.ops()[0]!;
    await r.restart(() => stand.turn(op, 'done'));
    await settle();
    r.tick();
    await recorded(r, 1);
    await until(() => pushes(r, 'alert') === 1, 5000, 'the words pushed');
    expect(told(r).map((a) => a.text)).toEqual(['Two widgets are out of stock.']);
  });
});

describe('a return that cannot be read', () => {
  it('is an alert for a run that posts, whose post may be lost', async () => {
    const r = await rig();
    await r.put(r.spec({ uses: POSTS }));
    r.returns = () => null;
    await fire(r, 1);
    expect(r.runsOf()[0]!.ok).toBe(true);
    expect(told(r)).toEqual([{ kind: 'alert', title: 'Morning notes has an alert', text: expect.stringContaining('could not be read') }]);
    expect(pushes(r, 'alert')).toBe(1);
  });

  it('is said once where it already makes the run a failed one', async () => {
    const r = await rig();
    await r.put(r.spec({ uses: { ...CHECKS, postsTo: POSTS.postsTo } }));
    r.returns = () => null;
    await fire(r, 1);
    expect(told(r).map((a) => a.title)).toEqual(['Morning notes did not run']);
    expect(pushes(r, 'alert')).toBe(1);
  });
});

describe('run history', () => {
  const rows = (r: PromptRig) => r.runsOf().map((x) => ({ ok: x.ok, quiet: x.quiet, alertId: x.alertId }));

  it('leads from a run with a finding to its alert', async () => {
    const r = await rig();
    await r.put(r.spec({ uses: CHECKS }));
    leaves(r, { command: printed('OK', { quiet: true }) });
    await fire(r, 1);
    expect(rows(r)).toEqual([{ ok: true, quiet: true, alertId: null }]);
    leaves(r, { command: printed('LOW: 2 widgets left') });
    await fire(r, 2);
    expect(rows(r)[0]).toEqual({ ok: true, quiet: false, alertId: r.alerts()[0]!.id });
    // Told only in its reply, which is raised after the row is made.
    leaves(r, { command: printed('OK', { quiet: true }) });
    r.says = 'The list it reads has not changed in a month.';
    await fire(r, 3);
    expect(rows(r)[0]).toEqual({ ok: true, quiet: false, alertId: r.alerts()[0]!.id });
    expect(r.alerts()).toHaveLength(2);
  });
});

/** A run the host sent and saw start, its turn left going. */
async function going(r: PromptRig) {
  r.behave = (stand, op) => stand.turn(op, op.payload.run.endsWith('-post') ? 'done' : 'running');
  r.pass(2 * HOUR);
  await sent(r, 1);
  await settle();
  return { stand: [...r.stands.values()][0]!, op: r.ops()[0]! };
}

describe('a run that finished while the host was down, by its command', () => {
  it('does not count one whose command failed, however long it was down', async () => {
    const r = await rig();
    await r.put(r.spec({ uses: CHECKS }));
    leaves(r, { command: printed('Traceback: no such list', { counted: false }) });
    const { stand, op } = await going(r);
    await r.restart(() => {
      stand.turn(op, 'done');
      r.clock.skew += 61 * MIN;
    });
    await settle();
    r.tick();
    await recorded(r, 1);
    expect(r.runsOf()).toEqual([expect.objectContaining({ ok: false, quiet: false, error: COMMAND_FAILED })]);
    expect(told(r).map((a) => a.title)).toEqual(['Morning notes: its command failed']);
    expect(r.runsOf()[0]!.alertId).toBe(r.alerts()[0]!.id);
    expect(pushes(r, 'alert')).toBe(1);
  });
});

describe('the post of a run that was cut off', () => {
  it('is sent once the run is stopped', async () => {
    const r = await rig();
    await r.put(r.spec({ uses: POSTS }));
    leaves(r, { posted: 'Two widgets are out of stock.' });
    await going(r);
    r.pass(61 * MIN);
    await recorded(r, 1);
    await sent(r, 2);
    const post = r.ops()[1]!.payload;
    expect(post.run).toBe(`${r.ops()[0]!.payload.run}-post`);
    expect(post.text).toContain('Two widgets are out of stock.');
    expect(r.runsOf()[0]!.ok).toBe(false);
  });
});

describe('a trial run', () => {
  const USES = { ...CHECKS, postsTo: POSTS.postsTo };
  const trial = (r: PromptRig) => promptStore(r.stack.host).trialRecord('morning-notes')?.trial;

  /** Uploaded paused and its trial asked for, of a run that has something of every kind to tell. */
  async function loud(r: PromptRig) {
    leaves(r, { posted: 'Two widgets are out of stock.', command: printed('LOW: 2 widgets left') });
    r.says = 'Two widgets are left.';
    const spec = r.spec({ uses: USES });
    await r.put(spec, true);
    const { approvedAt } = promptStore(r.stack.host).rows()[0]!;
    await r.send({ cmd: 'prompt-trial', id: spec.id, specHash: promptSpecHash(spec), approvedAt });
    await until(() => (r.tick(), r.ops().length === 1), 8000, 'the trial sent');
  }
  const nothingTold = (r: PromptRig) => {
    expect(r.ops()).toHaveLength(1);
    expect(r.ops()[0]!.payload.trial).toBe(true);
    expect(r.ops()[0]!.payload.postsTo).toBeUndefined();
    expect(r.alerts()).toEqual([]);
    expect(r.pushed).toEqual([]);
    expect(r.runsOf()).toEqual([]);
  };

  it('raises no alert, push or post, however much it has to say', async () => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'done', undefined, { tried: true });
    await loud(r);
    await until(() => (r.tick(), trial(r)!.state !== 'running'), 8000, 'the trial judged');
    await rested(r);
    await settle();
    expect(trial(r)).toMatchObject({ state: 'passed', found: 'exercised' });
    nothingTold(r);
  });

  it('posts and tells nothing of one that ran past its time', async () => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'running');
    await loud(r);
    await settle();
    r.pass(61 * MIN);
    await until(() => (r.tick(), trial(r)!.state !== 'running'), 8000, 'the trial judged');
    await rested(r);
    await settle();
    expect(trial(r)).toMatchObject({ state: 'failed' });
    nothingTold(r);
  });
});

describe('what a run could not do', () => {
  it('names the files that were not there', async () => {
    const r = await rig();
    await r.put(r.spec({ uses: { ...USES_NOTHING, instructions: ['/Users/alex/.notes/how.md'] } }));
    leaves(r, { missing: ['/Users/alex/.notes/old-list.csv'] });
    await fire(r, 1);
    expect(told(r)).toEqual([{ kind: 'alert', title: 'Morning notes could not find files', text: expect.stringContaining('/Users/alex/.notes/old-list.csv') }]);
  });

  it('says why state was not collected', async () => {
    const r = await rig();
    await r.put(r.spec({ uses: { ...USES_NOTHING, state: ['/Users/alex/.notes/seen.json'] } }));
    leaves(r, { state: null, problem: 'the folder is over its size limit' });
    await fire(r, 1);
    await until(() => r.alerts().length === 1, 5000, 'the alert');
    expect(told(r)[0]).toMatchObject({ title: 'Morning notes did not keep its state', text: expect.stringContaining('the folder is over its size limit') });
  });

  it('says when the cloud’s copy is behind the Mac’s', async () => {
    const r = await rig();
    await r.put();
    await r.send({ cmd: 'prompt-seen', id: 'morning-notes', version: UNAPPROVED_VERSION });
    r.tick();
    expect(pushes(r, 'behind')).toBe(0);
    r.pass(2 * MIN);
    r.pass(6 * MIN);
    await until(() => pushes(r, 'behind') === 1, 5000, 'behind pushed');
    expect(told(r)).toEqual([{ kind: 'behind', title: 'Morning notes in your cloud is behind your Mac', text: expect.stringContaining('an earlier version') }]);
  });
});

describe('a pause from the phone', () => {
  /** The Mac asks what the cloud holds, as it does before it uploads. */
  const looks = (r: PromptRig) => r.mac.request({ type: ALERT_MESSAGES.list, req: 'l' }, [alertReplyType('l')], 5000);
  const phonePaused = (r: PromptRig) => promptStore(r.stack.host).watched()[0]!.phonePaused;

  it('survives an upload from a Mac that looked before it was made', async () => {
    const r = await rig();
    await r.put();
    promptStore(r.stack.host).pauseFromPhone('morning-notes');
    await r.send({ cmd: 'prompt-pause', id: 'morning-notes', paused: true });
    await r.put(r.spec(), true);
    await r.send({ cmd: 'prompt-pause', id: 'morning-notes', paused: false });
    expect(phonePaused(r)).toBe(true);
    r.pass(5 * HOUR);
    await settle();
    expect(r.ops()).toEqual([]);
  });

  it('is taken over by the Mac’s own once the Mac has been told of it', async () => {
    const r = await rig();
    await r.put();
    promptStore(r.stack.host).pauseFromPhone('morning-notes');
    await looks(r);
    await r.send({ cmd: 'prompt-pause', id: 'morning-notes', paused: true });
    await r.send({ cmd: 'prompt-pause', id: 'morning-notes', paused: false });
    expect(phonePaused(r)).toBe(false);
  });
});
