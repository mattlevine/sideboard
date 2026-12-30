import { afterEach, describe, expect, it } from 'vitest';
import { until } from '../testing/cloud-stack.js';
import { HOUR, MIN, promptRig, type PromptRig, type RunOp, type Stand } from '../testing/prompt-run-rig.js';
import { promptStore } from './host-prompt-automation-store.js';

/**
 * The cloud host restarts during a prompt run: another process on the same disk
 * follows the claim the first one made (docs/system/cloud-automations-prompts.md).
 */

let open: PromptRig | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 200));
const running = (stand: Stand, op: RunOp) => stand.turn(op, 'running');

/** A run the first host sent and saw start. */
async function sent() {
  const r = (open = await promptRig());
  r.behave = running;
  await r.put();
  r.pass(2 * HOUR);
  await until(() => r.ops().length === 1, 5000, 'the run');
  await settle();
  const [op] = r.ops();
  const stand = [...r.stands.values()][0]!;
  return { r, op: op!, stand };
}

const stopped = (r: PromptRig) => until(() => r.rows()[0]!.state === 'stopped', 5000, 'its machine stopped');
const recorded = (r: PromptRig) => until(() => r.runsOf().length === 1, 5000, 'the run recorded');

describe('a host restart during a prompt run', () => {
  it('sends the same operation again and waits for its turn', async () => {
    const { r, op, stand } = await sent();
    await r.restart();
    r.tick();
    await until(() => r.ops().length === 2, 5000, 'sent again');
    // What a receipt is matched on; only the time it was sent differs.
    expect(r.ops()[1]).toMatchObject({ opId: op.opId, fp: op.fp, payload: op.payload });
    stand.turn(op, 'done');
    await recorded(r);
    expect(r.runsOf()[0]).toMatchObject({ ok: true, error: null });
    await stopped(r);
    expect(r.alerts()).toEqual([]);
  });

  it('counts one that finished meanwhile, however long it was down', async () => {
    const { r, op, stand } = await sent();
    await r.restart(() => {
      stand.turn(op, 'done');
      r.clock.skew += 61 * MIN;
    });
    await settle();
    r.tick();
    await recorded(r);
    expect(r.runsOf()[0]).toMatchObject({ ok: true, error: null });
    expect(r.alerts()).toEqual([]);
    await stopped(r);
    expect(r.ops()).toHaveLength(1);
  });

  // The journal keeps that it could not, and never the model's words for it.
  it('takes one that could not do its work from the journal', async () => {
    const { r, op, stand } = await sent();
    await r.restart(() => stand.turn(op, 'done', 'the script it names is not here'));
    await settle();
    r.tick();
    await recorded(r);
    expect(r.runsOf()[0]).toMatchObject({ ok: false, error: 'it could not do its work' });
    expect(r.alerts()).toMatchObject([{ kind: 'alert', title: 'Morning notes did not run' }]);
    expect(r.ops()).toHaveLength(1);
  });

  it('ends one the workspace refused, with the reason it gave, and asks no more', async () => {
    const r = (open = await promptRig());
    // The first host's sends are never answered, so it goes down not knowing.
    r.swallow = 1000;
    await r.put();
    r.pass(2 * HOUR);
    await until(() => r.ops().length > 0, 5000, 'the send');
    await r.restart();
    r.swallow = 0;
    r.refuse = 'another chat in this automation’s workspace is still working';
    const before = r.ops().length;
    r.tick();
    await recorded(r);
    expect(r.runsOf()[0]).toMatchObject({ ok: false, error: 'another chat in this automation’s workspace is still working' });
    await settle();
    expect(r.ops()).toHaveLength(before + 1);
    await stopped(r);
  });

  it('stops one whose approval changed, and sends nothing under the new one', async () => {
    const { r } = await sent();
    await r.restart();
    await r.send({ cmd: 'prompt-put', approval: r.approval(r.spec({ prompt: 'Something else, made up.' })), paused: false });
    r.tick();
    await recorded(r);
    expect(r.runsOf()[0]).toMatchObject({ ok: false, error: 'its approval changed' });
    expect(r.ops()).toHaveLength(1);
    await stopped(r);
  });

  it('cannot say yet while the workspaces are not ready, and keeps the claim', async () => {
    const { r, op } = await sent();
    await r.restart();
    r.pool.pool.ready = false;
    r.tick();
    await settle();
    expect(r.runsOf()).toEqual([]);
    expect(r.ops()).toHaveLength(1);
    r.pool.pool.ready = true;
    r.tick();
    await until(() => r.ops().length === 2, 5000, 'sent again');
    expect(r.ops()[1]).toMatchObject({ opId: op.opId });
  });

  it('stops one that was paused since', async () => {
    const { r } = await sent();
    await r.restart();
    await r.send({ cmd: 'prompt-pause', id: 'morning-notes', paused: true });
    r.tick();
    await recorded(r);
    expect(r.runsOf()[0]).toMatchObject({ ok: false, error: 'paused' });
    expect(r.ops()).toHaveLength(1);
    await stopped(r);
  });

  it('starts one that never reached a workspace', async () => {
    const r = (open = await promptRig());
    r.usage.hangs = true;
    await r.put();
    r.pass(2 * HOUR);
    await until(() => promptStore(r.stack.host).runNote('morning-notes') !== null, 5000, 'the firing begun');
    expect(r.ops()).toEqual([]);
    r.usage.hangs = false;
    await r.restart();
    r.tick();
    await recorded(r);
    expect(r.runsOf()[0]!.ok).toBe(true);
    expect(r.ops()).toHaveLength(1);
  });

  it('ends one it has no record of', async () => {
    const { r } = await sent();
    promptStore(r.stack.host).clearRunNote('morning-notes');
    await r.restart();
    r.tick();
    await recorded(r);
    expect(r.runsOf()[0]).toMatchObject({ ok: false, error: 'your cloud host restarted before the run started' });
    expect(r.ops()).toHaveLength(1);
  });

  it('stops the turn of one whose claim ran out before it could be followed', async () => {
    const { r } = await sent();
    await r.restart();
    r.pool.pool.ready = false;
    r.pass(61 * MIN);
    await recorded(r);
    expect(r.runsOf()[0]).toMatchObject({ ok: false, error: 'it was not done within its time limit' });
    await stopped(r);
    expect(r.ops()).toHaveLength(1);
  });
});
