import { readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { deleteCommandAutomation } from '../../orchestrator/command-runner.js';
import { setCommandEnabled } from '../../store/command-automations.js';
import { setCommandSealProblem } from '../../store/command-definition.js';
import { cloudRunsPath } from '../../store/schedule-cloud.js';
import type { CloudClient } from '../client/cloud-client.js';
import { sendInParts } from '../client/mirror-client.js';
import { admission, admissionKindOf, isHeartbeat } from '../host/host-admission.js';
import { automationStore } from '../host/host-automation-store.js';
import { MacCloudAgent } from '../mac-agent.js';
import { updateMacCloudState } from '../mac-state.js';
import { automationMac } from '../testing/automation-mac.js';
import { startCloudStack, until, type CloudStack } from '../testing/cloud-stack.js';
import { approveAsOwner } from '../testing/flows.js';
import type { AutomationCommand } from './upload-wire.js';

/** F17 slice 4: nothing old comes back, a stop always arrives, and the edges around both. */

describe('F17: old approvals, lost records and stops', { timeout: 60_000 }, () => {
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
    return { mac, env };
  }

  const store = () => automationStore(stack.host);
  const row = () => store().rows()[0]!;
  const held = () => Object.fromEntries(store().bundle(row().id)!.files.map((f) => [f.path.split('/').pop(), Buffer.from(f.bytes, 'base64url').toString()]));
  const cmds = (env: { commands(): Array<Record<string, unknown>> }) => env.commands().map((c) => c.cmd);
  const send = (client: CloudClient, command: unknown) =>
    sendInParts(client, { type: 'automation-part', ok: 'automation-ok' }, [JSON.stringify(command as AutomationCommand)]);
  const soon = () => new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);

  it('takes back no wider approval from an older record file', async () => {
    const { env } = await setup();
    env.write('extra.py', 'EXTRA = 1\n');
    await env.approve({ ...env.cloudDraft, sourceFiles: ['check.py', 'helper.py', 'extra.py'] });
    const older = readFileSync(cloudRunsPath(), 'utf8');
    await env.approve();
    expect(Object.keys(held()).sort()).toEqual(['check.py', 'helper.py', 'seen.json']);

    writeFileSync(cloudRunsPath(), older);
    env.sent.length = 0;
    await env.automations.pass();
    await env.automations.pass();
    // Tried once, refused, and not uploaded again.
    expect(cmds(env).filter((c) => c === 'put')).toHaveLength(1);
    expect(Object.keys(held()).sort()).toEqual(['check.py', 'helper.py', 'seen.json']);
    expect(env.automations.view(env.id)?.status).toContain('Approve its cloud runs again');
  });

  it('still shows as behind for an edit made after an older record of the same approval came back', async () => {
    const { env } = await setup();
    await env.approve();
    const older = readFileSync(cloudRunsPath(), 'utf8');
    await env.approve();
    writeFileSync(cloudRunsPath(), older);
    await env.automations.pass();
    expect(row().macVersion).toBe(row().version);

    env.write('helper.py', 'VALUE = 2\n');
    await env.automations.pass();
    expect(row().macVersion).not.toBe(row().version);
    expect(env.automations.view(env.id)).toMatchObject({ state: 'behind' });
  });

  it('takes a narrower approval and a new one after a stop once a clock that ran ahead is put right', async () => {
    const { env } = await setup();
    env.write('extra.py', 'EXTRA = 1\n');
    env.clock.skew += 30 * 86_400_000;
    await env.approve({ ...env.cloudDraft, sourceFiles: ['check.py', 'helper.py', 'extra.py'] });
    const wider = readFileSync(cloudRunsPath(), 'utf8');
    env.write('helper.py', 'VALUE = 2\n');
    await env.automations.pass();

    env.clock.skew = 0;
    await env.approve();
    // The edit seen while the clock was ahead goes 10 seconds on, not a month on.
    env.clock.skew += 11_000;
    await env.automations.pass();
    expect(held()).toEqual({ 'check.py': expect.any(String), 'helper.py': 'VALUE = 2\n', 'seen.json': expect.any(String) });
    expect(row().ready).toBe(true);

    const narrow = readFileSync(cloudRunsPath(), 'utf8');
    writeFileSync(cloudRunsPath(), wider);
    await env.automations.pass();
    expect(Object.keys(held())).not.toContain('extra.py');

    writeFileSync(cloudRunsPath(), narrow);
    env.automations.stopRuns(env.id);
    await env.automations.pass();
    expect(store().rows()).toEqual([]);
    await env.approve();
    expect(row().ready).toBe(true);
  });

  /** An approval signed with the clock ahead that never reached the host, then the clock put right. */
  async function unsentWider() {
    const { mac, env } = await setup();
    env.write('extra.py', 'EXTRA = 1\n');
    env.clock.skew += 30 * 86_400_000;
    env.fault.drop = (text) => text.includes('"cmd":"put"');
    await env.approve({ ...env.cloudDraft, sourceFiles: ['check.py', 'helper.py', 'extra.py'] });
    env.clock.skew = 0;
    return { mac, env, wider: readFileSync(cloudRunsPath(), 'utf8') };
  }

  it('takes back no stopped approval that the host never had', async () => {
    const { env, wider } = await unsentWider();
    env.fault.drop = undefined;
    env.automations.stopRuns(env.id);
    await env.automations.pass();

    writeFileSync(cloudRunsPath(), wider);
    env.clock.skew += 11_000;
    await env.automations.pass();
    expect(store().rows()).toEqual([]);
    expect(env.automations.view(env.id)?.status).toContain('or a stop, since this one');
  });

  it('signs the approval after a stop later than the stopped one, so the stopped one cannot replace it', async () => {
    const { env, wider } = await unsentWider();
    env.fault.drop = (text) => text !== '';
    env.automations.stopRuns(env.id);
    await env.automations.pass();
    env.fault.drop = undefined;
    await env.approve();
    expect(row().ready).toBe(true);

    writeFileSync(cloudRunsPath(), wider);
    await env.automations.pass();
    await env.automations.pass();
    expect(Object.keys(held()).sort()).toEqual(['check.py', 'helper.py', 'seen.json']);
  });

  it('asks the host for nothing about automations from a Mac that did not set it up', async () => {
    const { env } = await setup();
    await env.approve();
    updateMacCloudState((s) => ({ ...s, ownerBound: undefined }), env.cloudDir);
    env.automations.reset();
    env.sent.length = 0;
    await env.automations.pass();
    setCommandEnabled(env.id, false);
    expect(env.automations.pending()).toBe(false);
    await env.automations.pass();
    expect(env.sent.map((m) => m.type).filter((type) => type.startsWith('automation-'))).toEqual([]);
  });

  it('does not send a set again that the host calls old', async () => {
    const { env } = await setup();
    await env.approve();
    env.write('helper.py', 'VALUE = 2\n');
    await env.automations.pass();
    // A later set the host takes after this Mac last heard from it.
    const path = join(stack.host.store.dir, 'automation-floor.json');
    const floors = JSON.parse(readFileSync(path, 'utf8')) as Record<string, { setAt: number }>;
    for (const floor of Object.values(floors)) floor.setAt = Date.now() + 86_400_000;
    writeFileSync(path, JSON.stringify(floors));
    env.clock.skew += 11_000;
    env.sent.length = 0;
    for (let i = 0; i < 3; i += 1) await env.automations.pass();
    expect(cmds(env).filter((c) => c === 'version' || c === 'keys')).toEqual(['version']);
    expect(env.automations.view(env.id)?.status).toContain('newer set');
  });

  it('stops, pauses and deletes after the data folder’s path changed', async () => {
    const { env } = await setup();
    await env.approve();
    updateMacCloudState((s) => ({ ...s, automationsHome: '/Users/example/moved' }), env.cloudDir);
    setCommandEnabled(env.id, false);
    expect(env.automations.pending()).toBe(true);
    await env.automations.pass();
    expect(row().paused).toBe(true);
    env.automations.stopRuns(env.id);
    await env.automations.pass();
    expect(store().rows()).toEqual([]);
  });

  it('says why it paused when the app key cannot be read', async () => {
    const { env } = await setup();
    await env.approve();
    setCommandSealProblem('Sideboard cannot read its app key.');
    await env.automations.pass();
    expect(env.automations.view(env.id)?.status).toBe('Paused in your cloud. Sideboard cannot read its app key.');
  });

  it('takes back no stopped approval, and a new one after the stop works', async () => {
    const { env } = await setup();
    await env.approve();
    const older = readFileSync(cloudRunsPath(), 'utf8');
    env.automations.stopRuns(env.id);
    await env.automations.pass();

    writeFileSync(cloudRunsPath(), older);
    await env.automations.pass();
    expect(store().rows()).toEqual([]);
    expect(env.automations.view(env.id)?.status).toContain('or a stop, since this one');

    await env.approve();
    expect(row().ready).toBe(true);
  });

  it('takes no upload a second time, whether the automation is still there or removed', async () => {
    const { mac, env } = await setup();
    await env.approve();
    const put = env.commands().find((c) => c.cmd === 'put')!;
    env.write('helper.py', 'VALUE = 2\n');
    await env.automations.pass();
    env.clock.skew += 11_000;
    env.sent.length = 0;
    await env.automations.pass();
    const version = env.commands()[0]!;
    env.write('helper.py', 'VALUE = 3\n');
    await env.automations.pass();
    env.clock.skew += 11_000;
    await env.automations.pass();
    const now = row().version;

    await expect(send(mac, put)).rejects.toThrow(/newer set/);
    await expect(send(mac, version)).rejects.toThrow(/newer set/);
    expect(row()).toMatchObject({ version: now, ready: true });
    expect(held()['helper.py']).toBe('VALUE = 3\n');

    env.automations.stopRuns(env.id);
    await env.automations.pass();
    await expect(send(mac, put)).rejects.toThrow(/or a stop, since this one/);
    expect(store().rows()).toEqual([]);
  });

  it('removes the host’s copy when the record file is lost or unreadable, so pause and delete still land', async () => {
    const { env } = await setup();
    await env.approve();
    rmSync(cloudRunsPath());
    setCommandEnabled(env.id, false);
    expect(env.automations.pending()).toBe(true);
    await env.automations.pass();
    expect(store().rows()).toEqual([]);
    expect(store().keyValue(env.id, 'SUPABASE_ACCESS_TOKEN')).toBeNull();

    setCommandEnabled(env.id, true);
    await env.approve();
    expect(row().ready).toBe(true);
    writeFileSync(cloudRunsPath(), '{ not json');
    deleteCommandAutomation(env.id);
    await env.automations.pass();
    expect(store().rows()).toEqual([]);
  });

  it('leaves the host’s copies alone from another copy of Sideboard on the same Mac', async () => {
    const { env } = await setup();
    await env.approve();
    const mine = process.env.SIDEBOARD_APP_DATA!;
    process.env.SIDEBOARD_APP_DATA = join(mine, '..', 'other-copy');
    env.sent.length = 0;
    env.automations.reset();
    await env.automations.pass();
    expect(cmds(env)).toEqual([]);
    expect(env.automations.pending()).toBe(false);
    expect(store().rows()).toHaveLength(1);
    process.env.SIDEBOARD_APP_DATA = mine;
  });

  it('has a pause, a delete and a stop to send before a quit', async () => {
    const { env } = await setup();
    await env.approve();
    setCommandEnabled(env.id, false);
    expect(env.automations.pending()).toBe(true);
    await env.automations.flush();
    expect(row().paused).toBe(true);
    expect(env.automations.pending()).toBe(false);

    setCommandEnabled(env.id, true);
    await env.automations.flush();
    env.automations.stopRuns(env.id);
    // The stop starts a pass of its own; before it has run, the quit still has it to send.
    expect(env.automations.pending()).toBe(true);
    await env.automations.flush();
    expect(store().rows()).toEqual([]);

    await env.approve();
    deleteCommandAutomation(env.id);
    expect(env.automations.pending()).toBe(true);
    await env.automations.flush();
    expect(store().rows()).toEqual([]);
    expect(env.automations.pending()).toBe(false);
  });

  it('sends a file dated in the future once it has been seen unchanged for 10 seconds', async () => {
    const { env } = await setup();
    const ahead = new Date(Date.now() + 86_400_000);
    utimesSync(join(env.folder, 'check.py'), ahead, ahead);
    await env.approve();
    expect(store().rows()).toEqual([]);
    env.clock.skew += 11_000;
    await env.automations.pass();
    expect(row().ready).toBe(true);

    utimesSync(env.write('helper.py', 'VALUE = 2\n'), ahead, ahead);
    await env.automations.pass();
    env.clock.skew += 11_000;
    await env.automations.pass();
    expect(held()['helper.py']).toBe('VALUE = 2\n');
  });

  it.each(['Lock', 'a removed host'])('drops the key warnings after %s', async (how) => {
    const { mac, env } = await setup();
    await env.approve({ ...env.cloudDraft, keyExpiry: { SUPABASE_ACCESS_TOKEN: soon() } });
    const agent = new MacCloudAgent({ relayUrl: stack.relayUrl, accountToken: stack.macToken, dir: env.cloudDir });
    closers.push(() => agent.stop());
    const inner = agent as unknown as { client: CloudClient; followForgotten(): void };
    inner.client = mac;
    expect(agent.cloudRuns.warnings()).toHaveLength(1);
    if (how === 'Lock') await agent.lockMyCloud();
    else inner.followForgotten();
    expect(agent.cloudRuns.warnings()).toEqual([]);
    expect(agent.cloudRuns.view(env.id)).toBeNull();
  });

  it('tells a Mac that may not approve before there is anything to confirm', async () => {
    const { env } = await setup();
    updateMacCloudState((s) => ({ ...s, ownerBound: undefined }), env.cloudDir);
    expect(() => env.automations.prepare(env.id, env.cloudDraft)).toThrow(/Only the Mac that set up your cloud/);
  });
});

describe('F17: the upload is not a heartbeat', () => {
  it('takes no upload on a draining host, though the firing claims pass', () => {
    const passes = (type: string) => admission('draining', admissionKindOf(type), { admitted: isHeartbeat(type) }).allow;
    expect(['automation-part', 'automation-list'].map(passes)).toEqual([false, false]);
    expect(passes('automation-claim')).toBe(true);
  });
});
