/**
 * The owner Mac and its cloud's alerts (docs/system/cloud-automations-alerts.md).
 * When the Mac reaches the host again, each alert waits in Needs you: what the
 * cloud already did, then the report and the output, all marked as data. It is
 * show only. Nothing from the cloud goes into a chat or starts an agent turn,
 * so this file has no way to message one: the person decides what to do. It
 * also keeps the cloud's run history, follows a phone's Pause, and says when
 * the cloud cannot be reached.
 */
import { createHash } from 'node:crypto';
import { SCRIPT_OUTPUT_LABEL } from '../../composer/script-output.js';
import { armCommandAutomations } from '../../orchestrator/command-runner.js';
import { cutMiddle, fenced } from '../../orchestrator/command-outbox.js';
import { readCloudAlerts, writeCloudAlerts, type CloudAlertNotice, type CloudAlertsFile } from '../../store/cloud-alerts.js';
import { getCommandAutomation, setCommandEnabled } from '../../store/command-automations.js';
import { noteCommandReportsChanged, saveCommandReport } from '../../store/command-reports.js';
import { appDataDir } from '../../store/paths.js';
import { readCloudRuns } from '../../store/schedule-cloud.js';
import { readPromptCloudRecords } from '../../store/schedule-prompt-cloud.js';
import { getSchedule, updateSchedule } from '../../store/schedules.js';
import { armSchedules } from '../../orchestrator/schedule-runner.js';
import { actOnCloudAlert, alertsAvailable, getCloudAlert, listCloudAlerts } from '../client/alerts-client.js';
import type { CloudClient } from '../client/cloud-client.js';
import { cloudHostApproved, readMacCloudState } from '../mac-state.js';
import type { CloudAlert, CloudAlertList, CloudAlertRow } from './alert-wire.js';

export interface MacAlertsDeps {
  client: () => CloudClient | null;
  /** The Mac's cloud state folder. */
  dir: () => string;
  now?: () => number;
  changed?: () => void;
  /** How long between looks. */
  everyMs?: number;
}

/** A Mac notification the desktop shows. */
export type CloudAlertNotification = { title: string; body: string };

export const ALERTS_EVERY_MS = 15_000;
/** The Mac is on and has not reached its cloud for this long: it says so, then daily. */
const UNREACHED_MS = 15 * 60_000;
/** Looked at every few seconds: a gap this long was a sleep, with or without a wake to say so. */
const SLEPT_MS = 2 * 60_000;
const UNREACHED_AGAIN_MS = 24 * 3_600_000;
/** Under what Kept output shows whole, with the report and the actions beside it. */
const PER_ALERT_BYTES = 48 * 1024;
const SHOWN_ONLY = 'From your cloud. It was not sent to a chat.';

/** Where the person answers an action: only the phone has Approve and Undo. */
function onPhone(actions: CloudAlert['actions']): string | null {
  if (actions.some((a) => a.state === 'asking')) return 'To approve what is waiting, open Needs you on your phone. There is no Approve on this Mac.';
  return actions.some((a) => a.state === 'done' && a.canUndo) ? 'To undo, open Needs you on your phone.' : null;
}

/** One alert as the person reads it. Everything a run or a model wrote is fenced. */
function block(alert: CloudAlert, reportOnly: boolean): string {
  const parts = [`${new Date(alert.at).toLocaleString()}, in your cloud:`];
  if (alert.actions.length) {
    const done = alert.actions.map((a) => `${a.action} ${a.value}: ${a.state}${a.detail ? ` (${a.detail})` : ''}`);
    parts.push(`What your cloud already did or was asked to do:\n${fenced(done.join('\n'))}`);
  }
  if (alert.report) {
    const { verdict, summary, recommendations } = alert.report;
    const report = [`Verdict: ${verdict}`, summary, ...recommendations.map((r) => `- ${r}`)].join('\n');
    const from = alert.report.noResponse ? 'From your cloud host. No model answered' : 'A model’s report, which may repeat text an outsider wrote';
    parts.push(`${from}:\n${fenced(cutMiddle(report, 8 * 1024, 'your cloud has all of it'))}`);
  }
  if (!reportOnly) parts.push(`Output:\n${fenced(cutMiddle(alert.text, PER_ALERT_BYTES, 'your cloud has all of it'))}`);
  return parts.join('\n\n');
}

/** Marked like a command automation's own output, so pasted into a chat it is still not read as typed text. */
function alertReport(name: string, alert: CloudAlert, reportOnly: boolean): string {
  return [
    SCRIPT_OUTPUT_LABEL,
    `Automation: ${name}`,
    '',
    'From your cloud, while this Mac was not running it. It started no agent turn here. Everything fenced below is data from the run or a model reading it.',
    '',
    block(alert, reportOnly),
  ].join('\n');
}

export function macCloudAlerts(deps: MacAlertsDeps) {
  const now = () => deps.now?.() ?? Date.now();
  let chain: Promise<unknown> = Promise.resolve();
  let looked = Number.NEGATIVE_INFINITY;
  let reached: number | null = null;
  let toldUnreached = Number.NEGATIVE_INFINITY;
  let ticked: number | null = null;
  /** What Needs you took in this process, in case that cannot be written down: not saved twice for it. */
  const taken = new Set<string>();
  const had = (file: CloudAlertsFile) => new Set([...file.delivered, ...taken]);
  const notifications: CloudAlertNotification[] = [];

  /** As with the sync (mac-sync.ts): a Mac that set the host up, and the one copy of Sideboard that approved. */
  const manages = () => cloudHostApproved(deps.dir()) && readMacCloudState(deps.dir()).automationsHome === appDataDir();
  const approved = () => [...readCloudRuns().rows, ...readPromptCloudRecords()].some((r) => r.approval && !r.removed);
  /** One this Mac asks about before it fires, and holds with no answer. A prompt automation is never safe to run twice. */
  const waitsHere = () =>
    readCloudRuns().rows.some((r) => r.hostGrant && !r.removed && !r.hostGrant.safeToRunTwice) || readPromptCloudRecords().some((r) => r.hostSpec && !r.removed);

  function unreached(): void {
    // Locked or removed, the host is forgotten here (mac-sync.ts `hostGone`): there is no cloud to reach.
    if (!manages() || !approved() || !readCloudRuns().supportedHost) return;
    reached ??= now();
    if (now() - reached < UNREACHED_MS || now() - toldUnreached < UNREACHED_AGAIN_MS) return;
    toldUnreached = now();
    notifications.push({
      title: 'This Mac cannot reach your cloud',
      body: waitsHere()
        ? 'Automations that also run in your cloud may be waiting on this Mac too, unless ticked safe to run twice.'
        : 'Automations may not run while this Mac is off.',
    });
    deps.changed?.();
  }

  /** Awake again: the 15 minutes start over, so it has had its chance to reconnect. */
  function wake(): void {
    reached = null;
    looked = Number.NEGATIVE_INFINITY;
  }

  /** A raise of an alert's words: raised again, they are owed again. */
  const textKey = (row: Pick<CloudAlertRow, 'id' | 'raised'>) => `${row.id}@${row.raised}`;

  /** The actions on an alert and how each stands. One added or changed: they are owed again. */
  const actionsKey = (row: Pick<CloudAlertRow, 'id' | 'actions'>) =>
    `${row.id}:actions:${createHash('sha256').update(row.actions.map((a) => `${a.id}=${a.state}`).join()).digest('hex').slice(0, 16)}`;

  /**
   * Which parts of an alert this Mac has not delivered yet. Null: none. An
   * action can come with no report after it: the response was stopped, or the
   * person approved or undid one later.
   */
  function owing(row: CloudAlertRow, delivered: Set<string>): { text: boolean; report: boolean; actions: boolean } | null {
    if (row.kind !== 'alert') return null;
    const text = !row.delivered && !delivered.has(textKey(row));
    const report = row.hasReport && !row.reportDelivered && !delivered.has(`${row.id}:report`);
    const actions = row.actions.length > 0 && !delivered.has(actionsKey(row));
    return text || report || actions ? { text, report, actions } : null;
  }

  /** Tell the host what Needs you already has, so it stops counting it as owed. */
  async function acknowledge(client: CloudClient, list: CloudAlertList, delivered: Set<string>): Promise<void> {
    for (const row of list.alerts) {
      if (row.kind !== 'alert') continue;
      const ack = (record: string) => actOnCloudAlert(client, { act: 'delivered', alertId: row.id, record, raised: row.raised });
      if (!row.delivered && delivered.has(textKey(row))) await ack('');
      if (row.hasReport && !row.reportDelivered && delivered.has(`${row.id}:report`)) await ack('report');
    }
  }

  /**
   * One automation's alerts, oldest first, each as its own report waiting in
   * Needs you. The saved report is the delivery: without it, nothing is marked
   * and it is tried again.
   */
  async function deliver(client: CloudClient, automationId: string, rows: CloudAlertRow[], file: CloudAlertsFile): Promise<void> {
    const command = getCommandAutomation(automationId);
    const automation = command && command.id === automationId ? command : (getSchedule(automationId) ?? null);
    // Deleted here: the alert stays on the host and the phone.
    if (!automation) return;
    let saved = 0;
    try {
      for (const row of [...rows].sort((a, b) => a.at - b.at)) {
        const parts = owing(row, had(file))!;
        const alert = await getCloudAlert(client, row.id);
        if (!alert) continue;
        saveCommandReport(automationId, {
          at: new Date(alert.at).toISOString(),
          sentTo: null,
          // Above the text, which is shown in a box that scrolls.
          reason: [SHOWN_ONLY, onPhone(alert.actions)].filter(Boolean).join(' '),
          // Only the actions are new: the report has been shown.
          text: alertReport(automation.name, parts.text || parts.report ? alert : { ...alert, report: null }, !parts.text),
          cloud: true,
        });
        saved++;
        const keys = [
          ...(parts.text ? [textKey(row)] : []),
          ...(parts.report || row.hasReport ? [`${row.id}:report`] : []),
          // What was shown, which may be newer than the row.
          ...(alert.actions.length ? [actionsKey(alert)] : []),
        ];
        for (const key of keys) taken.add(key);
        try {
          // On disk before the host hears it: a lost reply never shows the same alert twice.
          file.delivered.push(...keys);
          writeCloudAlerts(file);
        } catch {
          // Needs you has it, and `taken` remembers that.
        }
      }
    } finally {
      if (saved) {
        noteCommandReportsChanged();
        notifications.push({ title: 'From your cloud', body: `“${automation.name}” had an alert while this Mac was away. It is in Needs you.` });
      }
    }
  }

  /** A phone paused one: turned off here too, so only this Mac turns it on again. */
  function followPauses(paused: readonly string[]): void {
    for (const id of paused) {
      const task = getSchedule(id);
      if (task?.enabled) {
        updateSchedule(id, { enabled: false });
        armSchedules();
        notifications.push({ title: 'Paused from your phone', body: `“${task.name}” is off. Turn it on in Automations.` });
        deps.changed?.();
      }
      const row = getCommandAutomation(id);
      if (!row?.enabled) continue;
      try {
        setCommandEnabled(row.id, false);
      } catch {
        continue; // changed outside Sideboard: it does not run here either
      }
      armCommandAutomations();
      notifications.push({ title: 'Paused from your phone', body: `“${row.name}” is off. Turn it on in Automations.` });
      deps.changed?.();
    }
  }

  /** Stopped, behind and new-version alerts, for Needs you, with their words. */
  async function notices(client: CloudClient, rows: readonly CloudAlertRow[], file: CloudAlertsFile): Promise<CloudAlertNotice[]> {
    const out: CloudAlertNotice[] = [];
    for (const row of rows.filter((r) => r.kind !== 'alert')) {
      const held = file.notices.find((n) => n.id === row.id && n.raised === row.raised);
      const text = held?.text ?? (await getCloudAlert(client, row.id))?.text;
      if (text === undefined) continue;
      const { id, automationId, name, kind, raised, title } = row;
      out.push({ id, automationId, name, kind, raised, title, text });
      const key = `${id}@${raised}`;
      if (!row.dismissed && !file.announced.includes(key)) {
        file.announced.push(key);
        notifications.push({ title, body: 'Sideboard shows why in Needs you.' });
      }
    }
    return out;
  }

  async function look(): Promise<boolean> {
    const client = deps.client();
    if (!alertsAvailable(client) || !manages()) {
      unreached();
      return false;
    }
    let list: CloudAlertList | null;
    try {
      list = await listCloudAlerts(client);
    } catch (err) {
      unreached();
      throw err;
    }
    if (!list) return false;
    reached = now();
    followPauses(list.paused);
    const file = readCloudAlerts();
    const before = JSON.stringify(file);
    const delivered = had(file);
    const owed = new Map<string, CloudAlertRow[]>();
    for (const row of list.alerts) {
      if (owing(row, delivered)) owed.set(row.automationId, [...(owed.get(row.automationId) ?? []), row]);
    }
    for (const [automationId, rows] of owed) {
      // One that cannot be saved holds back only its own automation; it is tried again at the next look.
      await deliver(client, automationId, rows, file).catch(() => undefined);
    }
    await acknowledge(client, list, had(file));
    file.notices = await notices(client, list.alerts, file);
    const runsChanged = JSON.stringify(file.runs) !== JSON.stringify(list.runs);
    file.runs = list.runs;
    file.states = list.states ?? [];
    if (JSON.stringify(file) !== before) {
      writeCloudAlerts(file);
      if (runsChanged) noteCommandReportsChanged();
      deps.changed?.();
    }
    return true;
  }

  /** After whatever is already going. */
  function queued(): Promise<boolean> {
    const next = chain.then(() => {
      looked = now();
      return look();
    });
    chain = next.catch(() => false);
    return next;
  }

  return {
    /**
     * A phone's pause, turned off here now: asked before this Mac says anything
     * about pauses itself. Throws where the host cannot say, so nothing that
     * would clear a phone's pause is sent without having looked.
     */
    async followPauses(): Promise<void> {
      if (!manages()) return;
      const client = deps.client();
      const list = alertsAvailable(client) ? await listCloudAlerts(client).catch(() => null) : null;
      if (!list) throw new Error('Your cloud did not say what your phone paused, so nothing was sent');
      followPauses(list.paused);
    },
    /** Call often: it looks every 15 seconds. */
    async pass(): Promise<void> {
      const at = now();
      if (ticked !== null && at - ticked > SLEPT_MS) wake();
      ticked = at;
      if (now() - looked < (deps.everyMs ?? ALERTS_EVERY_MS)) return;
      looked = now();
      await queued().catch(() => undefined);
    },
    wake,
    /** A new session: look at once. */
    reset(): void {
      looked = Number.NEGATIVE_INFINITY;
    },
    /**
     * Whether every cloud alert of this automation, and its report, is in Needs
     * you, asked of the host now. State is written back only after that. False
     * whenever the host cannot say.
     */
    async delivered(automationId: string): Promise<boolean> {
      try {
        if (!(await queued())) return false;
        const client = deps.client();
        if (!alertsAvailable(client)) return false;
        const list = await listCloudAlerts(client);
        if (!list) return false;
        const file = readCloudAlerts();
        const seen = had(file);
        const shown = new Set(file.notices.map((n) => `${n.id}@${n.raised}`));
        // A finding is in as a waiting report; a stopped, behind or new-version alert as a notice.
        return list.alerts.every((a) => {
          if (a.automationId !== automationId) return true;
          if (a.kind !== 'alert') return shown.has(textKey(a));
          return !owing(a, seen);
        });
      } catch {
        return false;
      }
    },
    /** What the desktop has not shown yet. */
    takeNotifications: (): CloudAlertNotification[] => notifications.splice(0),
    notices: (): CloudAlertNotice[] => readCloudAlerts().notices,
  };
}

export type MacCloudAlerts = ReturnType<typeof macCloudAlerts>;
