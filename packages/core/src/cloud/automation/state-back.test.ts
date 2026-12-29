import { chmodSync, readdirSync, readFileSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { commitCommandAutomation, fireCommandAutomation, prepareCommandAutomation, setCommandRunHooks } from '../../orchestrator/command-runner.js';
import { getCommandAutomation } from '../../store/command-automations.js';
import { appDataDir } from '../../store/paths.js';
import { automationStore } from '../host/host-automation-store.js';
import { updateMacCloudState } from '../mac-state.js';
import { MacStateFiles } from './mac-state-files.js';
import { automationMac } from '../testing/automation-mac.js';
import { startCloudStack, until, type CloudStack } from '../testing/cloud-stack.js';
import { approveAsOwner } from '../testing/flows.js';
import type { AutomationFile, AutomationRunResult } from './types.js';

/**
 * F17 slice 8 (docs/system/cloud-automations-state.md): state goes back to the
 * Mac. A real relay and host, the Mac's own command runner, a stand-in script
 * that remembers what it saw.
 */

/** Adds `mac` to what it has seen each run, so the list shows who ran and from what. */
const CHECK = `import json
state = json.load(open("seen.json"))
state["seen"].append("mac")
json.dump(state, open("seen.json", "w"))
print("OK")
`;

const b64 = (text: string) => Buffer.from(text).toString('base64url');
const list = (...seen: string[]) => `${JSON.stringify({ seen })}\n`;

describe('F17: state goes back to the Mac', { timeout: 60_000 }, () => {
  let stack: CloudStack;
  const closers: (() => void)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) close();
    await stack?.close();
  });

  async function setup() {
    stack = await startCloudStack();
    await stack.startHost({ automations: true });
    await until(() => stack.host.relayMerged, 5000, 'host merged');
    const { mac } = await approveAsOwner(stack);
    const env = automationMac(() => mac);
    closers.push(() => mac.close(), () => env.close());
    env.tap(mac);
    await env.automations.pass();
    setCommandRunHooks({
      findThread: (id) => [env.chat, env.other].find((t) => t.id === id) ?? null,
      env: async () => ({ PATH: process.env.PATH }),
      send: async () => undefined,
    });
    env.write('check.py', CHECK);
    await env.approve();
    env.sent.length = 0;
    return env;
  }

  type Env = Awaited<ReturnType<typeof setup>>;
  const store = () => automationStore(stack.host);
  const seenPath = (env: Env) => join(env.folder, 'seen.json');
  const onMac = (env: Env) => readFileSync(seenPath(env), 'utf8');
  const inCloud = (env: Env) =>
    Buffer.from(store().bundle(env.id)!.files.find((f) => f.role === 'state')!.bytes, 'base64url').toString();
  const stateFile = (env: Env, content: string, mtimeMs = 1_600_000_000_000): AutomationFile => ({
    path: seenPath(env),
    role: 'state',
    mtimeMs,
    bytes: b64(content),
  });
  /** A run on the host, as the run path reports it. */
  const cloudRun = (env: Env, content: string, over: Partial<AutomationRunResult> = {}) =>
    store().keepRun(store().bundle(env.id)!, { counted: true, state: [stateFile(env, content)], ...over });
  const macRun = (env: Env) => fireCommandAutomation(env.id);
  const lastError = (env: Env) => getCommandAutomation(env.id)!.lastError;
  /** The Mac comes back: a new session, so it asks the host what it holds. */
  const back = async (env: Env) => {
    env.automations.reset();
    await env.automations.pass();
  };

  it('sends the set after a run that counted, and the cloud starts from it', async () => {
    const env = await setup();
    await macRun(env);
    expect(getCommandAutomation(env.id)!.runs).toHaveLength(1);
    expect(lastError(env)).toBeNull();
    await env.automations.pass();
    expect(inCloud(env)).toBe(onMac(env));
    expect(store().stateSet(env.id)).toMatchObject({ from: 'mac', sources: [] });
    // Once.
    env.sent.length = 0;
    await env.automations.pass();
    expect(env.commands()).toEqual([]);
  });

  it('sends nothing after a run that did not count', async () => {
    const env = await setup();
    const before = inCloud(env);
    env.write('seen.json', 'not json');
    await macRun(env);
    env.sent.length = 0;
    await env.automations.pass();
    expect(env.commands().map((c) => c.cmd)).not.toContain('state');
    expect(inCloud(env)).toBe(before);
  });

  it('clears the half-written files a hard stop left, and nothing else', async () => {
    const env = await setup();
    const temp = join(env.folder, '.sideboard-cloud-0123456789abcdef');
    const mine = join(env.folder, 'notes-of-mine');
    env.write('.sideboard-cloud-0123456789abcdef', 'half');
    env.write('notes-of-mine', 'mine');
    // As written down before the files were made; the second name is not one of ours.
    writeFileSync(join(appDataDir(), 'automation-state.json'), JSON.stringify({ [env.id]: { temps: [temp, mine] } }));
    new MacStateFiles({ client: () => null, dir: () => env.cloudDir } as unknown as ConstructorParameters<typeof MacStateFiles>[0]);
    expect(readdirSync(env.folder).sort()).toEqual(['check.py', 'helper.py', 'notes-of-mine', 'seen.json']);
    expect(readFileSync(join(appDataDir(), 'automation-state.json'), 'utf8')).not.toContain('temps');
  });

  it('writes what the cloud saw before the Mac runs again, keeping its time and mode', async () => {
    const env = await setup();
    env.alerts.delivered = true;
    chmodSync(seenPath(env), 0o600);
    expect(cloudRun(env, list('cloud'))).toBeNull();
    await macRun(env);
    // The Mac ran on the cloud's list, so the cloud's finding is not new to it.
    expect(onMac(env)).toBe('{"seen": ["cloud", "mac"]}');
    expect(statSync(seenPath(env)).mode & 0o777).toBe(0o600);
    expect(readdirSync(env.folder).sort()).toEqual(['check.py', 'helper.py', 'seen.json']);
    await env.automations.pass();
    expect(inCloud(env)).toBe(onMac(env));
  });

  it('writes it before a run after the data folder’s path changed, too', async () => {
    const env = await setup();
    env.alerts.delivered = true;
    updateMacCloudState((state) => ({ ...state, automationsHome: '/Users/example/moved' }), env.cloudDir);
    expect(cloudRun(env, list('cloud'))).toBeNull();
    await macRun(env);
    expect(onMac(env)).toBe('{"seen": ["cloud", "mac"]}');
  });

  it('writes it when the Mac comes back, with the cloud’s modification time', async () => {
    const env = await setup();
    env.alerts.delivered = true;
    cloudRun(env, list('cloud'));
    await back(env);
    expect(onMac(env)).toBe(list('cloud'));
    expect(statSync(seenPath(env)).mtimeMs).toBe(1_600_000_000_000);
    // The host hears it was taken: the next cloud run starts from this set.
    expect(store().stateSet(env.id)).toMatchObject({ from: 'mac', sources: [] });
    cloudRun(env, list('cloud', 'again'));
    await back(env);
    expect(onMac(env)).toBe(list('cloud', 'again'));
  });

  it('writes nothing while an alert is undelivered, and the Mac’s next run replaces the cloud’s set', async () => {
    const env = await setup();
    cloudRun(env, list('cloud'));
    await back(env);
    expect(onMac(env)).toBe('{"seen":[]}\n');
    await macRun(env);
    expect(onMac(env)).toBe('{"seen": ["mac"]}');
    await env.automations.pass();
    expect(inCloud(env)).toBe(onMac(env));
    expect(store().stateSet(env.id)?.from).toBe('mac');
  });

  it.each([
    ['a file changed on the Mac', (env: Env) => void env.write('seen.json', list('edited')), /changed on this Mac/],
    ['a file is a link now', (env: Env) => {
      const elsewhere = env.write('elsewhere.json', '{"seen":[]}\n');
      unlinkSync(seenPath(env));
      symlinkSync(elsewhere, seenPath(env));
    }, /link is never followed/],
    ['a file is gone', (env: Env) => unlinkSync(seenPath(env)), /No such file/],
    ['a file is executable now', (env: Env) => chmodSync(seenPath(env), 0o755), /cannot be executable/],
    ['the Mac has newer source files', (env: Env) => void env.write('helper.py', 'VALUE = 9\n'), /other source files/],
  ])('writes nothing when %s, and says so', async (_what, change, why) => {
    const env = await setup();
    env.alerts.delivered = true;
    cloudRun(env, list('cloud'));
    change(env);
    const before = readdirSync(env.folder).sort();
    await back(env);
    expect(readdirSync(env.folder).sort()).toEqual(before);
    if (before.includes('seen.json')) expect(onMac(env)).not.toContain('cloud');
    expect(env.automations.view(env.id)?.status).toMatch(why);
    expect(env.automations.view(env.id)?.status).toContain('not written to this Mac');
  });

  it('writes nothing after a cloud run of an earlier version, even once a current one ran', async () => {
    const env = await setup();
    env.alerts.delivered = true;
    cloudRun(env, list('old'));
    env.write('helper.py', 'VALUE = 2\n');
    await env.automations.pass();
    env.clock.skew += 11_000;
    await env.automations.pass();
    cloudRun(env, list('old', 'new'));
    await back(env);
    expect(onMac(env)).toBe('{"seen":[]}\n');
  });

  it('writes nothing for a set saved with no word of the files that made it', async () => {
    const env = await setup();
    env.alerts.delivered = true;
    store().putState(env.id, [stateFile(env, list('cloud'))]);
    await back(env);
    expect(onMac(env)).toBe('{"seen":[]}\n');
  });

  it('writes nothing while a run of the automation is going', async () => {
    const env = await setup();
    env.write('check.py', 'import time\ntime.sleep(1.5)\nprint("OK")\n');
    await env.automations.pass();
    env.clock.skew += 11_000;
    await env.automations.pass();
    cloudRun(env, list('cloud'));
    // The run starts before the alerts are delivered; they arrive while it goes.
    const run = macRun(env);
    await new Promise((resolve) => setTimeout(resolve, 500));
    env.alerts.delivered = true;
    await back(env);
    expect(onMac(env)).toBe('{"seen":[]}\n');
    await run;
  });

  it('takes a large set in parts', async () => {
    const env = await setup();
    env.alerts.delivered = true;
    const big = list('x'.repeat(700_000));
    cloudRun(env, big);
    await back(env);
    expect(onMac(env)).toBe(big);
    expect(env.sent.filter((m) => m.type === 'automation-state').length).toBeGreaterThan(3);
  });

  it('does not read or send a set on every pass while it cannot finish', async () => {
    const env = await setup();
    let asked = 0;
    env.alerts.delivered = () => ((asked += 1), false);
    cloudRun(env, list('cloud'));
    await back(env);
    for (let i = 0; i < 5; i += 1) await env.automations.pass();
    expect(asked).toBe(1);
    env.clock.skew += 31_000;
    await env.automations.pass();
    expect(asked).toBe(2);
    expect(env.sent.filter((m) => m.type === 'automation-state')).toEqual([]);

    // A refused upload waits too.
    env.fault.drop = (command) => command.includes('"cmd":"state"');
    await macRun(env);
    env.sent.length = 0;
    let tried = 0;
    const drop = env.fault.drop;
    env.fault.drop = (command) => (drop(command) && (tried += 1), drop(command));
    for (let i = 0; i < 5; i += 1) await env.automations.pass();
    expect(tried).toBe(1);
  });

  it('keeps no state from an uncounted run, or from one that lost or added to the set', async () => {
    const env = await setup();
    const before = inCloud(env);
    expect(cloudRun(env, list('crashed'), { counted: false, state: null })).toBeNull();
    expect(cloudRun(env, list('x'), { state: [] })).toMatch(/not the approved ones/);
    expect(cloudRun(env, '#!/bin/sh\n')).toMatch(/data only/);
    expect(inCloud(env)).toBe(before);
    expect(store().stateSet(env.id)?.from).toBe('mac');
  });

  it('keeps the Mac’s set over a cloud run that started before it, and the cloud’s over an older Mac one', async () => {
    const env = await setup();
    const old = store().bundle(env.id)!;
    await macRun(env);
    await env.automations.pass();
    // The Mac replaced the set while that run went: what it saved says nothing now.
    expect(store().keepRun(old, { counted: true, state: [stateFile(env, list('stale'))] })).toBeNull();
    expect(inCloud(env)).toBe(onMac(env));

    // The Mac's run counted, then the cloud ran before the Mac could send.
    env.alerts.delivered = true;
    utimesSync(seenPath(env), new Date(), new Date());
    await macRun(env);
    env.clock.skew += 60_000;
    cloudRun(env, list('newer'));
    await back(env);
    expect(inCloud(env)).toBe(list('newer'));
    expect(onMac(env)).toBe('{"seen": ["mac", "mac"]}');
    // Its next counted run replaces the cloud's set.
    env.clock.skew = 0;
    await macRun(env);
    await env.automations.pass();
    expect(inCloud(env)).toBe(onMac(env));
  });

  it('writes nothing once the person names other state files', async () => {
    const env = await setup();
    env.alerts.delivered = true;
    cloudRun(env, list('cloud'));
    env.write('more.json', '{}\n');
    commitCommandAutomation(prepareCommandAutomation({ ...env.draft, stateFiles: ['seen.json', 'more.json'] }, env.id), env.id);
    await back(env);
    expect(onMac(env)).toBe('{"seen":[]}\n');
    expect(readFileSync(join(env.folder, 'more.json'), 'utf8')).toBe('{}\n');
  });
});
