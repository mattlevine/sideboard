/**
 * F17: the responder behind the run path
 * (docs/system/cloud-automations-responder.md#after-a-run): it never delays the
 * alert or the state, it answers a run once, and the person stops it. A real
 * relay, host, owner Mac and phone, with a stand-in model. Made-up words only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { registerCloudPush } from '../../../../../apps/mobile/push-plan.ts';
import { EXPO_PUSH_URL } from '../../remote/push.js';
import { setCommandEnabled } from '../../store/command-automations.js';
import { deleteCommandAutomation } from '../../orchestrator/command-runner.js';
import { actOnCloudAlert, getCloudAlert, listCloudAlerts } from '../client/alerts-client.js';
import { lockCloud } from '../client/client-flows.js';
import type { CloudClient } from '../client/cloud-client.js';
import { alertsOf } from '../host/host-automation-alerts.js';
import { automationStore } from '../host/host-automation-store.js';
import { keepRunEnd, ranBundle } from '../host/host-automation-results.js';
import { WAITING_PER_AUTOMATION } from '../host/host-automation-respond.js';
import { responderEntries } from '../host/host-responder-store.js';
import { automationMac } from '../testing/automation-mac.js';
import { canary, openWs, startCloudStack, until, type CloudStack } from '../testing/cloud-stack.js';
import { addPhone, approveAsOwner } from '../testing/flows.js';
import type { ResponderDraft } from './responder-draft.js';
import { report, reply, use } from './responder-fixtures.js';
import type { ResponderModel, ResponderModelReply, ResponderModelRequest } from './responder-model.js';
import type { AutomationRunResult } from './types.js';

const ADDRESS = '203.0.113.7';
const settle = () => new Promise((r) => setTimeout(r, 300));

/** Each call waits for the test to answer it. */
function heldModel() {
  const calls: { request: ResponderModelRequest; signal: AbortSignal; answer: (reply: ResponderModelReply | Error) => void }[] = [];
  const model: ResponderModel = (request, { signal }) =>
    new Promise((resolve, reject) => {
      calls.push({ request, signal, answer: (out) => (out instanceof Error ? reject(out) : resolve(out)) });
    });
  return { calls, model };
}

const block = () => reply([use('block', { value: ADDRESS, reason: 'it signed in' })]);
const done = () => reply([report({ verdict: 'got-in', summary: 'One got through.' })]);

describe('F17: the responder behind the run path', { timeout: 60_000 }, () => {
  let stack: CloudStack;
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
  });

  async function setup() {
    const pushed: string[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) !== EXPO_PUSH_URL) return fetch(url, init);
      pushed.push(...(JSON.parse(String(init?.body)) as { body: string }[]).map((m) => m.body));
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as typeof fetch;
    stack = await startCloudStack({ fetchImpl });
    const fake = heldModel();
    const sent: string[] = [];
    const send = async (url: string) => {
      sent.push(url);
      return Response.json({ ok: true });
    };
    const start = async () => {
      await stack.startHost({
        automations: true,
        pushTimes: { tickMs: 10, retryMs: 100 },
        // Nothing fires by itself: each test ends runs through the host's own entry point.
        lead: { leadTickMs: 20, automations: { store: { list: () => [] }, run: async () => finding('unused'), alertTimes: { checkMs: 0 }, responderSend: send, responderModel: fake.model } },
      });
      await until(() => stack.host.relayMerged, 5000, 'host merged');
    };
    await start();
    const { mac } = await approveAsOwner(stack);
    const phone = await addPhone(stack, mac);
    await registerCloudPush({ openSocket: openWs, relayUrl: stack.relayUrl, deviceId: stack.deviceId, secretKey: phone.device.secretKey, token: 'ExponentPushToken[after-run]', on: true, sessionTokens: [stack.phoneSession] });
    const env = automationMac(() => mac);
    closers.push(() => mac.close(), () => phone.close(), () => env.close());
    env.tap(mac);
    await env.automations.pass();
    await env.approve();
    const key = () => ({ secret: canary(), expires: '2099-01-01' });
    const draft: ResponderDraft = {
      model: 'claude-opus-5-6',
      mode: 'act',
      maxCallsPerDay: 50,
      tools: [{ kind: 'action', name: 'block', description: 'Block an address.', value: 'address', keyName: 'FIREWALL', maxPerAlert: 3, maxPerDay: 9, run: { method: 'POST', url: 'https://api.example.com/blocks', headers: { authorization: 'Bearer {key}' }, body: '{"ip":"{value}"}' }, undo: null }],
      protected: { addresses: ['198.51.100.0/24'], accounts: [], keys: [] },
      keys: { ANTHROPIC_API_KEY: key(), FIREWALL: key() },
    };
    env.automations.approveResponder(env.automations.prepareResponder(env.id, draft));
    await env.automations.pass();

    let due = Date.now();
    const finding = (words: string): AutomationRunResult => ({
      attempts: [{ status: 'ok', output: `${words}\n` }],
      notifications: [],
      quiet: false,
      counted: true,
      refused: [],
      state: null,
    });
    /** A cloud run ends, as the claims report it, leaving `state` for the next. */
    const ran = (run: string, words: string, state = '{"seen":["cloud"]}\n') => {
      const store = automationStore(stack.host);
      const bundle = store.bundle(env.id)!;
      const file = bundle.files.find((f) => f.role === 'state')!;
      const result = { ...finding(words), state: [{ ...file, bytes: Buffer.from(state).toString('base64url') }] };
      ranBundle(result, bundle);
      keepRunEnd(stack.host, { id: env.id, run, due: ++due, by: 'cloud', outcome: 'counted', alert: false, missedByMac: false, result });
    };
    /** A device with a session: the phone, or after a restart the Mac that came back. */
    let reader: CloudClient = phone;
    const rows = async () => (await listCloudAlerts(reader))!;
    /** What the host holds, newest first. */
    const alerts = () => alertsOf(stack.host).store.index().alerts;
    const asked = (n: number) => until(() => fake.calls.length >= n, 5000, `model call ${n}`);
    /** The host process stops and starts again, and the Mac attests the new boot. */
    const restart = async () => {
      stack.stopHost();
      await start();
      const back = stack.client({ store: { load: () => mac.state, save: () => undefined }, autoResume: true });
      closers.push(() => back.close());
      await back.connect();
      await back.resume();
      await until(() => stack.host.hostState === 'serving', 5000, 'serving');
      reader = back;
    };
    return { mac, phone, env, fake, sent, pushed, ran, rows, alerts, asked, restart };
  }

  const stateInCloud = (id: string) =>
    Buffer.from(automationStore(stack.host).bundle(id)!.files.find((f) => f.role === 'state')!.bytes, 'base64url').toString();

  it('stores and pushes the alert, and keeps the state, while the model is still thinking', async () => {
    const { env, fake, pushed, ran, rows, asked } = await setup();
    ran('run-1', `FOUND ${ADDRESS}`);
    await asked(1);
    await until(() => pushed.length === 1 && stateInCloud(env.id) === '{"seen":["cloud"]}\n', 5000, 'the alert and the state');
    expect(pushed).toEqual(['An automation has an alert']);
    expect((await rows()).alerts).toMatchObject([{ kind: 'alert', hasReport: false }]);
    expect(fake.calls).toHaveLength(1);
  });

  it('says an alert has no response when the model cannot be asked, and keeps the alert', async () => {
    const { phone, fake, pushed, ran, rows, asked } = await setup();
    ran('run-1', `FOUND ${ADDRESS}`);
    await asked(1);
    fake.calls[0]!.answer(new Error('overloaded'));
    await until(() => pushed.length === 2, 5000, 'unanswered');
    expect(pushed).toEqual(['An automation has an alert', 'An alert has no response']);
    const alert = (await getCloudAlert(phone, (await rows()).alerts[0]!.id))!;
    expect(alert).toMatchObject({ report: null, actions: [] });
    expect(alert.text).toContain(`FOUND ${ADDRESS}`);
  });

  it('answers a run once, and the same output again acts on nothing again', async () => {
    const { phone, fake, sent, ran, rows, alerts, asked } = await setup();
    ran('run-1', `FOUND ${ADDRESS}`);
    await asked(1);
    // Heard of again while it is being answered.
    ran('run-1', `FOUND ${ADDRESS}`);
    fake.calls[0]!.answer(block());
    await asked(2);
    fake.calls[1]!.answer(done());
    await until(() => sent.length === 1, 5000, 'the action');
    await settle();
    ran('run-1', `FOUND ${ADDRESS}`);
    await settle();
    expect(fake.calls).toHaveLength(2);
    expect((await rows()).alerts).toHaveLength(1);

    ran('run-2', `FOUND ${ADDRESS}`);
    await until(() => alerts().filter((a) => a.hasReport).length === 2, 5000, 'the repeat’s report');
    expect(fake.calls).toHaveLength(2);
    expect(sent).toHaveLength(1);
    const [newest] = (await rows()).alerts;
    const repeat = (await getCloudAlert(phone, newest!.id))!;
    expect(repeat.actions).toEqual([]);
    expect(repeat.report!.summary).toContain('nothing new was done');
    expect(repeat.report!.summary).toContain('One got through.');
  });

  it.each(['turned off', 'paused on the Mac', 'paused on the phone', 'deleted', 'locked'] as const)('starts nothing more once %s', async (how) => {
    const { mac, phone, env, fake, sent, pushed, ran, rows, asked } = await setup();
    ran('run-1', `FOUND ${ADDRESS}`);
    ran('run-2', 'FOUND something else');
    await asked(1);
    await until(() => pushed.length === 2, 5000, 'both alerts');
    if (how === 'turned off') env.automations.stopResponder(env.id);
    if (how === 'paused on the Mac') setCommandEnabled(env.id, false);
    if (how === 'deleted') deleteCommandAutomation(env.id);
    if (how === 'paused on the phone') await actOnCloudAlert(phone, { act: 'pause', alertId: (await rows()).alerts[0]!.id, record: '', raised: '' });
    else if (how === 'locked') await lockCloud(mac);
    else await env.automations.pass();

    await until(() => fake.calls[0]!.signal.aborted, 5000, 'the call dropped');
    // It answers all the same, asking to act.
    fake.calls[0]!.answer(block());
    await settle();
    expect(fake.calls).toHaveLength(1);
    expect(sent).toEqual([]);
    // Stopped by the person: nothing more is said of it either.
    expect(pushed).toHaveLength(2);
  });

  it('asks again after a restart that found nothing done', async () => {
    const { fake, sent, ran, asked, restart, alerts } = await setup();
    ran('run-1', `FOUND ${ADDRESS}`);
    await asked(1);
    await restart();
    await asked(2);
    fake.calls[1]!.answer(done());
    await until(() => alerts()[0]!.hasReport, 5000, 'the report');
    // The stopped process's call ends late and does nothing.
    fake.calls[0]!.answer(block());
    await settle();
    expect(sent).toEqual([]);
    expect(fake.calls).toHaveLength(2);
  });

  it('asks nothing again after a restart that came after an action left', async () => {
    const { env, fake, sent, pushed, ran, asked, restart, rows } = await setup();
    ran('run-1', `FOUND ${ADDRESS}`);
    await asked(1);
    fake.calls[0]!.answer(block());
    await asked(2);
    expect(sent).toHaveLength(1);
    await restart();
    await until(() => pushed.includes('An alert has no response'), 5000, 'unanswered');
    expect(fake.calls).toHaveLength(2);
    expect(sent).toHaveLength(1);
    expect((await rows()).alerts[0]!.actions).toMatchObject([{ value: ADDRESS, state: 'done' }]);
    expect(responderEntries(stack.host.store, env.id)).toHaveLength(1);
  });

  it('leaves the oldest unanswered when runs come faster than the model', async () => {
    const { fake, pushed, ran, asked, alerts } = await setup();
    ran('run-0', 'FOUND 0');
    await asked(1);
    for (let i = 1; i <= WAITING_PER_AUTOMATION + 2; i++) {
      ran(`run-${i}`, `FOUND ${i}`);
      // One at a time, as a schedule ends them: runs that end together are told in no order.
      await until(() => alerts().length === i + 1, 5000, `alert ${i}`);
    }
    await until(() => pushed.filter((p) => p === 'An alert has no response').length === 2, 5000, 'the two oldest');
    expect(fake.calls).toHaveLength(1);
    fake.calls[0]!.answer(done());
    await asked(2);
    expect(JSON.stringify(fake.calls[1]!.request.messages)).toContain('FOUND 3');
  });
});
