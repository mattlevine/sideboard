/**
 * The files, state and keys of a prompt automation on the cloud host, and what a
 * run is sent and gives back (docs/system/cloud-automations-prompts.md). The
 * workspace is a stand-in that speaks the control channel. All data is made up.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { signSet } from '../automation/grant.js';
import { promptVersionOf } from '../automation/prompt-spec.js';
import type { PromptAutomationSpec } from '../automation/prompt-types.js';
import type { AutomationFile } from '../automation/types.js';
import { until } from '../testing/cloud-stack.js';
import { HOUR, madeFile, MIN, promptRig, type PromptRig, type RigOptions } from '../testing/prompt-run-rig.js';
import { USES_NOTHING } from '../testing/run-uses-fixture.js';
import { parseRunBundle, runDigest, type RunBundle, type RunReturn } from '../workspace/run-folder-wire.js';
import { promptStore } from './host-prompt-automation-store.js';

let open: PromptRig | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

const rig = async (opts?: RigOptions) => (open = await promptRig(opts));
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

const ID = 'morning-notes';
const AT = '/Users/alex/code/widgets';
const SCRIPT = `${AT}/count.py`;
const NOTES = `${AT}/CLAUDE.md`;
const SEEN = `${AT}/seen.json`;
const FILED = { ...USES_NOTHING, folder: AT, source: [SCRIPT], instructions: [NOTES], state: [SEEN] };
const SEALED = { mode: 'sealed' as const, hosts: [] };
const DATABASE = { ...USES_NOTHING, network: SEALED, limits: { maxRequestsPerRun: 20, supabase: { projects: ['widgets'], settingFields: [], maxWindowMinutes: 60 } } };

const script = (text = 'print("one")\n') => madeFile(SCRIPT, 'source', text);
const notes = () => madeFile(NOTES, 'source', 'Count the widgets.\n');
const seen = (text = '[1]') => madeFile(SEEN, 'state', text);
const textOf = (file: AutomationFile | undefined) => file && Buffer.from(file.bytes, 'base64url').toString();

const filed = (r: PromptRig, over: Partial<PromptAutomationSpec> = {}) => r.spec({ uses: FILED, ...over });
/** Switched on with its two source files and one state file. */
const on = async (r: PromptRig, spec = filed(r)) => (await r.put(spec, false, { files: [script(), notes(), seen()] })).result;
const bundleOf = (r: PromptRig, n: number) => parseRunBundle(r.bundles()[n]!) as RunBundle;
const fileIn = (bundle: RunBundle, path: string) => textOf(bundle.files.find((f) => f.path === path));
const stateText = (r: PromptRig) => textOf(promptStore(r.stack.host).stateSet(ID)?.files[0]);
const recorded = (r: PromptRig, n: number) => until(() => r.runsOf().length === n, 8000, `${n} runs recorded`);
const sent = (r: PromptRig, n: number) => until(() => r.ops().length === n, 8000, `${n} runs sent`);
const stopped = (r: PromptRig) => until(() => r.rows()[0]?.state === 'stopped', 8000, 'its machine stopped');
/** The next firing, to its record and its stopped machine. */
const fire = async (r: PromptRig, after = 2 * HOUR) => {
  const n = r.runsOf().length;
  r.pass(after);
  await recorded(r, n + 1);
  await stopped(r);
};
/** A run that leaves this in the state file. */
const leaves = (text: string, over: Partial<RunReturn> = {}) => (b: RunBundle): RunReturn => ({ v: 2, run: b.run, state: [seen(text)], command: null, missing: [], ...over });
const alertTitles = (r: PromptRig) => r.alerts().map((a) => a.title);
const signedSet = (r: PromptRig, spec: PromptAutomationSpec, files: AutomationFile[], at: number) => signSet(r.mac.device, { id: spec.id, version: promptVersionOf(spec, files), host: r.stack.host.identity.publicKey, at });

describe('an upload', () => {
  it('is held, and said back in the row', async () => {
    const r = await rig();
    const spec = filed(r);
    const row = await on(r, spec);
    const version = promptVersionOf(spec, [script(), notes()]);
    expect(row).toMatchObject({ ready: true, missing: [], version, macVersion: version, cloudState: null });
    expect((row as { setAt: number }).setAt).toBeGreaterThan(0);
    const list = await r.mac.request({ type: 'automation-list' }, ['automation-rows'], 5000);
    expect(list.prompts).toEqual([row]);
    expect(list.newest).toBe((row as { setAt: number }).setAt);
  });

  it('is refused whole when its files, set or keys are not what was approved', async () => {
    const r = await rig();
    const spec = filed(r);
    const refused = async (files: AutomationFile[], why: string) => expect(r.send(r.putCommand(spec, false, { files })), why).rejects.toThrow(why);
    await refused([script()], 'a file the run reads is not there');
    await refused([script(), notes(), madeFile(`${AT}/other.py`, 'source', '1')], 'the files are not the approved ones');
    await refused([script(), notes(), seen('#!/bin/sh\n')], 'a state file holds data only');
    const unsigned = r.putCommand(spec, false, { files: [script(), notes()] });
    await expect(r.send({ ...unsigned, files: [script('print("two")\n'), notes()] })).rejects.toThrow('not signed by the owner Mac');
    await expect(r.send({ ...r.putCommand(spec), keys: { SUPABASE_ACCESS_TOKEN: 'made-up' } })).rejects.toThrow('unknown automation command');
    await expect(r.send(r.putCommand(r.spec({ uses: DATABASE })))).rejects.toThrow('a key has no value');
    expect(promptStore(r.stack.host).rows()).toEqual([]);
  });

  it('that is refused leaves the approved version running', async () => {
    const r = await rig();
    await on(r);
    // A newer approval whose files never arrive.
    await expect(r.send(r.putCommand(filed(r, { prompt: 'Something else, made up.' }), false, { files: [] }))).rejects.toThrow('not there');
    await fire(r);
    expect(r.runsOf()[0]).toMatchObject({ ok: true });
    expect(r.ops()[0]!.payload.text).toContain('Summarize yesterday’s commits.');
    expect(fileIn(bundleOf(r, 0), SCRIPT)).toBe('print("one")\n');
  });
});

describe('a new set of the source files', () => {
  it('is what the next run gets, under the same approval', async () => {
    const r = await rig();
    const spec = filed(r);
    await on(r, spec);
    const files = [script('print("two")\n'), notes()];
    const reply = await r.send({ cmd: 'prompt-version', id: ID, set: signedSet(r, spec, files, r.now() + 1000), files });
    expect(reply.result).toMatchObject({ ready: true, version: promptVersionOf(spec, files) });
    await fire(r);
    expect(fileIn(bundleOf(r, 0), SCRIPT)).toBe('print("two")\n');
    // What the earlier approval sent stays as it was.
    expect(fileIn(bundleOf(r, 0), SEEN)).toBe('[1]');
  });

  it('waits for approval when it was made for a changed one, and the approved files run meanwhile', async () => {
    const r = await rig();
    const spec = filed(r);
    await on(r, spec);
    const files = [script('print("two")\n'), notes()];
    const changed = filed(r, { prompt: 'Something else, made up.' });
    await expect(r.send({ cmd: 'prompt-version', id: ID, set: signedSet(r, changed, files, r.now() + 1000), files })).rejects.toThrow('not signed by the owner Mac');
    // The Mac says what it has now; the row shows the cloud is behind it.
    const newer = promptVersionOf(changed, files);
    const reply = await r.send({ cmd: 'prompt-seen', id: ID, version: newer });
    expect(reply.result).toMatchObject({ ready: true, version: promptVersionOf(spec, [script(), notes()]), macVersion: newer });
    await fire(r);
    expect(r.runsOf()[0]).toMatchObject({ ok: true });
    expect(fileIn(bundleOf(r, 0), SCRIPT)).toBe('print("one")\n');
  });

  it('is refused when it is no newer than one taken, or carries state', async () => {
    const r = await rig();
    const spec = filed(r);
    await on(r, spec);
    const files = [script('print("two")\n'), notes()];
    await expect(r.send({ cmd: 'prompt-version', id: ID, set: signedSet(r, spec, files, 1), files })).rejects.toThrow('newer set');
    const withState = [...files, seen()];
    await expect(r.send({ cmd: 'prompt-version', id: ID, set: signedSet(r, spec, withState, r.now() + 1000), files: withState })).rejects.toThrow('not the approved ones');
  });
});

describe('a connection’s token', () => {
  const NAME = 'SUPABASE_ACCESS_TOKEN';
  const held = async () => {
    const r = await rig();
    const row = (await r.put(r.spec({ uses: DATABASE }), false, { keys: { [NAME]: 'made-up-1' } })).result;
    return { r, row, store: promptStore(r.stack.host) };
  };

  it('is kept for the connection the spec has, and given only while nothing is paused', async () => {
    const { r, row, store } = await held();
    // Held, though this host cannot run it until its proxy is there.
    expect(row).toMatchObject({ ready: false, missing: ['its keys and limits do not work in your cloud yet'] });
    expect(store.keyValue(ID, NAME)).toBe('made-up-1');
    expect(store.keyValue(ID, 'VERCEL_TOKEN')).toBeNull();
    await r.send({ cmd: 'prompt-keys', id: ID, keys: { [NAME]: 'made-up-2' } });
    expect(store.keyValue(ID, NAME)).toBe('made-up-2');
    await expect(r.send({ cmd: 'prompt-keys', id: ID, keys: { VERCEL_TOKEN: 'made-up' } })).rejects.toThrow('not a connection this automation uses');
    await r.send({ cmd: 'prompt-pause', id: ID, paused: true });
    expect(store.keyValue(ID, NAME)).toBeNull();
  });

  it('goes with the approval that drops its connection, and with a remove', async () => {
    const { r, store } = await held();
    await r.put(r.spec());
    expect(store.files.key(ID, NAME)).toBeNull();
    await r.put(r.spec({ uses: DATABASE }), false, { keys: { [NAME]: 'made-up-3' } });
    await r.send({ cmd: 'prompt-remove', id: ID, at: r.now() + 1000 });
    expect([store.files.key(ID, NAME), store.files.set(ID), store.files.state(ID)]).toEqual([null, null, null]);
  });
});

describe('what a run is sent', () => {
  it('is its files, ahead of the operation that names them', async () => {
    const r = await rig();
    await on(r);
    await fire(r);
    expect(r.bundles()).toHaveLength(1);
    expect(r.ops()[0]!.payload.bundle).toBe(runDigest(r.bundles()[0]!));
    const bundle = bundleOf(r, 0);
    expect(bundle).toMatchObject({ v: 2, run: r.ops()[0]!.payload.run, home: '/Users/alex', uses: FILED });
    expect(bundle.files.map((f) => [f.path, f.role])).toEqual([[SCRIPT, 'source'], [NOTES, 'source'], [SEEN, 'state']]);
  });

  it('is nothing for a spec with no files', async () => {
    const r = await rig();
    await r.put();
    await fire(r);
    expect(r.bundles()).toEqual([]);
    expect(r.ops()[0]!.payload.bundle).toBeNull();
  });

  it('that the workspace does not take ends the run before the operation', async () => {
    const r = await rig();
    r.refuseFiles = 'no room on the volume';
    await on(r);
    await fire(r);
    expect(r.runsOf()[0]).toMatchObject({ ok: false, error: 'your cloud workspace did not take the run’s files: no room on the volume' });
    expect(r.ops()).toEqual([]);
  });
});

describe('a host restart', () => {
  /** A run whose workspace has the files; `swallow`: and never got the operation. */
  const going = async (swallow: number) => {
    const r = await rig();
    r.behave = (stand, op) => stand.turn(op, 'running');
    r.swallow = swallow;
    await on(r);
    r.pass(2 * HOUR);
    await sent(r, 1);
    await settle();
    return r;
  };

  it('sends the same files and operation again to a workspace that never got the run', async () => {
    const r = await going(1000);
    await r.restart();
    r.swallow = 0;
    const before = r.ops().length;
    r.tick();
    await until(() => r.ops().length > before, 8000, 'sent again');
    expect(r.bundles()).toHaveLength(2);
    expect(r.bundles()[1]).toBe(r.bundles()[0]);
    expect(r.ops().at(-1)).toMatchObject({ opId: r.ops()[0]!.opId, fp: r.ops()[0]!.fp, payload: r.ops()[0]!.payload });
  });

  it('sends no files again to a workspace that has the run', async () => {
    const r = await going(0);
    await r.restart();
    r.tick();
    await until(() => r.ops().length === 2, 8000, 'sent again');
    expect(r.bundles()).toHaveLength(1);
    expect(r.ops()[1]!.payload.bundle).toBe(r.ops()[0]!.payload.bundle);
  });

  it('never sends other files under the same operation', async () => {
    const r = await going(1000);
    const spec = filed(r);
    await r.restart();
    r.swallow = 0;
    const files = [script('print("two")\n'), notes()];
    await r.send({ cmd: 'prompt-version', id: ID, set: signedSet(r, spec, files, r.now() + 1000), files });
    const before = r.ops().length;
    r.tick();
    await until(() => r.ops().length > before, 8000, 'sent again');
    expect(r.bundles()).toHaveLength(1);
    expect(r.ops().at(-1)!.payload.bundle).toBe(r.ops()[0]!.payload.bundle);
  });

  it('takes the state of a run that finished meanwhile', async () => {
    const r = await going(0);
    r.returns = leaves('[1,2]');
    const [op] = r.ops();
    const stand = [...r.stands.values()][0]!;
    await r.restart(() => {
      stand.turn(op!, 'done');
      r.clock.skew += 61 * MIN;
    });
    await settle();
    r.tick();
    await recorded(r, 1);
    expect(r.runsOf()[0]).toMatchObject({ ok: true });
    await until(() => stateText(r) === '[1,2]', 8000, 'its state kept');
    await stopped(r);
    expect(r.alerts()).toEqual([]);
  });
});

describe('state', () => {
  it('is kept from a run that counted, goes into the next one, and is read by the Mac', async () => {
    const r = await rig();
    r.returns = leaves('[1,2]');
    await on(r);
    await fire(r);
    expect(stateText(r)).toBe('[1,2]');
    expect(promptStore(r.stack.host).rows()[0]).toMatchObject({ cloudState: 2 });
    r.returns = leaves('[1,2,3]');
    await fire(r);
    expect(fileIn(bundleOf(r, 1), SEEN)).toBe('[1,2]');

    const reply = await r.mac.request({ type: 'automation-state', rid: 's', id: ID, part: 0 }, ['automation-state'], 5000);
    const set = JSON.parse(String(reply.text)) as { from: string; seq: number; sources: string[]; base: { path: string }[] };
    expect(set).toMatchObject({ from: 'cloud', seq: 3, base: [{ path: SEEN }] });
    expect(set.sources).toHaveLength(1);
    // The Mac has written it: the cloud starts from it as the Mac's.
    await r.send({ cmd: 'prompt-took', id: ID, seq: 3 });
    expect(promptStore(r.stack.host).stateSet(ID)).toMatchObject({ from: 'mac', seq: 3, sources: [] });
    expect(alertTitles(r)).toEqual([]);
  });

  it('is not taken from a run that did not count', async () => {
    const r = await rig();
    r.returns = leaves('[9]');
    r.behave = (stand, op) => stand.turn(op, 'failed');
    await on(r);
    await fire(r);
    r.behave = (stand, op) => stand.turn(op, 'done', 'the script it names is not here');
    await fire(r);
    expect(r.runsOf().map((run) => run.ok)).toEqual([false, false]);
    expect(stateText(r)).toBe('[1]');
  });

  it('stays the Mac’s when it sent a newer one during the run', async () => {
    const r = await rig();
    r.returns = leaves('[9]');
    r.behave = (stand, op) => stand.turn(op, 'running');
    await on(r);
    r.pass(2 * HOUR);
    await sent(r, 1);
    await settle();
    await r.send({ cmd: 'prompt-state', id: ID, files: [seen('[5]')], ago: 0 });
    [...r.stands.values()][0]!.turn(r.ops()[0]!, 'done');
    await recorded(r, 1);
    await stopped(r);
    expect(stateText(r)).toBe('[5]');
    expect(alertTitles(r)).toEqual([]);
  });

  it('is not replaced by an older Mac run, and a new approval of the same files keeps the cloud’s', async () => {
    const r = await rig();
    r.returns = leaves('[1,2]');
    await on(r);
    await fire(r);
    await r.send({ cmd: 'prompt-state', id: ID, files: [seen('[0]')], ago: HOUR });
    expect(stateText(r)).toBe('[1,2]');
    await on(r, filed(r, { prompt: 'Something else, made up.' }));
    expect(stateText(r)).toBe('[1,2]');
  });

  it('that cannot be taken is said, and the run still counts', async () => {
    const bad: [string, (b: RunBundle) => RunReturn | string | null][] = [
      ['nothing', () => null],
      ['not a return', () => 'not json'],
      ['a file the run does not name', (b) => ({ v: 2, run: b.run, state: [madeFile(SCRIPT, 'state', '1')], command: null, missing: [] })],
      ['a script', leaves('#!/bin/sh\n')],
      ['another run’s', leaves('[9]', { run: 'cloud-other' })],
      ['no state', leaves('[9]', { state: null })],
    ];
    const r = await rig();
    await on(r);
    for (const [what, returns] of bad) {
      r.returns = returns;
      await fire(r);
      expect(r.runsOf()[0], what).toMatchObject({ ok: true });
      expect(stateText(r), what).toBe('[1]');
    }
    expect(alertTitles(r)).toEqual(['Morning notes did not keep its state']);
  });

  it('is not kept where the run’s own command did not succeed', async () => {
    const r = await rig();
    const spec = r.spec({ uses: { ...FILED, command: { command: `python3 ${SCRIPT}`, cwd: AT, timeoutMinutes: 5 } } });
    await on(r, spec);
    const store = promptStore(r.stack.host);
    const sentFiles = { digest: 'd', stateSeq: store.files.state(ID)!.seq, sources: 's' };
    const left = { state: [seen('[9]')], command: { attempts: [], quiet: false, counted: false } };
    expect(store.files.keepState(spec, sentFiles, left)).toBe('its command did not succeed');
    expect(stateText(r)).toBe('[1]');
    expect(store.files.keepState(spec, sentFiles, { ...left, command: { ...left.command, counted: true } })).toBeNull();
    expect(stateText(r)).toBe('[9]');
  });
});
