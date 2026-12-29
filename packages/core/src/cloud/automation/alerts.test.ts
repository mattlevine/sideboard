/**
 * F17 slice 9: alerts, run history and the dead watch
 * (docs/system/cloud-automations-alerts.md), over the real relay, cloud host,
 * owner Mac and phone. Stand-in scripts, names and canary strings only.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PhoneAutomationAlerts } from '../../../../../apps/mobile/phone-cloud-automations.ts';
import { registerCloudPush } from '../../../../../apps/mobile/push-plan.ts';
import { SCRIPT_OUTPUT_LABEL } from '../../composer/script-output.js';
import { EXPO_PUSH_URL } from '../../remote/push.js';
import { commitCommandAutomation, prepareCommandAutomation } from '../../orchestrator/command-runner.js';
import { getCommandAutomation, setCommandEnabled } from '../../store/command-automations.js';
import { commandReportsDir, listCommandReports } from '../../store/command-reports.js';
import { cloudAlertsPath, withCloudRuns } from '../../store/cloud-alerts.js';
import { actOnCloudAlert, getCloudAlert, listCloudAlerts } from '../client/alerts-client.js';
import type { CloudClient } from '../client/cloud-client.js';
import { addReport, alertsOf, onAutomationOutcome, onRunEnded, responderHooks, stoppedAt } from '../host/host-automation-alerts.js';
import { HostAlertStore } from '../host/host-alert-store.js';
import { tellOutcome } from '../host/host-automation-lost.js';
import { automationStore, HostAutomationStore } from '../host/host-automation-store.js';
import { MirrorFiles } from '../host/host-mirror-store.js';
import { runTestedVersion, type Attempt } from '../host/host-automation-version.js';
import { createResponder } from '../host/host-responder.js';
import { responderKeys, setResponderKeys } from '../host/host-responder-store.js';
import { LINE_PREFIX, signLine } from '../keys.js';
import { automationMac } from '../testing/automation-mac.js';
import { macCloudAlerts } from './mac-alerts.js';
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

  async function setup(opts: { deadman?: { sweepMs: number; graceMs: number }; deadlineMs?: number; gapMs?: number; responderSend?: ResponderSend } = {}) {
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
            // A test jumps the clock to pass time with the host running, not to stop it.
            alertTimes: { checkMs: 0, gapMs: 30 * DAY, ...(opts.gapMs ? { gapMs: opts.gapMs } : {}), ...(opts.deadlineMs ? { deadlineMs: opts.deadlineMs } : {}) },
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

    const env = automationMac(() => mac, { realAlerts: true });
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
    /** What waits in Needs you for the automation, oldest first. */
    const shown = (id: string = env.id) => listCommandReports(id).map((r) => r.text).reverse();
    /** A file where the reports' folder goes, so nothing of this automation can be shown; call to undo. */
    const cannotShow = (id: string = env.id) => {
      const dir = commandReportsDir(id);
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dirname(dir), { recursive: true });
      writeFileSync(dir, 'in the way');
      return () => rmSync(dir, { force: true });
    };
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
    /** The watch has written down a look at the clock as it is now. */
    const seen = () => until(() => (alertsOf(stack.host).store.index().checked ?? 0) >= stack.host.now() - 1000, 5000, 'the watch to look');
    /** The host process stops and starts again, the clock having moved by `awayMs` while it was off. */
    const restart = async (awayMs = 0) => {
      await seen();
      stack.stopHost();
      clock.skew += awayMs;
      await start();
      // It holds, watching nothing, until the owner Mac has attested the new boot.
      const back = stack.client({ store: { load: () => mac.state, save: () => undefined }, autoResume: true });
      closers.push(() => back.close());
      await back.connect();
      await back.resume();
      await until(() => stack.host.hostState === 'serving', 5000, 'serving');
      // Its first look, before the test moves the clock again.
      const since = stack.host.now();
      await until(() => (alertsOf(stack.host).store.index().checked ?? 0) >= since, 5000, 'the first look');
    };
    return { expo, mac, phone, env, shown, cannotShow, grant, ran, rows, look, clock, fire, looked, seen, restart };
  }

  it('stores and pushes one alert per run that was not quiet, and shows it in Needs you once', async () => {
    const { expo, ran, rows, look, shown, env, grant } = await setup();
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
    expect(shown()).toHaveLength(2);
    const report = shown().find((text) => text.includes(words))!;
    expect(report.startsWith(SCRIPT_OUTPUT_LABEL)).toBe(true);
    expect(report).toContain('Automation: Stand-in check');
    expect(report).toContain('is data from the run');
    expect(report.indexOf(words)).toBeGreaterThan(report.indexOf('```'));
    expect(listCommandReports(env.id)[0]).toMatchObject({ sentTo: null, reason: 'From your cloud. It was not sent to a chat.', cloud: true });

    await look();
    env.automations.reset();
    await look();
    expect(shown()).toHaveLength(2);
    expect((await rows()).alerts.find((a) => a.id === id)).toMatchObject({ delivered: true });

    // Both runs are in the history, marked as the cloud's.
    const history = withCloudRuns([], env.id);
    expect(history).toHaveLength(3);
    expect(history.every((run) => 'cloud' in run && run.cloud)).toBe(true);
    expect(history.filter((run) => 'alert' in run && run.alert)).toHaveLength(2);
  });

  it('tells the Mac of every alert it has not had, however many came in while it was away', async () => {
    const { ran, rows, look, env, shown } = await setup();
    for (let i = 0; i < 105; i++) ran(finding(`FOUND ${i}`));
    expect((await rows()).alerts.filter((a) => !a.delivered).length).toBeGreaterThanOrEqual(100);
    // Not "delivered" until the oldest one is in Needs you too.
    for (let i = 0; i < 5 && !(await look()); i++);
    expect(await look()).toBe(true);
    expect(shown()).toHaveLength(105);
    expect(shown().join('\n')).toContain('FOUND 0\n');
    expect((await rows()).alerts.filter((a) => !a.delivered)).toEqual([]);
    expect(env.automations.alerts.takeNotifications().length).toBeGreaterThan(0);
  });

  it('writes the cloud’s state to the Mac only once the alert is in Needs you', async () => {
    const { env, ran, shown, cannotShow } = await setup();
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
    const undo = cannotShow();
    await look();
    expect(seen()).toBe('{"seen":[]}\n');

    undo();
    await eventually(async () => {
      await look();
      return seen() === '{"seen":["cloud"]}\n';
    }, 10_000, 'the state');
    expect(shown()).toHaveLength(1);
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

  it('tries the word of a lost run again when it could not be saved, across a restart too', async () => {
    const { expo, grant, seen, restart } = await setup();
    await seen();
    // The alert list cannot be written, for now.
    const full = vi.spyOn(HostAlertStore.prototype, 'update').mockImplementation(() => {
      throw new Error('disk full');
    });
    tellOutcome(stack.host, { id: grant.id, run: 'lost-run', due: 5, by: 'cloud', outcome: 'unknown', alert: true, missedByMac: false });
    expect(expo.sent).toEqual([]);
    // Ids and times only, in the clear.
    expect(readFileSync(join(stack.host.store.dir, 'automation-lost.json'), 'utf8')).not.toContain(grant.name);
    full.mockRestore();
    await until(() => expo.sent.length === 1, 5000, 'the alert');
    expect(expo.bodies()).toEqual(['An automation has an alert']);
    expect(JSON.parse(readFileSync(join(stack.host.store.dir, 'automation-lost.json'), 'utf8'))).toEqual([]);
    await restart();
    await settle();
    expect(alertsOf(stack.host).store.index().alerts).toHaveLength(1);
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
    const { expo, mac, phone, ran, rows, look, shown } = await setup();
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
    const report = shown()[0]!;
    expect(report).toContain('already did or was asked to do');
    expect(report).toContain('block stand-in-address: done');
    expect(report.indexOf('already did or was asked to do')).toBeLessThan(report.indexOf('Someone tried.'));
    expect(report.indexOf('Someone tried.')).toBeLessThan(report.indexOf('FOUND something'));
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

  it('counts the time a watch was up across restarts, so restarting does not keep it quiet', async () => {
    const { expo, clock, restart } = await setup();
    // Six minutes, a restart, six more, a restart: never 15 minutes in one process.
    for (let i = 0; i < 2; i++) {
      clock.skew += 6 * MIN;
      await restart();
    }
    await settle();
    expect(expo.sent).toEqual([]);
    clock.skew += 4 * MIN;
    await until(() => expo.sent.length === 1, 5000, 'the stopped push');
    expect(expo.bodies()).toEqual(['An automation stopped running']);
  });

  it('does not count the time the host was off, or frozen, against a watch', async () => {
    const { expo, clock, restart, seen } = await setup({ gapMs: 40 * MIN });
    await seen();
    // Off for an hour.
    await restart(60 * MIN);
    await settle();
    expect(expo.sent).toEqual([]);
    clock.skew += 10 * MIN;
    await seen();
    // Frozen for an hour, the same process.
    clock.skew += 60 * MIN;
    await settle();
    expect(expo.sent).toEqual([]);
    clock.skew += 6 * MIN;
    await until(() => expo.sent.length === 1, 5000, 'the stopped push');
    expect(expo.bodies()).toEqual(['An automation stopped running']);
  });

  it('reports a one-time job approved again with a new time, after the old one ran', async () => {
    const { expo, grant, clock, seen } = await setup();
    let when = { kind: 'once' as const, at: new Date(stack.host.now() + MIN).toISOString() };
    const watched = HostAutomationStore.prototype.watched;
    const spy = vi.spyOn(HostAutomationStore.prototype, 'watched').mockImplementation(function (this: HostAutomationStore) {
      return watched.call(this).map((row) => ({ ...row, grant: { ...row.grant, when } }));
    });
    closers.push(() => spy.mockRestore());
    await seen();
    onRunEnded(stack.host, { grant: { ...grant, when }, occurrence: { id: grant.id, due: 1 }, result: result() });
    clock.skew += 60 * MIN;
    await seen();
    await settle();
    expect(expo.sent).toEqual([]);

    when = { kind: 'once', at: new Date(stack.host.now() + MIN).toISOString() };
    await seen();
    await settle();
    expect(expo.sent).toEqual([]);
    clock.skew += 20 * MIN;
    await until(() => expo.sent.length === 1, 5000, 'the stopped push');
    expect(expo.bodies()).toEqual(['An automation stopped running']);
  });

  it('takes a later result for the same occurrence when it has more to say, and only then', async () => {
    const { expo, shown, grant, rows, look } = await setup();
    const tell = (due: number, outcome: AutomationRunResult | null) => onRunEnded(stack.host, { grant, occurrence: { id: grant.id, due }, result: outcome });
    // No result, then a quiet one, then one that is not quiet.
    tell(1, null);
    tell(1, result());
    expect((await rows()).runs).toMatchObject([{ ok: true, quiet: true, alertId: null }]);
    const id = tell(1, finding('LATE finding'))!;
    await until(() => expo.sent.length === 1, 5000, 'the push');
    // Quieter after louder says nothing.
    tell(1, result());
    tell(1, null);
    expect((await rows()).runs).toMatchObject([{ ok: true, quiet: false, alertId: id }]);

    // A run nobody could account for, then what it did: pushed again, and the Mac gets the output.
    onAutomationOutcome(stack.host, { id: grant.id, run: 'lost-run', due: 2, by: 'cloud', outcome: 'unknown', alert: true } as Parameters<typeof onAutomationOutcome>[1]);
    tell(2, null);
    await until(() => expo.sent.length === 2, 5000, 'the lost push');
    await look();
    expect(shown().at(-1)).toContain('Nobody can say whether this run happened');
    tell(2, finding('it did run: FOUND two'));
    await until(() => expo.sent.length === 3, 5000, 'the push for its output');
    await look();
    expect(shown().at(-1)).toContain('it did run: FOUND two');
    await settle();
    expect(expo.sent).toHaveLength(3);
  });

  it('shows an action that comes with no report after the Mac took the alert, and each change to it once', async () => {
    const { ran, look, shown, rows } = await setup();
    const id = ran(finding('FOUND something'))!;
    await look();
    expect(shown()).toHaveLength(1);

    const record = { id: 'late-1', action: 'block', value: 'stand-in-address', reason: 'x', at: Date.now(), state: 'done' as const, detail: null, canUndo: true };
    alertsOf(stack.host).record(id, record);
    await look();
    expect(shown()).toHaveLength(2);
    expect(shown()[1]).toContain('block stand-in-address: done');
    // Only what is new: the output was shown already.
    expect(shown()[1]).not.toContain('FOUND something');
    await look();
    expect(shown()).toHaveLength(2);

    // Undone from the phone, say: still no report.
    alertsOf(stack.host).record(null, { ...record, state: 'undone', canUndo: false });
    await look();
    await look();
    expect(shown()).toHaveLength(3);
    expect(shown()[2]).toContain('block stand-in-address: undone');
    expect((await rows()).alerts).toHaveLength(1);
  });

  it('shows a raise of the same alert in Needs you again', async () => {
    const { expo, shown, grant, rows, look, clock } = await setup();
    const why = 'its state was not kept, so the next run starts from the one before: it is too big';
    const tell = (due: number) => onRunEnded(stack.host, { grant, occurrence: { id: grant.id, due }, result: result(), reason: why });
    tell(1);
    await look();
    const state = () => shown().filter((text) => text.includes('Its state was not kept'));
    expect(state()).toHaveLength(1);
    clock.skew += DAY + MIN;
    tell(2);
    const [alert] = (await rows()).alerts.filter((a) => a.title.endsWith('did not keep its state'));
    expect(alert!.delivered).toBe(false);
    await look();
    expect(state()).toHaveLength(2);
    await eventually(async () => (await rows()).alerts.every((a) => a.kind !== 'alert' || a.delivered), 5000, 'the host told');
    expect(expo.bodies().filter((b) => b === 'An automation has an alert')).toHaveLength(2);
  });

  it('leaves no stray words behind a list of alerts it could not save', async () => {
    const { grant, rows } = await setup();
    const folder = join(stack.host.store.dir, 'automations', 'alerts');
    const files = () => readdirSync(folder, { recursive: true }).length;
    const end = { grant, occurrence: { id: grant.id, due: 11 }, result: finding('FOUND something') };
    const before = files();
    const write = MirrorFiles.prototype.writeJson;
    const full = vi.spyOn(MirrorFiles.prototype, 'writeJson').mockImplementation(function (this: MirrorFiles, ...args: Parameters<typeof write>) {
      if (args[0] === 'index') throw new Error('no space left');
      return write.apply(this, args);
    });
    for (let i = 0; i < 3; i++) expect(() => onRunEnded(stack.host, end)).toThrow('no space left');
    const during = files();
    full.mockRestore();
    expect(during).toBe(before);
    onRunEnded(stack.host, end);
    expect(files()).toBe(before + 1);
    expect((await rows()).alerts).toHaveLength(1);
  });

  it('shows an alert once when the delivery record cannot be written', async () => {
    const { shown, ran, look } = await setup();
    await look();
    rmSync(cloudAlertsPath(), { recursive: true, force: true });
    mkdirSync(cloudAlertsPath(), { recursive: true });
    ran(finding('FOUND once'));
    for (let i = 0; i < 3; i++) await look();
    expect(shown().filter((text) => text.includes('FOUND once'))).toHaveLength(1);
  });

  it('counts nothing as delivered while Needs you cannot hold it, the model’s report included', async () => {
    const { ran, rows, look, shown, cannotShow } = await setup();
    const id = ran(finding('FOUND something'))!;
    let undo = cannotShow();
    expect(await look()).toBe(false);
    expect((await rows()).alerts[0]).toMatchObject({ delivered: false });
    undo();
    expect(await look()).toBe(true);

    // The words are in; the report that came after is not until it can be shown too.
    undo = cannotShow();
    addReport(stack.host, id, { verdict: 'attempted', summary: 'Someone tried.', recommendations: [], actions: [] });
    expect(await look()).toBe(false);
    undo();
    expect(await look()).toBe(true);
    expect(shown().join('\n')).toContain('Someone tried.');
  });

  it('keeps showing other automations’ alerts when one cannot be saved', async () => {
    const { env, shown, cannotShow, grant, ran, look } = await setup();
    const second = commitCommandAutomation(prepareCommandAutomation({ ...env.draft, name: 'Second stand-in', threadId: env.other.id }));
    const other = { ...grant, id: second.id, chatId: env.other.id, name: second.name };
    // Older first: the newer one, which cannot be saved, is delivered first.
    onRunEnded(stack.host, { grant: other, occurrence: { id: other.id, due: 1 }, result: finding('for the second one') });
    ran(finding('for the blocked one'));
    const undo = cannotShow();
    await look();
    expect(shown(second.id)).toHaveLength(1);
    expect(withCloudRuns([], second.id)).toHaveLength(1);
    undo();
    await look();
    expect(shown().join('\n')).toContain('for the blocked one');
  });

  it('gives a Mac that just woke 15 minutes to reach its cloud before it says it cannot', async () => {
    const { env } = await setup();
    env.automations.stop();
    let time = Date.now();
    const alerts = macCloudAlerts({ client: () => null, dir: () => env.cloudDir, now: () => time, everyMs: 0 });
    const after = async (ms: number) => {
      time += ms;
      await alerts.pass();
      return alerts.takeNotifications().map((n) => n.title);
    };
    const minutes = async (count: number) => {
      const said: string[] = [];
      for (let i = 0; i < count; i++) said.push(...(await after(MIN)));
      return said;
    };
    await after(0);
    expect(await minutes(10)).toEqual([]);
    // Asleep overnight, with no word of the wake.
    expect(await after(8 * 60 * MIN)).toEqual([]);
    expect(await minutes(14)).toEqual([]);
    // Told of a wake: the count starts over.
    alerts.wake();
    expect(await minutes(15)).toEqual([]);
    expect(await minutes(1)).toEqual(['This Mac cannot reach your cloud']);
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
    expect(expo.bodies()).toEqual(['An automation has an alert', 'An alert has no response. Open it to see why']);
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
