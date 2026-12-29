import { randomBytes } from 'node:crypto';
import { existsSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { commitCommandAutomation, deleteCommandAutomation, prepareCommandAutomation } from '../../orchestrator/command-runner.js';
import { getCommandAutomation, setCommandEnabled } from '../../store/command-automations.js';
import { setCommandSealKey, type CommandDraft } from '../../store/command-definition.js';
import { cloudRunsRecord, putCloudRunsRecord } from '../../store/schedule-cloud.js';
import { lockCloud } from '../client/client-flows.js';
import type { CloudClient } from '../client/cloud-client.js';
import { sendInParts } from '../client/mirror-client.js';
import { generateSigningKeyPair } from '../keys.js';
import { automationStore } from '../host/host-automation-store.js';
import { automationMac } from '../testing/automation-mac.js';
import { macCloudAlerts } from './mac-alerts.js';
import { canary, startCloudStack, until, type CloudStack } from '../testing/cloud-stack.js';
import { addPhone, approveAsOwner } from '../testing/flows.js';
import { diskBytes } from '../testing/mirror-mac.js';
import { macZone } from './schedule-zone.js';
import { signGrant, signSet, sourceHashes, versionOf } from './grant.js';
import { AUTOMATIONS_FEATURE, type AutomationFile } from './types.js';
import { isBehind, type AutomationCommand } from './upload-wire.js';

/**
 * F17 slice 4 (docs/system/cloud-automations-grant.md): a real relay and cloud
 * host, the owner Mac's approval and sync over a real session. Stand-in scripts
 * and canary keys only.
 */

const b64 = (text: string) => Buffer.from(text).toString('base64url');
const text = (file: AutomationFile) => Buffer.from(file.bytes, 'base64url').toString();

describe('F17: what a cloud run needs', { timeout: 60_000 }, () => {
  let stack: CloudStack;
  const closers: (() => void)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) close();
    await stack?.close();
  });

  async function setup(opts: { automations?: boolean } = {}) {
    stack = await startCloudStack();
    await stack.startHost(opts.automations === false ? { lists: [] } : {});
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
  const held = () => Object.fromEntries(store().bundle(row().id)!.files.map((f) => [f.path.split('/').pop(), text(f)]));
  const cmds = (env: { commands(): Array<Record<string, unknown>> }) => env.commands().map((c) => c.cmd);

  it('sends the approved files, state and keys, and nothing beside them', async () => {
    const { env } = await setup();
    const beside = canary();
    env.write('secrets.env', `TOKEN=${beside}\n`);
    env.write('notes.py', `# ${beside}\n`);
    await env.approve();

    expect(store().list().map((g) => g.name)).toEqual(['Stand-in check']);
    expect(held()).toEqual({ 'check.py': 'import helper\nprint("OK")\n', 'helper.py': 'VALUE = 1\n', 'seen.json': '{"seen":[]}\n' });
    expect(store().keyValue(env.id, 'SUPABASE_ACCESS_TOKEN')).toBe(env.token);
    expect(store().keyValue(env.id, 'OTHER')).toBeNull();
    expect(JSON.stringify(store().bundle(env.id))).not.toContain(env.token);
    expect(env.automations.view(env.id)).toMatchObject({ state: 'untried', status: 'Sent. Not yet run in your cloud.', changes: [] });

    // Nothing of an unnamed file leaves the Mac, as text or encoded.
    const wire = JSON.stringify(env.sent) + JSON.stringify(env.commands().map((c) => (c.files as AutomationFile[] | undefined)?.map(text)));
    expect(wire).not.toContain(beside);
    expect(wire).not.toContain('secrets.env');
    expect(wire).not.toContain('notes.py');
    // Neither the key nor the script is readable on the host's volume, or in what the relay logged.
    const disk = diskBytes(stack.dataDir).toString('latin1');
    for (const secret of [env.token, 'import helper', 'seen.json', b64('VALUE = 1\n')]) expect(disk).not.toContain(secret);
    expect(stack.relayLog.join('\n')).not.toContain(env.token);
  });

  it('sends an edit with no tap, as one signed set, once it has been still for 10 seconds', async () => {
    const { env } = await setup();
    await env.approve();
    const first = row().version;
    env.sent.length = 0;

    env.clock.skew = 0;
    env.write('helper.py', 'VALUE = 2\n');
    await env.automations.pass();
    // At once: only the hash, so the cloud knows it is behind.
    expect(cmds(env)).toEqual(['seen']);
    expect(isBehind(row())).toBe(true);
    expect(row().version).toBe(first);
    expect(held()['helper.py']).toBe('VALUE = 1\n');
    expect(env.automations.view(env.id)).toMatchObject({ state: 'behind' });

    env.clock.skew = 11_000;
    env.sent.length = 0;
    await env.automations.pass();
    expect(cmds(env)).toEqual(['version']);
    const sent = env.commands()[0]!;
    expect((sent.files as AutomationFile[]).map((f) => f.path.split('/').pop()).sort()).toEqual(['check.py', 'helper.py']);
    expect(row().version).not.toBe(first);
    expect(isBehind(row())).toBe(false);
    expect(held()['helper.py']).toBe('VALUE = 2\n');
    expect(env.automations.view(env.id)).toMatchObject({ state: 'untried' });
  });

  it('on a sleep notice sends a still set, and only the hash of one still changing', async () => {
    const { env } = await setup();
    await env.approve();

    // Edited just before the lid shuts.
    env.clock.skew = 0;
    env.write('helper.py', 'VALUE = 3\n');
    expect(env.automations.pending()).toBe(true);
    env.sent.length = 0;
    await env.automations.flush();
    expect(cmds(env)).toEqual(['seen']);
    expect(isBehind(row())).toBe(true);
    // Nothing more to say until it is still.
    expect(env.automations.pending()).toBe(false);

    // Edited long enough ago, and never looked at since: the notice carries it.
    env.write('helper.py', 'VALUE = 4\n');
    env.clock.skew = 0;
    await env.automations.flush();
    env.clock.skew = 11_000;
    env.sent.length = 0;
    expect(env.automations.pending()).toBe(true);
    await env.automations.flush();
    expect(cmds(env)).toEqual(['version']);
    expect(held()['helper.py']).toBe('VALUE = 4\n');
    expect(env.automations.pending()).toBe(false);
  });

  it('shows a set that never arrived as behind, and sends it later', async () => {
    const { env } = await setup();
    await env.approve();
    env.fault.drop = (command) => command.includes('"cmd":"version"');
    env.write('check.py', 'print("OK again")\n');
    await env.automations.pass();
    env.clock.skew += 11_000;
    await env.automations.pass();
    expect(isBehind(row())).toBe(true);
    expect(held()['check.py']).toBe('import helper\nprint("OK")\n');
    expect(env.automations.view(env.id)).toMatchObject({ state: 'behind', status: expect.stringContaining('the connection dropped') });

    env.fault.drop = undefined;
    await env.automations.pass();
    expect(isBehind(row())).toBe(false);
    expect(held()['check.py']).toBe('print("OK again")\n');
  });

  it('says it is behind when a named file can no longer be sent, and keeps the last set', async () => {
    const { env } = await setup();
    await env.approve();
    const outside = env.write('elsewhere.txt', 'other\n');
    unlinkSync(join(env.folder, 'helper.py'));
    symlinkSync(outside, join(env.folder, 'helper.py'));
    await env.automations.pass();
    env.clock.skew += 11_000;
    env.sent.length = 0;
    await env.automations.pass();
    expect(cmds(env)).toEqual(['seen']);
    expect(isBehind(row())).toBe(true);
    expect(held()['helper.py']).toBe('VALUE = 1\n');
    expect(env.automations.view(env.id)?.status).toContain('link is never followed');
  });

  it('names the time zone of a clock schedule, which the host cannot guess', async () => {
    const { env } = await setup();
    commitCommandAutomation(prepareCommandAutomation({ ...env.draft, when: { kind: 'cron', expr: '0 9 * * *' } }, env.id), env.id);
    await env.approve();
    expect(store().list()[0]!.when).toMatchObject({ kind: 'cron', tz: macZone() });
    expect(env.automations.view(env.id)).toMatchObject({ state: 'untried', changes: [] });
  });

  it('refuses a vendor key that was typed as a plain variable', async () => {
    const { env } = await setup();
    commitCommandAutomation(prepareCommandAutomation({ ...env.draft, variables: { VERCEL_TOKEN: canary() } }, env.id), env.id);
    await expect(env.approve()).rejects.toThrow(/VERCEL_TOKEN is a key/);
    expect(store().list()).toEqual([]);
  });

  it('waits for the person for a new command, variable, key, chat or file', async () => {
    const { env } = await setup();
    await env.approve();
    const approved = store().list()[0]!;
    const save = (over: Partial<CommandDraft>) =>
      commitCommandAutomation(prepareCommandAutomation({ ...env.draft, ...over }, env.id), env.id);
    env.write('extra.py', 'EXTRA = 1\n');
    save({
      command: 'python3 -u check.py --all',
      variables: { REGION: 'north' },
      threadId: env.other.id,
      keys: [{ name: 'SUPABASE_ACCESS_TOKEN' }, { name: 'VERCEL_TOKEN', value: canary() }],
    });
    env.clock.skew += 11_000;
    env.sent.length = 0;
    await env.automations.pass();

    expect(store().list()).toEqual([approved]);
    expect(store().keyValue(env.id, 'VERCEL_TOKEN')).toBeNull();
    expect(Object.keys(held()).sort()).toEqual(['check.py', 'helper.py', 'seen.json']);
    expect(cmds(env)).not.toContain('put');
    const view = env.automations.view(env.id)!;
    expect(view.changes.map((line) => line.split(':')[0])).toEqual(['Command', 'Variables', 'Chat', 'Keys']);

    // An edit to an approved file still goes, under the approved limits.
    env.write('check.py', 'print("OK edited")\n');
    env.clock.skew += 11_000;
    await env.automations.pass();
    env.clock.skew += 11_000;
    await env.automations.pass();
    expect(held()['check.py']).toBe('print("OK edited")\n');
    expect(store().list()[0]!.command).toBe(approved.command);

    // The person approves again, naming the new file and the new key's limits.
    await env.approve({
      ...env.cloudDraft,
      sourceFiles: ['check.py', 'helper.py', 'extra.py'],
      limits: { ...env.cloudDraft.limits, vercel: { teamId: 'team_example', projects: ['prj_example'], maxWindowMinutes: 60 } },
      keyExpiry: { ...env.cloudDraft.keyExpiry, VERCEL_TOKEN: '2099-01-01' },
    });
    expect(store().list()[0]!.command).toBe('python3 -u check.py --all');
    expect(Object.keys(held()).sort()).toEqual(['check.py', 'extra.py', 'helper.py', 'seen.json']);
    expect(store().keyValue(env.id, 'VERCEL_TOKEN')).not.toBeNull();
  });

  it('pauses with no approval when the automation is turned off, and deletes the copy with the automation', async () => {
    const { env } = await setup();
    await env.approve();
    setCommandEnabled(env.id, false);
    env.sent.length = 0;
    await env.automations.pass();
    expect(cmds(env)).toEqual(['pause']);
    expect(store().list()).toEqual([]);
    expect(store().bundle(env.id)).toBeNull();
    expect(store().keyValue(env.id, 'SUPABASE_ACCESS_TOKEN')).toBeNull();
    expect(env.automations.view(env.id)).toMatchObject({ state: 'paused' });

    // A row edited outside Sideboard cannot resume it.
    setCommandSealKey(randomBytes(32));
    const path = join(process.env.SIDEBOARD_APP_DATA!, 'command-automations.json');
    const rows = JSON.parse((await import('node:fs')).readFileSync(path, 'utf8')) as Array<{ enabled: boolean }>;
    (await import('node:fs')).writeFileSync(path, JSON.stringify(rows.map((r) => ({ ...r, enabled: true }))));
    env.sent.length = 0;
    await env.automations.pass();
    expect(row().paused).toBe(true);

    deleteCommandAutomation(env.id);
    await env.automations.pass();
    expect(store().rows()).toEqual([]);
    expect(cloudRunsRecord(env.id)).toBeNull();
  });

  it('stops cloud runs when asked', async () => {
    const { env } = await setup();
    await env.approve();
    env.automations.stopRuns(env.id);
    await env.automations.pass();
    expect(store().rows()).toEqual([]);
    expect(env.automations.view(env.id)).toMatchObject({ state: 'off' });
    expect(getCommandAutomation(env.id)).not.toBeNull();
  });

  it('sends nothing from an approval that was edited on disk, and pauses the copy', async () => {
    const { env } = await setup();
    await env.approve();
    const secret = env.write('private.txt', `${canary()}\n`);
    const record = cloudRunsRecord(env.id)!;
    record.approval!.grant.sourceFiles.push(secret);
    putCloudRunsRecord(record);
    env.clock.skew += 11_000;
    env.sent.length = 0;
    await env.automations.pass();
    expect(cmds(env)).toEqual(['pause']);
    expect(store().list()).toEqual([]);
    expect(env.automations.view(env.id)?.status).toBe('Paused in your cloud. Approve its cloud runs again');
  });

  it('sends nothing the app did not approve, even signed with this Mac’s own key', async () => {
    const { mac, env } = await setup();
    await env.approve();
    const secret = env.write('private.txt', `${canary()}\n`);
    const record = cloudRunsRecord(env.id)!;
    // What a shell that can read the device key could write.
    const grant = { ...record.approval!.grant, sourceFiles: [...record.approval!.grant.sourceFiles, secret].sort() };
    putCloudRunsRecord({ ...record, approval: signGrant(mac.device, { grant, host: mac.hostKey!, at: Date.now() }) });
    env.clock.skew += 11_000;
    env.sent.length = 0;
    await env.automations.pass();
    expect(cmds(env)).toEqual(['pause']);
    expect(store().list()).toEqual([]);
  });

  it('takes nothing that the owner Mac did not sign, or that is not the approved list', async () => {
    const { mac, env } = await setup();
    await env.approve();
    const grant = store().list()[0]!;
    const files = store().bundle(env.id)!.files;
    const send = (client: CloudClient, command: AutomationCommand) =>
      sendInParts(client, { type: 'automation-part', ok: 'automation-ok' }, [JSON.stringify(command)]);
    const sources = files.filter((f) => f.role === 'source');
    const signedSet = (list: AutomationFile[], device = mac.device) =>
      signSet(device, { id: env.id, version: versionOf(grant, sourceHashes(list)), host: mac.hostKey!, at: 1 });

    // Another key's approval, a wider grant under a signature for this one, and files nobody approved.
    const stranger = generateSigningKeyPair();
    const wider = { ...grant, sourceFiles: [...grant.sourceFiles, join(env.folder, 'x.py')].sort() };
    const good = signGrant(mac.device, { grant, host: mac.hostKey!, at: 1 });
    for (const approval of [signGrant(stranger, { grant, host: mac.hostKey!, at: 1 }), { ...good, grant: wider }]) {
      await expect(send(mac, { cmd: 'put', approval, set: signedSet(sources), files, keys: {}, paused: false })).rejects.toThrow(/not signed by the owner Mac/);
    }
    const extra: AutomationFile = { path: join(env.folder, 'x.py'), role: 'source', mtimeMs: 1, bytes: b64('x') };
    await expect(send(mac, { cmd: 'version', set: signedSet([...sources, extra]), files: [...sources, extra] })).rejects.toThrow(/not the approved ones/);
    const changed = sources.map((f) => ({ ...f, bytes: b64('print("swapped")\n') }));
    await expect(send(mac, { cmd: 'version', set: signedSet(sources), files: changed })).rejects.toThrow(/not signed/);
    await expect(send(mac, { cmd: 'version', set: signedSet(changed, stranger), files: changed })).rejects.toThrow(/not signed/);
    expect(held()['check.py']).toBe('import helper\nprint("OK")\n');

    // An enrolled phone reads and writes nothing.
    const phone = await addPhone(stack, mac);
    closers.push(() => phone.close());
    await expect(phone.request({ type: 'automation-list' }, ['automation-rows'])).rejects.toThrow(/only the owner Mac/);
    await expect(send(phone, { cmd: 'remove', id: env.id, at: 1 })).rejects.toThrow(/only the owner Mac/);
    expect(store().rows()).toHaveLength(1);
  });

  it('keeps the state the cloud has once it has one, and takes only the named data files', async () => {
    const { env } = await setup();
    await env.approve();
    const seen = store().bundle(env.id)!.files.find((f) => f.role === 'state')!;
    store().putState(env.id, [{ ...seen, bytes: b64('{"seen":["a"]}') }]);
    expect(held()['seen.json']).toBe('{"seen":["a"]}');
    await env.approve({ ...env.cloudDraft, safeToRunTwice: false });
    expect(held()['seen.json']).toBe('{"seen":["a"]}');

    expect(() => store().putState(env.id, [{ ...seen, path: join(env.folder, 'check.py') }])).toThrow(/not the approved ones/);
    expect(() => store().putState(env.id, [{ ...seen, bytes: b64('#!/bin/sh\n') }])).toThrow(/data only/);
    expect(() => store().putState(env.id, [{ ...seen, bytes: Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64url') }])).toThrow(/too large/);
    expect(() => store().putState(env.id, [])).toThrow(/not the approved ones/);
    expect(held()['seen.json']).toBe('{"seen":["a"]}');
  });

  it('releases no key while the host is in hold, and Lock deletes the copy', async () => {
    const { mac, env } = await setup();
    await env.approve();
    // A restarted host: no device has attested yet.
    mac.close();
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'host merged');
    expect(stack.host.hostState).toBe('hold');
    expect(store().keyValue(env.id, 'SUPABASE_ACCESS_TOKEN')).toBeNull();

    const back = stack.client({ store: { load: () => mac.state, save: () => undefined }, autoResume: true });
    closers.push(() => back.close());
    await back.connect();
    await back.resume();
    await until(() => stack.host.hostState === 'serving', 5000, 'serving');
    expect(store().keyValue(env.id, 'SUPABASE_ACCESS_TOKEN')).toBe(env.token);

    await lockCloud(back);
    await until(() => !existsSync(join(stack.dataDir, 'automations')), 5000, 'copy deleted');
    expect(existsSync(join(stack.dataDir, 'automation.key'))).toBe(false);
  });

  it('says it cannot reach the cloud while it cannot, and nothing about a cloud that was locked or removed', async () => {
    const { mac, env } = await setup();
    await env.approve({ ...env.cloudDraft, safeToRunTwice: false });
    env.automations.stop();
    mac.close();
    expect(env.automations.view(env.id)).toMatchObject({ state: 'unreached', status: expect.stringContaining('may wait here too') });

    let time = Date.now();
    const notices = async () => {
      const alerts = macCloudAlerts({ client: () => null, dir: () => env.cloudDir, now: () => time, everyMs: 0 });
      const said: string[] = [];
      for (let i = 0; i <= 16; i++, time += 60_000) {
        await alerts.pass();
        said.push(...alerts.takeNotifications().map((n) => n.body));
      }
      return said;
    };
    // Not ticked safe to run twice: this Mac holds it too.
    expect(await notices()).toEqual(['Automations that also run in your cloud may be waiting on this Mac too, unless ticked safe to run twice.']);
    env.automations.hostGone();
    expect(await notices()).toEqual([]);
  });

  it('shows and sends nothing while the host does not list automations', async () => {
    const { mac, env } = await setup({ automations: false });
    expect(env.automations.available()).toBe(false);
    expect(env.automations.view(env.id)).toBeNull();
    expect(() => env.automations.prepare(env.id, env.cloudDraft)).toThrow(/cannot run automations/);
    await env.automations.pass();
    expect(env.sent.filter((m) => String(m.type).startsWith('automation'))).toEqual([]);
    await expect(mac.request({ type: 'automation-list' }, ['automation-rows'])).rejects.toThrow(/unknown operation/);
    expect((await mac.request({ type: 'status' }, ['status'])).features).toBeUndefined();
    expect(AUTOMATIONS_FEATURE).toBe('automations');
  });
});
