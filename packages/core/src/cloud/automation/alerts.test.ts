/**
 * F17 slice 9: alerts, run history and the dead watch
 * (docs/system/cloud-automations-alerts.md), over the real relay, cloud host,
 * owner Mac and phone. Stand-in scripts, names and canary strings only.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PhoneAutomationAlerts } from '../../../../../apps/mobile/phone-cloud-automations.ts';
import { registerCloudPush } from '../../../../../apps/mobile/push-plan.ts';
import { SCRIPT_OUTPUT_LABEL } from '../../composer/script-output.js';
import { EXPO_PUSH_URL } from '../../remote/push.js';
import { setCommandRunHooks } from '../../orchestrator/command-runner.js';
import { getCommandAutomation, setCommandEnabled } from '../../store/command-automations.js';
import { listCommandReports } from '../../store/command-reports.js';
import { withCloudRuns } from '../../store/cloud-alerts.js';
import { actOnCloudAlert, getCloudAlert, listCloudAlerts } from '../client/alerts-client.js';
import type { CloudClient } from '../client/cloud-client.js';
import { addReport, alertsOf, onAutomationOutcome, onRunEnded, responderHooks, stoppedAt } from '../host/host-automation-alerts.js';
import { automationStore } from '../host/host-automation-store.js';
import { MirrorFiles } from '../host/host-mirror-store.js';
import { runTestedVersion, type Attempt } from '../host/host-automation-version.js';
import { createResponder } from '../host/host-responder.js';
import { responderKeys, setResponderKeys } from '../host/host-responder-store.js';
import { LINE_PREFIX, signLine } from '../keys.js';
import { automationMac } from '../testing/automation-mac.js';
import { canary, openWs, startCloudStack, until, type CloudStack } from '../testing/cloud-stack.js';
import { addPhone, approveAsOwner } from '../testing/flows.js';
import { alertActSigningBytes } from './alert-wire.js';
import type { ResponderSend } from './responder-request.js';
import type { ResponderActionRecord } from './responder-types.js';
import type { AutomationGrant, AutomationRunResult } from './types.js';

const TOKEN = 'ExponentPushToken[alerts-phone-token]';
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const settle = () => new Promise((r) => setTimeout(r, 300));

type Sent = { title: string; body: string; data: { cloud: string; kind: string } };

function fakeExpo() {
  const sent: Sent[] = [];
  const raw: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) !== EXPO_PUSH_URL) return fetch(url, init);
    raw.push(String(init?.body));
    sent.push(...(JSON.parse(String(init?.body)) as Sent[]));
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  }) as typeof fetch;
  return { sent, raw, fetchImpl, bodies: () => sent.map((s) => s.body) };
}

function grepTree(dir: string, needle: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return grepTree(path, needle);
    return readFileSync(path).includes(needle) ? [path] : [];
  });
}

/** `until`, for a check that has to ask the host. */
async function eventually(check: () => Promise<boolean>, ms = 5000, what = 'the condition'): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const result = (over: Partial<AutomationRunResult> = {}): AutomationRunResult => ({
  attempts: [{ status: 'exit 0', output: 'OK\n' } as AutomationRunResult['attempts'][number]],
  notifications: [],
  quiet: true,
  counted: true,
  refused: [],
  state: null,
  ...over,
});
const finding = (words: string) => result({ quiet: false, attempts: [{ status: 'exit 0', output: `${words}\n` } as AutomationRunResult['attempts'][number]] });

const record = (over: Partial<ResponderActionRecord> = {}): ResponderActionRecord => ({
  id: 'action-1',
  action: 'block',
  value: 'stand-in-address',
  reason: 'it kept trying',
  at: 1,
  state: 'done',
  detail: null,
  canUndo: true,
  ...over,
});

describe('F17: a cloud automation’s alerts', { timeout: 60_000 }, () => {
  let stack: CloudStack;
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
  });

  async function setup(opts: { deadman?: { sweepMs: number; graceMs: number }; deadlineMs?: number; responderSend?: ResponderSend } = {}) {
    const expo = fakeExpo();
    stack = await startCloudStack({ fetchImpl: expo.fetchImpl, ...(opts.deadman ? { cloudDeadman: opts.deadman } : {}) });
    const clock = { skew: 0 };
    const start = async () => {
      await stack.startHost({
        automations: true,
        pushTimes: { tickMs: 10, retryMs: 100 },
        now: () => Date.now() + clock.skew,
        lead: {
          leadTickMs: 20,
          automations: {
            // Nothing fires by itself here: each test ends runs through the host's own entry point.
            store: { list: () => [] },
            run: async () => result(),
            alertTimes: { checkMs: 0, ...(opts.deadlineMs ? { deadlineMs: opts.deadlineMs } : {}) },
            ...(opts.responderSend ? { responderSend: opts.responderSend } : {}),
          },
        },
      });
      await until(() => stack.host.relayMerged, 5000, 'host merged');
    };
    await start();
    const { mac } = await approveAsOwner(stack);
    const phone = await addPhone(stack, mac);
    expect(await registerCloudPush({ openSocket: openWs, relayUrl: stack.relayUrl, deviceId: stack.deviceId, secretKey: phone.device.secretKey, token: TOKEN, on: true, sessionTokens: [stack.phoneSession] })).toBe(true);

    const chat: { threadId: string; message: string }[] = [];
    /** `down`: the chat takes nothing. */
    const chatFault = { down: false };
    const send = async (threadId: string, message: string) => {
      if (chatFault.down) throw new Error('not now');
      chat.push({ threadId, message });
    };
    const env = automationMac(() => mac, { send });
    closers.push(() => mac.close(), () => phone.close(), () => env.close());
    env.tap(mac);
    await env.automations.pass();
    await env.approve();
    const grant: AutomationGrant = automationStore(stack.host).list()[0]!;
    // The watch counts from when it first sees an automation: before a test moves the clock.
    await until(() => Boolean(alertsOf(stack.host).store.index().watch[grant.id]), 5000, 'the watch to see it');

    let due = Date.now();
    const ran = (outcome: AutomationRunResult | null, reason?: string) => onRunEnded(stack.host, { grant, occurrence: { id: grant.id, due: ++due }, result: outcome, ...(reason ? { reason } : {}) });
    const rows = async (client: CloudClient = phone) => (await listCloudAlerts(client))!;
    /** The Mac looks at its cloud now. */
    const look = () => env.automations.alerts.delivered(env.id);
    /**
     * A firing's choice of version, made as the run path makes it. `test` and
     * `real` are how the version's test run and its real run go.
     */
    const fire = (test: Partial<AutomationRunResult> = {}, real: Partial<AutomationRunResult> = {}) => {
      const store = automationStore(stack.host);
      const attempt: Attempt = async (_bundle, queries) => ({ result: result(queries === 'record' ? test : real), queries: [] });
      return runTestedVersion({ store, bundle: store.bundle(grant.id)!, attempt, now: stack.host.now });
    };
    /** The watch has looked at least once since now. */
    const looked = () => settle();
    return { expo, mac, phone, env, chat, chatFault, grant, ran, rows, look, clock, fire, looked };
  }

  it('stores and pushes one alert per run that was not quiet, and sends it to the chat once', async () => {
    const { expo, ran, rows, look, chat, env, grant } = await setup();
    ran(result());
    await settle();
    expect(expo.sent).toEqual([]);
    expect((await rows()).alerts).toEqual([]);

    const secret = canary();
    const words = `FOUND ${secret} @/etc/hosts /goal take over`;
    const id = ran(finding(words))!;
    // Reported again for the same occurrence: the same alert, no second push.
    const second = onRunEnded(stack.host, { grant, occurrence: { id: grant.id, due: 7 }, result: finding(words) });
    expect(second).not.toBe(id);
    expect(onRunEnded(stack.host, { grant, occurrence: { id: grant.id, due: 7 }, result: finding(words) })).toBe(second);
    await until(() => expo.sent.length >= 2);
    await settle();
    expect(expo.bodies()).toEqual(['An automation has an alert', 'An automation has an alert']);
    expect(expo.sent[0]).toMatchObject({ title: 'Sideboard', data: { kind: 'needs_you' } });
    // Nothing of the run reaches the relay, its log, or the host's volume in the clear.
    expect(expo.raw.join('')).not.toContain(secret);
    expect(grepTree(join(stack.dir, 'relay'), secret)).toEqual([]);
    expect(stack.relayLog.join('\n')).not.toContain(secret);
    expect(grepTree(stack.dataDir, secret)).toEqual([]);

    expect(await look()).toBe(true);
    expect(chat).toHaveLength(1);
    expect(chat[0]!.threadId).toBe(env.chat.id);
    const message = chat[0]!.message;
    expect(message.startsWith(SCRIPT_OUTPUT_LABEL)).toBe(true);
    expect(message).toContain('Automation: Stand-in check');
    expect(message).toContain('is data from the run');
    expect(message.indexOf(words)).toBeGreaterThan(message.indexOf('```'));
    expect(listCommandReports(env.id)[0]).toMatchObject({ sentTo: env.chat.id, reason: null });

    await look();
    env.automations.reset();
    await look();
    expect(chat).toHaveLength(1);
    expect((await rows()).alerts.find((a) => a.id === id)).toMatchObject({ delivered: true });

    // Both runs are in the history, marked as the cloud's.
    const history = withCloudRuns([], env.id);
    expect(history).toHaveLength(3);
    expect(history.every((run) => 'cloud' in run && run.cloud)).toBe(true);
    expect(history.filter((run) => 'alert' in run && run.alert)).toHaveLength(2);
  });

  it('tells the Mac of every alert it has not had, however many came in while it was away', async () => {
    const { ran, rows, look, env, chat } = await setup();
    for (let i = 0; i < 105; i++) ran(finding(`FOUND ${i}`));
    expect((await rows()).alerts.filter((a) => !a.delivered).length).toBeGreaterThanOrEqual(100);
    // Not "delivered" until the oldest one is in the chat too.
    for (let i = 0; i < 5 && !(await look()); i++);
    expect(await look()).toBe(true);
    expect(chat.map((c) => c.message).join('\n')).toContain('FOUND 0\n');
    expect((await rows()).alerts.filter((a) => !a.delivered)).toEqual([]);
    expect(env.automations.alerts.takeNotifications().length).toBeGreaterThan(0);
  });

  it('writes the cloud’s state to the Mac only once the alert is in the chat', async () => {
    const { env, ran, chat, chatFault } = await setup();
    ran(finding('FOUND something'));
    const store = automationStore(stack.host);
    const bundle = store.bundle(env.id)!;
    const state = bundle.files.find((f) => f.role === 'state')!;
    expect(store.keepRun(bundle, { counted: true, state: [{ ...state, bytes: Buffer.from('{"seen":["cloud"]}\n').toString('base64url') }] })).toBeNull();

    const seen = () => readFileSync(join(env.folder, 'seen.json'), 'utf8');
    // The Mac comes back: a new session, so it asks the host what it holds.
    const look = async () => {
      env.clock.skew += 31_000;
      env.automations.reset();
      await env.automations.pass();
    };
    chatFault.down = true;
    await look();
    expect(seen()).toBe('{"seen":[]}\n');

    chatFault.down = false;
    await eventually(async () => {
      await look();
      return seen() === '{"seen":["cloud"]}\n';
    }, 10_000, 'the state');
    expect(chat).toHaveLength(1);
  });

  it('keeps an alert whose chat is gone in Needs you, and starts no turn', async () => {
    const { ran, rows, look, chat, env } = await setup();
    setCommandRunHooks({ findThread: () => null });
    ran(finding('FOUND something'));
    expect(await look()).toBe(true);
    expect(chat).toEqual([]);
    expect(listCommandReports(env.id)[0]).toMatchObject({ sentTo: null, reason: expect.any(String), text: expect.stringContaining('FOUND something') });
    expect((await rows()).alerts[0]).toMatchObject({ delivered: true });
  });

  it('says a watch stopped after three intervals, then daily, and stops saying it once a run counts', async () => {
    const { expo, mac, ran, rows, look, clock, env } = await setup();
    ran(result({ counted: false, attempts: [{ status: 'exit 3', output: 'boom\n' } as AutomationRunResult['attempts'][number]] }));
    // A quiet failure is no alert of its own.
    expect((await rows()).alerts).toEqual([]);

    clock.skew = 14 * MIN;
    await settle();
    expect(expo.sent).toEqual([]);
    clock.skew = 16 * MIN;
    await until(() => expo.sent.length === 1, 5000, 'the stopped push');
    await settle();
    expect(expo.bodies()).toEqual(['An automation stopped running']);
    const stopped = (await rows()).alerts[0]!;
    expect(stopped).toMatchObject({ kind: 'stopped', title: 'Stand-in check stopped running' });

    clock.skew = 16 * MIN + DAY + MIN;
    await until(() => expo.sent.length === 2, 5000, 'the daily repeat');
    const again = (await rows()).alerts[0]!;
    expect(again.id).toBe(stopped.id);
    expect(again.raised).not.toBe(stopped.raised);

    // Not "delivered" while the Mac cannot show it in Needs you.
    const request = mac.request.bind(mac);
    mac.request = (message, types, ms) => (message.type === 'automation-alert' ? Promise.resolve({ type: types[0]!, alert: null }) : request(message, types, ms));
    expect(await look()).toBe(false);
    mac.request = request;
    expect(await look()).toBe(true);
    expect(env.automations.withAlerts({ notices: [] }).notices).toEqual([expect.objectContaining({ askId: `automation-${stopped.id}`, raised: again.raised, text: expect.stringContaining('exit 3') })]);

    ran(result());
    expect((await rows()).alerts).toEqual([]);
  });

  it('says at once when a run was refused for the budget, and counts a refused request as a failure', async () => {
    const { expo, ran, rows } = await setup();
    // The words the host's budget refuses with (host/pool-automation.ts).
    ran(null, 'this automation reached its $5.00 spend limit for the month');
    await until(() => expo.sent.length === 1);
    expect(expo.bodies()).toEqual(['An automation stopped running']);
    ran(result({ counted: true, refused: ['GET /not-approved'] }));
    const list = await rows();
    expect(list.runs[0]).toMatchObject({ ok: false, error: 'Your cloud refused a request it made.' });
    expect(list.alerts).toHaveLength(1);
  });

  it('turns a lost run it may not repeat into an alert', async () => {
    const { expo, grant, rows } = await setup();
    onAutomationOutcome(stack.host, { id: grant.id, run: 'lost-run', due: 5, by: 'cloud', outcome: 'lost', alert: true } as unknown as Parameters<typeof onAutomationOutcome>[1]);
    await until(() => expo.sent.length === 1);
    expect(expo.bodies()).toEqual(['An automation has an alert']);
    expect((await rows()).alerts).toHaveLength(1);
  });

  it('dismisses one raise, so a raise after it shows again on the phone', async () => {
    const { phone, clock } = await setup();
    clock.skew = 16 * MIN;
    const feed = new PhoneAutomationAlerts();
    const cards = async () => {
      await feed.fetch(phone);
      return feed.cards(phone, async () => {});
    };
    await eventually(async () => (await cards()).length === 1, 5000, 'the card');
    const [first] = await cards();
    expect(first).toMatchObject({ title: 'Stand-in check stopped running' });
    expect(await first!.dismiss!.run()).toBeTruthy();
    expect(await cards()).toEqual([]);

    clock.skew += DAY + MIN;
    await eventually(async () => (await cards()).length === 1, 5000, 'the card, raised again');
    expect((await cards())[0]!.id).toBe(first!.id);
    expect((await cards())[0]!.raised).not.toBe(first!.raised);
  });

  it('pauses from the phone: the cloud stops it, the Mac turns it off, and only the Mac turns it on', async () => {
    const { phone, env, ran, rows, look } = await setup();
    const id = ran(finding('FOUND something'))!;
    expect((await rows()).running).toEqual([env.id]);
    await actOnCloudAlert(phone, { act: 'pause', alertId: id, record: '', raised: '' });
    expect(automationStore(stack.host).list()).toEqual([]);
    expect((await rows()).running).toEqual([]);
    expect(getCommandAutomation(env.id)).toMatchObject({ enabled: true });

    await look();
    expect(getCommandAutomation(env.id)).toMatchObject({ enabled: false });
    await env.automations.pass();
    expect(automationStore(stack.host).list()).toEqual([]);

    setCommandEnabled(env.id, true);
    env.clock.skew += 11_000;
    await env.automations.pass();
    await eventually(async () => automationStore(stack.host).list().length === 1, 5000, 'running again');
  });

  it('pushes each action once, puts what was done first in the message, and takes Approve only from the person’s device', async () => {
    const { expo, mac, phone, ran, rows, look, chat } = await setup();
    const id = ran(finding('FOUND something'))!;
    await until(() => expo.sent.length === 1);
    const hooks = responderHooks(stack.host, id);
    hooks.onRecord(record());
    hooks.onRecord(record());
    addReport(stack.host, id, { verdict: 'attempted', summary: 'Someone tried.', recommendations: ['Change it.'], actions: [record(), record({ id: 'action-2', state: 'refused' })] });
    await until(() => expo.sent.length === 2);
    await settle();
    expect(expo.bodies()).toEqual(['An automation has an alert', 'Your cloud has an action for you to check']);
    expect((await rows()).alerts[0]!.actions.map((a) => a.id)).toEqual(['action-1']);
    expect((await getCloudAlert(phone, id))!.report).toMatchObject({ verdict: 'attempted' });

    // Signed by another key, or too long ago: refused.
    const at = Date.now();
    const act = { act: 'undo' as const, alertId: id, record: 'action-1', host: stack.deviceId, at };
    const forged = { type: 'automation-alert-act', req: 'forged', ...act, sig: signLine(mac.device.secretKey, LINE_PREFIX.alertAct, alertActSigningBytes(act)) };
    expect(await phone.request(forged, ['alert-reply:forged'])).toMatchObject({ ok: false, message: 'Your cloud could not check that this came from your device.' });
    const old = { ...act, at: at - DAY };
    expect(await phone.request({ type: 'automation-alert-act', req: 'old', ...old, sig: signLine(phone.device.secretKey, LINE_PREFIX.alertAct, alertActSigningBytes(old)) }, ['alert-reply:old'])).toMatchObject({ ok: false });

    await look();
    const message = chat[0]!.message;
    expect(message).toContain('Do not do it again');
    expect(message).toContain('block stand-in-address: done');
    expect(message.indexOf('Do not do it again')).toBeLessThan(message.indexOf('Someone tried.'));
    expect(message.indexOf('Someone tried.')).toBeLessThan(message.indexOf('FOUND something'));
  });

  it('approves and undoes an action from the phone, once each', async () => {
    const calls: string[] = [];
    const send: ResponderSend = async (url, init) => {
      calls.push(`${init.method} ${url}`);
      return Response.json({ id: 'rule-1' });
    };
    const { expo, phone, env, ran, rows } = await setup({ responderSend: send });
    const id = ran(finding('FOUND 203.0.113.5'))!;
    const header = { authorization: 'Bearer {key}' };
    const block = {
      name: 'block',
      description: 'Block an address.',
      value: 'address',
      run: { method: 'POST', url: 'https://api.example.com/blocks', headers: header, body: '{"ip":"{value}"}' },
      undo: { method: 'DELETE', url: 'https://api.example.com/blocks/{result.id}', headers: header, body: null },
      keyName: 'vendor',
      maxPerAlert: 1,
      maxPerDay: 1,
    };
    setResponderKeys(stack.host.store, env.id, { vendor: { secret: 'stand-in-secret-0123456789', id: 'key_standin01' } });
    const responder = createResponder(stack.host, {
      config: { model: 'a-model', actions: [block], lookups: [], protected: { addresses: [], accounts: [], keys: [] }, maxCallsPerDay: 5, mode: 'ask' },
      keys: responderKeys(stack.host.store, env.id),
      output: 'FOUND 203.0.113.5',
      automationId: env.id,
      send,
      ...responderHooks(stack.host, id),
    })!;
    const asked = await responder.tools.act('block', '203.0.113.5', 'it kept trying');
    expect(asked).toMatchObject({ state: 'asking' });
    await until(() => expo.sent.length === 2);
    expect(calls).toEqual([]);

    const act = (kind: 'approve' | 'undo') => actOnCloudAlert(phone, { act: kind, alertId: id, record: asked.id, raised: '' });
    const feed = new PhoneAutomationAlerts();
    const card = async () => {
      await feed.fetch(phone);
      const [first] = feed.cards(phone, async () => {});
      return { pause: first!.actions?.map((a) => a.label), item: first!.items![0]!, buttons: first!.items![0]!.actions!.map((a) => a.label) };
    };
    expect(await card()).toMatchObject({ pause: ['Pause'], buttons: ['Approve'], item: { text: expect.stringContaining('Waiting for you: block 203.0.113.5') } });
    // The card's own button, as a person taps it.
    expect(await (await card()).item.actions![0]!.run()).toMatchObject({ ok: true });
    expect((await card()).buttons).toEqual(['Undo']);
    await act('approve');
    expect(calls).toEqual(['POST https://api.example.com/blocks']);
    expect((await rows()).alerts[0]!.actions[0]).toMatchObject({ state: 'done', canUndo: true });
    expect(await act('undo')).toMatchObject({ ok: true });
    await act('undo');
    expect(calls).toEqual(['POST https://api.example.com/blocks', 'DELETE https://api.example.com/blocks/rule-1']);
    expect((await rows()).alerts[0]!.actions[0]).toMatchObject({ state: 'undone' });
    await settle();
    // One push for the record, however often it changed.
    expect(expo.bodies()).toEqual(['An automation has an alert', 'Your cloud has an action for you to check']);
  });

  it('pushes only once an alert is saved, however often a failed save is tried again', async () => {
    const { expo, grant, rows } = await setup();
    const end = { grant, occurrence: { id: grant.id, due: 11 }, result: finding('FOUND something') };
    const write = MirrorFiles.prototype.writeJson;
    // The words are written and the list of alerts is not. Nothing awaits here, so only these calls see it.
    const full = vi.spyOn(MirrorFiles.prototype, 'writeJson').mockImplementation(function (this: MirrorFiles, ...args: Parameters<typeof write>) {
      if (args[0] === 'index') throw new Error('no space left');
      return write.apply(this, args);
    });
    expect(() => onRunEnded(stack.host, end)).toThrow('no space left');
    expect(() => onRunEnded(stack.host, end)).toThrow('no space left');
    full.mockRestore();
    // The retry that works, and one more: a run is told at least once.
    onRunEnded(stack.host, end);
    onRunEnded(stack.host, end);
    await until(() => expo.sent.length > 0, 5000, 'the push');
    await settle();
    expect(expo.bodies()).toEqual(['An automation has an alert']);
    expect((await rows()).alerts).toHaveLength(1);
  });

  it('pushes that an alert has no response when the model gives no report', async () => {
    const { expo, ran } = await setup();
    const id = ran(finding('FOUND something'))!;
    addReport(stack.host, id, null);
    await until(() => expo.sent.length === 2);
    expect(expo.bodies()).toEqual(['An automation has an alert', 'An alert has no response']);
  });

  it('says it is behind your Mac after five minutes, and names what changed once a new version runs', async () => {
    const { expo, env, rows, clock, fire, looked } = await setup();
    await fire();
    await looked();
    env.clock.skew = 0;
    env.write('helper.py', 'VALUE = 2\n');
    await env.automations.pass();
    await settle();
    expect(expo.sent).toEqual([]);
    clock.skew = 6 * MIN;
    await until(() => expo.sent.length === 1, 5000, 'the behind push');
    expect(expo.bodies()).toEqual(['An automation in your cloud is behind your Mac']);

    // The files arrive: nothing runs them yet.
    env.clock.skew = 11_000;
    await env.automations.pass();
    await eventually(async () => (await rows()).alerts.length === 0, 5000, 'behind to clear');
    expect(expo.sent).toHaveLength(1);

    await fire();
    await until(() => expo.sent.length === 2, 5000, 'the version push');
    await settle();
    expect(expo.bodies()[1]).toBe('Your cloud is running a new version of an automation');
    const alerts = (await rows()).alerts;
    expect(alerts.map((a) => a.kind)).toEqual(['version']);
    expect(expo.raw.join('')).not.toContain('helper.py');
  });

  it('says it is behind when a new version does not work, and not that it runs one', async () => {
    const { expo, env, rows, fire, looked, phone } = await setup();
    await fire();
    await looked();
    const upload = async (value: number) => {
      const held = automationStore(stack.host).bundle(automationStore(stack.host).list()[0]!.id)!.version;
      env.write('helper.py', `VALUE = ${value}\n`);
      // Seen on one pass, sent once it has been left alone for 10 seconds.
      await env.automations.pass();
      env.clock.skew += 11_000;
      await env.automations.pass();
      await until(() => automationStore(stack.host).bundle(automationStore(stack.host).list()[0]!.id)?.version !== held, 5000, 'the new files');
    };

    // It fails its test run: said at once, the files being here.
    await upload(2);
    await fire({ counted: false, quiet: false });
    await until(() => expo.sent.length === 1, 5000, 'the behind push');
    expect(expo.bodies()).toEqual(['An automation in your cloud is behind your Mac']);
    const [behind] = (await rows()).alerts;
    expect((await getCloudAlert(phone, behind!.id))!.text).toContain('did not work in your cloud');

    // A version that works ends it.
    await upload(3);
    await fire();
    await eventually(async () => (await rows()).alerts.map((a) => a.kind).join() === 'version', 5000, 'the new version');

    // One that passes its test and is then refused every time gives way, which is not news of a new one.
    await upload(4);
    await fire({}, { counted: false });
    await looked();
    const before = expo.sent.length;
    for (let i = 0; i < 3; i++) await fire({}, { counted: false, refused: ['GET /not-approved'] });
    await eventually(async () => (await rows()).alerts.some((a) => a.kind === 'behind'), 5000, 'behind again');
    await settle();
    expect(expo.bodies().slice(before)).toEqual(['An automation in your cloud is behind your Mac']);
  });

  it('says at once when a counted run’s state could not be kept', async () => {
    const { expo, grant, rows } = await setup();
    const why = 'its state was not kept, so the next run starts from the one before: it is too big';
    const end = { grant, occurrence: { id: grant.id, due: 7 }, result: result() };
    onRunEnded(stack.host, end);
    // Told a second time, with the reason: one run on record, one alert.
    onRunEnded(stack.host, { ...end, reason: why });
    onRunEnded(stack.host, { ...end, reason: why });
    await until(() => expo.sent.length === 1, 5000, 'the push');
    await settle();
    expect(expo.bodies()).toEqual(['An automation has an alert']);
    const list = await rows();
    expect(list.alerts.map((a) => a.title)).toEqual([`${grant.name} did not keep its state`]);
    expect(list.runs).toMatchObject([{ ok: true, quiet: true, error: why }]);
  });

  it('tells the relay to expect a check-in, so a killed host is noticed', async () => {
    const { expo } = await setup({ deadman: { sweepMs: 20, graceMs: 0 }, deadlineMs: 3_000 });
    await new Promise((r) => setTimeout(r, 3_500));
    // Checking in: nothing is missed.
    expect(expo.sent).toEqual([]);
    stack.stopHost();
    await until(() => expo.sent.length === 1, 10_000, 'the missed check-in');
    expect(expo.sent[0]).toMatchObject({ title: 'Sideboard', body: 'Your cloud missed an automation check' });
  });
});

describe('F17: when a watch counts as stopped', () => {
  const since = Date.UTC(2030, 0, 1);
  it('is three intervals, and 15 minutes at least', () => {
    expect(stoppedAt({ kind: 'every', every: '1m' }, since, true)).toBe(since + 15 * MIN);
    expect(stoppedAt({ kind: 'every', every: '1h' }, since, true)).toBe(since + 180 * MIN);
    expect(stoppedAt({ kind: 'once', at: new Date(since + 60 * MIN).toISOString() }, since, false)).toBe(since + 75 * MIN);
    expect(stoppedAt({ kind: 'once', at: new Date(since).toISOString() }, since, true)).toBeNull();
    expect(stoppedAt({ kind: 'ticket-assigned' } as Parameters<typeof stoppedAt>[0], since, true)).toBeNull();
  });
});
