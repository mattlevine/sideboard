/**
 * What a person's devices ask the cloud host about its alerts
 * (docs/system/cloud-automations-alerts.md). Any enrolled device reads,
 * dismisses and pauses. Approve and Undo also need that device's signature over
 * the exact record. Only the owner Mac says it has an alert.
 */
import {
  ALERT_ACT_WINDOW_MS,
  ALERT_MESSAGES,
  alertActSigningBytes,
  alertReplyType,
  type CloudAlertAct,
  type CloudAlertList,
} from '../automation/alert-wire.js';
import { automationsListed } from '../automation/sandbox.js';
import type { AppMessage } from '../channel.js';
import { LINE_PREFIX, verifyLine } from '../keys.js';
import type { CloudHost, HostSessionRow } from './cloud-host.js';
import { alertsOf } from './host-automation-alerts.js';
import { responderSeams, stopResponding } from './host-automation-respond.js';
import { automationsOf } from './host-automation-run.js';
import { cloudStates, promptStates } from './host-automation-status.js';
import { automationStore } from './host-automation-store.js';
import { hostListsOf } from './host-options.js';
import { promptRunsOf } from './host-prompt-automation-run.js';
import { promptStore } from './host-prompt-automation-store.js';
import { responderControls } from './host-responder.js';

/** The newest alerts a device is told of, and as many again that the Mac has not had. */
const LISTED = 100;
const LISTED_RUNS = 200;

function list(host: CloudHost, client: string): CloudAlertList {
  const { store } = alertsOf(host);
  const index = store.index();
  const watched = automationStore(host).watched();
  const all = [
    ...watched.map((w) => ({ id: w.grant.id, paused: w.paused, phonePaused: w.phonePaused })),
    ...promptStore(host)
      .watched()
      .map((w) => ({ id: w.spec.id, paused: w.paused, phonePaused: w.phonePaused })),
  ];
  // What the Mac has not had is listed however old: it asks this before it takes the cloud's state.
  const findings = index.alerts.filter((a) => a.kind === 'alert');
  const owed = new Set([...findings.filter((a) => !a.delivered).slice(-LISTED), ...findings.filter((a) => a.hasReport && !a.reportDelivered).slice(-LISTED)]);
  if (client === host.state.owner) promptStore(host).phonePausesSeen(all.filter((w) => w.phonePaused).map((w) => w.id));
  return {
    alerts: index.alerts.filter((a, i) => i < LISTED || a.kind !== 'alert' || owed.has(a)).map((a) => store.row(a)),
    runs: index.runs.slice(0, LISTED_RUNS).map(({ loud: _loud, approved: _approved, ...run }) => run),
    paused: all.filter((w) => w.phonePaused).map((w) => w.id),
    running: all.filter((w) => !w.paused && !w.phonePaused).map((w) => w.id),
    states: [...cloudStates(host, watched, index.runs), ...promptStates(host, index.runs)],
  };
}

type Result = { ok: boolean; message: string };

async function act(host: CloudHost, row: HostSessionRow, message: AppMessage): Promise<Result> {
  const kind = message.act as CloudAlertAct;
  const alertId = String(message.alertId ?? '');
  const record = String(message.record ?? '');
  const { store } = alertsOf(host);
  const alert = store.index().alerts.find((a) => a.id === alertId);
  if (!alert) return { ok: false, message: 'That alert is no longer on your cloud.' };
  const client = row.client!;

  if (kind === 'dismiss') {
    const raised = String(message.raised ?? '');
    store.update((index) => {
      const held = index.alerts.find((a) => a.id === alertId);
      // Of the raise the person saw: one raised since stays.
      if (held) held.dismissedRaise = raised;
    });
    return { ok: true, message: '' };
  }
  if (kind === 'pause') {
    if (!automationStore(host).pauseFromPhone(alert.automationId) && !promptStore(host).pauseFromPhone(alert.automationId)) return { ok: false, message: 'Your cloud no longer holds that automation.' };
    host.audit('automation-paused-by-device', { client, id: alert.automationId });
    stopResponding(host, alert.automationId);
    await automationsOf(host)?.stop(alert.automationId, 'paused');
    await promptRunsOf(host)?.stop(alert.automationId, 'paused');
    return { ok: true, message: 'Paused. Turn it on again from your Mac.' };
  }
  if (kind === 'delivered') {
    if (client !== host.state.owner) return { ok: false, message: 'only the owner Mac receives alerts' };
    store.update((index) => {
      const held = index.alerts.find((a) => a.id === alertId);
      if (held && record === 'report') held.reportDelivered = true;
      // Of the raise the Mac took: one raised since is still to come.
      else if (held && held.raised === String(message.raised ?? '')) held.delivered = true;
    });
    return { ok: true, message: '' };
  }
  if (kind !== 'approve' && kind !== 'undo') return { ok: false, message: 'unknown request' };

  const at = Number(message.at);
  const signed =
    host.state.enrolled.includes(client) &&
    Number.isFinite(at) &&
    Math.abs(host.now() - at) <= ALERT_ACT_WINDOW_MS &&
    verifyLine(client, LINE_PREFIX.alertAct, alertActSigningBytes({ act: kind, alertId, record, host: host.identity.publicKey, at }), String(message.sig ?? ''));
  if (!signed) {
    host.audit('approval-refused', { client, kind: `automation-${kind}`, reason: 'not signed by this device' });
    return { ok: false, message: 'Your cloud could not check that this came from your device.' };
  }
  if (!alert.actions.some((r) => r.id === record)) return { ok: false, message: 'That action is not on this alert.' };
  const { send } = responderSeams(host);
  const controls = responderControls(host, { onRecord: (r) => alertsOf(host).record(null, r), ...(send ? { send } : {}) });
  let done;
  try {
    done = kind === 'approve' ? await controls.approve(record) : await controls.undo(record);
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
  alertsOf(host).record(null, done);
  host.audit('automation-action', { client, kind, state: done.state });
  const ok = kind === 'approve' ? done.state === 'done' : done.state === 'undone';
  return { ok, message: ok ? (kind === 'approve' ? 'Done.' : 'Undone.') : (done.detail ?? done.state) };
}

export async function handleAlertOp(host: CloudHost, channel: string, row: HostSessionRow, message: AppMessage): Promise<void> {
  const req = String(message.req ?? '').slice(0, 64);
  const type = alertReplyType(req);
  if (!automationsListed(hostListsOf(host.opts)) || !row.client) return host.reply(channel, { type: 'error', op: message.type, message: 'unknown operation' });
  if (message.type === ALERT_MESSAGES.list) return host.reply(channel, { type, ...list(host, row.client) });
  if (message.type === ALERT_MESSAGES.get) return host.reply(channel, { type, alert: alertsOf(host).store.alert(String(message.id ?? '')) });
  host.reply(channel, { type, ...(await act(host, row, message)) });
}
