/**
 * Alerts, run history and the dead watch on the cloud host
 * (docs/system/cloud-automations-alerts.md). The host raises and pushes every
 * alert itself, whatever a model says, and only ever pushes a kind and a random
 * id (host-push.ts).
 *
 * A cloud run's end arrives through {@link onRunEnded} (host-automation-results.ts);
 * the claims report every end, on either side, through
 * {@link onAutomationOutcome}; the responder adds through
 * {@link addReport} and {@link responderHooks}.
 */
import { createHash } from 'node:crypto';
import { cutMiddle } from '../../orchestrator/command-outbox.js';
import type { CloudHostPushKind } from '../../relay/cloud-protocol.js';
import { computeNextRunAt, parseDurationMs, type ScheduleWhen } from '../../store/schedule-when.js';
import type { CloudAlertKind } from '../automation/alert-wire.js';
import { grantHash } from '../automation/grant.js';
import type { ResponderActionRecord, ResponderReport } from '../automation/responder-types.js';
import { promptSpecHash } from '../automation/prompt-spec.js';
import type { PromptAutomationSpec } from '../automation/prompt-types.js';
import type { AutomationGrant, AutomationOccurrence, AutomationRunResult } from '../automation/types.js';
import { isBehind } from '../automation/upload-wire.js';
import type { CloudHost } from './cloud-host.js';
import { ALERT_TEXT_BYTES, HostAlertStore, newAlertId, type AlertIndex, type AlertRecord } from './host-alert-store.js';
import type { AutomationOutcome } from './host-automation-lead.js';
import { automationStore, type WatchedAutomation } from './host-automation-store.js';
import { testedVersions } from './host-automation-version.js';
import { STILL_WAITING } from './host-prompt-automation-run.js';
import { promptStore } from './host-prompt-automation-store.js';
import { pushOf } from './host-push.js';

export type AlertTimes = {
  /** How often the watch looks. */
  checkMs: number;
  /** A set that has not arrived for this long is behind, not just on its way. */
  behindAfterMs: number;
  /** A stopped or behind alert is raised again this often while it lasts. */
  repeatMs: number;
  /** No watch is stopped sooner than this after it last counted. */
  stoppedMinMs: number;
  /** A gap this long between two looks of one process is time the host did not run. */
  gapMs: number;
  /** The relay is told to expect the next check-in within this. */
  deadlineMs: number;
};

export const ALERT_TIMES: AlertTimes = {
  checkMs: 60_000,
  behindAfterMs: 5 * 60_000,
  repeatMs: 24 * 3_600_000,
  stoppedMinMs: 15 * 60_000,
  gapMs: 5 * 60_000,
  deadlineMs: 15 * 60_000,
};

/** Actions kept on one alert. */
const ACTIONS_MAX = 50;

/**
 * How much before `repeatMs` a run's end raises its alert again: a daily
 * schedule fails a little earlier or later each day, and a day can be 23 hours.
 */
const RUN_EARLY_MS = 2 * 3_600_000;

export type RunEnded = {
  grant: AutomationGrant;
  occurrence: AutomationOccurrence;
  /** Null: it never ran, and `reason` says why. */
  result: AutomationRunResult | null;
  /** With a counted run: why its state was not kept. */
  reason?: string | null;
  report?: ResponderReport | null;
};

/**
 * When a watch counts as stopped: three intervals after `since`, and 15 minutes
 * at least. A one-time job, 15 minutes past due. Null: never.
 */
export function stoppedAt(when: ScheduleWhen, since: number, counted: boolean, minMs = ALERT_TIMES.stoppedMinMs): number | null {
  if (when.kind === 'once') return counted ? null : Math.max(new Date(when.at).getTime(), since) + minMs;
  if (when.kind === 'every') {
    const every = parseDurationMs(when.every);
    return every ? since + Math.max(3 * every, minMs) : null;
  }
  if (when.kind === 'ticket-assigned') return null;
  try {
    let at = since;
    for (let i = 0; i < 3; i++) at = computeNextRunAt(when, new Date(at)).getTime();
    return Math.max(at, since + minMs);
  } catch {
    return null;
  }
}

/** What a run printed, as plain text. */
function runText(result: AutomationRunResult): string {
  const blocks = [
    ...result.attempts.map((a, i) => `Attempt ${i + 1} (${a.status}):\n${a.output.replace(/\n$/, '')}`),
    ...result.notifications.map((n) => `Notification:\n${n}`),
    ...(result.refused.length ? [`Your cloud refused these requests:\n${result.refused.join('\n')}`] : []),
  ];
  return cutMiddle(blocks.join('\n\n'), ALERT_TEXT_BYTES, 'the rest was not kept');
}

const clock = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
/** A refusal the person has to act on: said at once, not after three intervals. */
const NEEDS_PERSON = /budget|spend limit/i;

/** What the alerts need of one automation, of either kind. */
type Alerted = Pick<AutomationGrant, 'id' | 'name' | 'when'> & { chatId: string | null };

/**
 * `command` is a command automation's own, for what only it has: versions and
 * tests. `behind`: a prompt automation's Mac has newer files than these.
 */
type Watched = { grant: Alerted; paused: boolean; phonePaused: boolean; command?: WatchedAutomation; behind?: boolean };

/** Said with its output where the output is taken (host-prompt-automation-report.ts). */
export const COMMAND_FAILED = 'its command did not succeed';

/** A run ended for a reason the person gave, or already knows of. */
const EXPECTED = new Set([STILL_WAITING, 'paused', 'deleted', 'its approval changed']);

class HostAlerts {
  readonly store: HostAlertStore;
  private checked = Number.NEGATIVE_INFINITY;
  /** Started, or back from a hold, since the last look. */
  private resumed = true;
  /** Pushes for the change being made. */
  private pushes: CloudHostPushKind[] = [];

  constructor(private readonly host: CloudHost) {
    this.store = new HostAlertStore(host);
  }

  get times(): AlertTimes {
    return { ...ALERT_TIMES, ...this.host.opts.automations?.alertTimes };
  }

  /**
   * Change the index, and push only once it is written. A run's end is told
   * again after a failed write, on every tick: nothing may push for each try.
   */
  private update<T>(change: (index: AlertIndex) => T): T {
    this.pushes = [];
    const out = this.store.update(change);
    for (const kind of this.pushes.splice(0)) pushOf(this.host).alert(kind);
    return out;
  }

  private watched(): Watched[] {
    return [
      ...automationStore(this.host)
        .watched()
        .map((w) => ({ grant: w.grant, paused: w.paused, phonePaused: w.phonePaused, command: w })),
      ...promptStore(this.host)
        .watched()
        .map((w) => ({ grant: w.spec, paused: w.paused, phonePaused: w.phonePaused, behind: w.behind })),
    ];
  }

  /** `repeatMs` for an alert a run's end raises. */
  private get eachDay(): number {
    const { repeatMs } = this.times;
    return repeatMs - Math.min(RUN_EARLY_MS, repeatMs / 12);
  }

  /** A new alert, or the same key raised again. Returns its id. */
  private raise(
    index: AlertIndex,
    input: { key: string; kind: CloudAlertKind; grant: Alerted; title: string; text: string; repeatMs?: number; again?: boolean },
  ): string {
    const now = this.host.now();
    const held = index.alerts.find((a) => a.key === input.key);
    if (held) {
      this.store.writeBody(held.id, { ...this.store.body(held.id), text: input.text });
      // Once per occurrence, unless it has more to say; a lasting state again after a day.
      if (!input.again && (input.repeatMs === undefined || now - held.at < input.repeatMs)) return held.id;
      // New to every device and to the Mac, which has not had this raise.
      Object.assign(held, { at: now, raised: newAlertId(), delivered: false });
      index.alerts.splice(index.alerts.indexOf(held), 1);
      index.alerts.unshift(held);
      this.pushes.push(input.kind);
      return held.id;
    }
    const record: AlertRecord = {
      id: newAlertId(),
      key: input.key,
      kind: input.kind,
      automationId: input.grant.id,
      chatId: input.grant.chatId ?? '',
      name: input.grant.name,
      title: input.title,
      at: now,
      raised: newAlertId(),
      dismissedRaise: null,
      delivered: false,
      reportDelivered: false,
      hasReport: false,
      actions: [],
    };
    // The words first: a row never names words that are not there.
    this.store.writeBody(record.id, { text: input.text, report: null });
    index.alerts.unshift(record);
    this.pushes.push(input.kind);
    return record.id;
  }

  private clear(index: AlertIndex, automationId: string, kind: CloudAlertKind): void {
    index.alerts = index.alerts.filter((a) => a.automationId !== automationId || a.kind !== kind);
  }

  private counted(index: AlertIndex, automationId: string, grant: Alerted | undefined): void {
    const watch = index.watch[automationId];
    const ran = grant?.when.kind === 'once' ? { ran: grant.when.at } : {};
    index.watch[automationId] = { ...watch, ...ran, since: this.host.now(), down: 0, counted: true, problem: null };
    this.clear(index, automationId, 'stopped');
  }

  private stopped(index: AlertIndex, grant: Alerted, why: string, repeatMs: number): void {
    const watch = index.watch[grant.id];
    const last = watch?.counted ? `No run has succeeded since ${clock(watch.since)}.` : 'No run has succeeded.';
    this.raise(index, { key: `stopped:${grant.id}`, kind: 'stopped', grant, title: `${grant.name} stopped running`, text: `${last} ${why}`, repeatMs });
  }

  onRunEnded({ grant, occurrence, result, reason, report }: RunEnded): string | null {
    const key = `${grant.id}:${occurrence.due}`;
    const alertId = this.update((index) => {
      if (result?.counted && reason) this.stateNotKept(index, grant, reason);
      // Told again, when its state turns out not to be keepable or with a result it did not have.
      const loud = result === null ? 0 : result.quiet ? 1 : 2;
      const before = index.runs.find((r) => r.run === key);
      if (before && loud <= before.loud) {
        if (reason) before.error = reason;
        return before.alertId;
      }
      if (before) index.runs.splice(index.runs.indexOf(before), 1);
      const now = this.host.now();
      const ok = result !== null && result.counted && result.refused.length === 0;
      const status = result?.attempts.at(-1)?.status;
      const why = ok ? null : reason || (result?.refused.length ? 'Your cloud refused a request it made.' : status ? `The last attempt ended with ${status}.` : 'It did not run.');
      index.watch[grant.id] ??= { since: now };
      if (ok) this.counted(index, grant.id, grant);
      else index.watch[grant.id]!.problem = why;
      if (!result && NEEDS_PERSON.test(why ?? '')) this.stopped(index, grant, why!, this.eachDay);
      // Not quiet: stored and pushed, before any model has read it. A lost run has its alert already.
      const id =
        result && !result.quiet
          ? this.raise(index, { key, kind: 'alert', grant, title: `${grant.name} has an alert`, text: runText(result), again: before !== undefined })
          : (index.alerts.find((a) => a.key === key)?.id ?? null);
      index.runs.unshift({ run: key, automationId: grant.id, at: now, ok, quiet: result?.quiet ?? false, error: why ?? reason ?? null, alertId: id, loud, approved: grantHash(grant) });
      return id;
    });
    if (alertId && report) this.addReport(alertId, report);
    return alertId;
  }

  /** Each run repeats from the older state until one is kept: said at once, then daily. */
  private stateNotKept(index: AlertIndex, grant: Alerted, reason: string): void {
    const text = `${reason.charAt(0).toUpperCase()}${reason.slice(1)}`;
    this.raise(index, { key: `state:${grant.id}`, kind: 'alert', grant, title: `${grant.name} did not keep its state`, text, repeatMs: this.eachDay });
  }

  /** A prompt run counted and the state it left was not taken. */
  onPromptStateNotKept(spec: PromptAutomationSpec, reason: string): void {
    this.update((index) => this.stateNotKept(index, spec, reason));
  }

  /** Something a prompt run has to tell. True: it was pushed. */
  sayOfRun(spec: PromptAutomationSpec, { key, title, text, daily }: { key: string; title: string; text: string; daily?: boolean }): boolean {
    return this.update((index) => {
      this.raise(index, { key, kind: 'alert', grant: spec, title, text, ...(daily ? { repeatMs: this.eachDay } : {}) });
      return this.pushes.length > 0;
    });
  }

  onOutcome(outcome: AutomationOutcome): void {
    const found = this.watched().find((w) => w.grant.id === outcome.id);
    this.update((index) => {
      if (outcome.outcome === 'counted') return this.counted(index, outcome.id, found?.grant);
      const watch = (index.watch[outcome.id] ??= { since: this.host.now() });
      if (outcome.by === 'mac') watch.problem = 'The last run on your Mac did not succeed.';
      // Nobody can say it ran and it may not run again: the person is told (claims doc).
      if (!outcome.alert || !found) return;
      const key = `${outcome.id}:${outcome.due ?? outcome.run}`;
      const text = 'Nobody can say whether this run happened. It is not marked safe to run twice, so it is not run again.';
      this.raise(index, { key, kind: 'alert', grant: found.grant, title: `${found.grant.name} has an alert`, text });
    });
  }

  /**
   * The cloud's record of a prompt run it made, after the claim's own report. One
   * that did not count is said at once: its chat has no alert of its own.
   */
  onPromptRunEnded(spec: PromptAutomationSpec, outcome: AutomationOutcome, said = false): void {
    if (outcome.by !== 'cloud') return;
    const key = `${spec.id}:${outcome.due ?? outcome.run}`;
    this.update((index) => {
      if (index.runs.some((r) => r.run === key)) return;
      const now = this.host.now();
      const ok = outcome.outcome === 'counted';
      const why = ok ? null : outcome.alert ? 'Whether it ran is not known.' : (outcome.reason ?? 'It did not run.');
      const watch = (index.watch[spec.id] ??= { since: now });
      let alertId = index.alerts.find((a) => a.key === key)?.id ?? null;
      // The model's words (`said`) are not the host's: they say nothing of the kind, and are one reason however put.
      if (why && (said || !EXPECTED.has(why))) {
        watch.problem = why;
        if (!said && NEEDS_PERSON.test(why)) this.stopped(index, spec, why, this.eachDay);
        else if (why !== COMMAND_FAILED) {
          // One alert for each reason, raised again daily while it goes on: a short schedule would fill the queue.
          const reason = said ? 'said' : createHash('sha256').update(why).digest('hex').slice(0, 16);
          alertId ??= this.raise(index, { key: `failed:${spec.id}:${reason}`, kind: 'alert', grant: spec, title: `${spec.name} did not run`, text: why, repeatMs: this.eachDay });
        }
      }
      index.runs.unshift({ run: key, automationId: spec.id, at: now, ok, quiet: ok, error: why, alertId, loud: 0, approved: promptSpecHash(spec) });
    });
  }

  /**
   * The responder's report, or the host's own word that there is none. `push`:
   * what to push with it. A null report is the bare push.
   */
  addReport(alertId: string, report: ResponderReport | null, push: CloudHostPushKind | null = null): void {
    if (!report) {
      if (this.store.index().alerts.some((a) => a.id === alertId)) pushOf(this.host).alert('unanswered');
      return;
    }
    const known = this.update((index) => {
      const alert = index.alerts.find((a) => a.id === alertId);
      if (!alert) return false;
      this.store.writeBody(alert.id, { ...this.store.body(alert.id), report });
      Object.assign(alert, { hasReport: true, reportDelivered: false });
      return true;
    });
    if (!known) return;
    for (const record of report.actions) this.record(alertId, record);
    if (push) pushOf(this.host).alert(push);
  }

  /**
   * One action record, new or changed. `alertId` null: every alert that holds it
   * (an Approve, an Undo, or what the vendor said). A record is pushed once,
   * however often it is reported.
   */
  record(alertId: string | null, record: ResponderActionRecord): void {
    this.update((index) => {
      if (alertId === null) {
        for (const alert of index.alerts) alert.actions = alert.actions.map((r) => (r.id === record.id ? { ...record } : r));
        return;
      }
      const alert = index.alerts.find((a) => a.id === alertId);
      if (!alert) return;
      const at = alert.actions.findIndex((r) => r.id === record.id);
      if (at >= 0) {
        alert.actions[at] = { ...record };
        return;
      }
      // A refusal did nothing, and planted text can cause any number of them.
      if (record.state === 'refused' || alert.actions.length >= ACTIONS_MAX) return;
      alert.actions.push({ ...record });
      this.pushes.push('action');
    });
  }

  tick(): void {
    if (this.host.hostState !== 'serving') {
      this.resumed = true;
      return;
    }
    const now = this.host.now();
    if (now - this.checked < this.times.checkMs) return;
    this.checked = now;
    this.check(now, this.resumed);
    this.resumed = false;
  }

  private check(now: number, resumed: boolean): void {
    const times = this.times;
    const rows = this.watched();
    this.update((index) => {
      const gap = index.checked === undefined ? 0 : now - index.checked;
      // After a start or a hold, all of it; otherwise only a gap no tick of its own leaves.
      const down = resumed || gap > times.gapMs ? Math.max(0, gap - times.checkMs) : 0;
      index.checked = now;
      for (const id of Object.keys(index.watch)) {
        if (rows.some((r) => r.grant.id === id)) continue;
        delete index.watch[id];
        for (const kind of ['stopped', 'behind', 'version'] as const) this.clear(index, id, kind);
      }
      for (const row of rows) {
        const { grant } = row;
        const watch = (index.watch[grant.id] ??= { since: now });
        if (row.paused || row.phonePaused) {
          watch.paused = true;
          delete watch.behindSince;
          this.clear(index, grant.id, 'stopped');
          this.clear(index, grant.id, 'behind');
          continue;
        }
        if (watch.paused) {
          delete watch.paused;
          Object.assign(watch, { since: now, down: 0 });
        }
        // A new schedule starts the count again, and what was said of the old one goes.
        const when = JSON.stringify(grant.when);
        if (watch.when !== undefined && watch.when !== when) {
          Object.assign(watch, { since: now, down: 0, problem: null });
          delete watch.counted;
          this.clear(index, grant.id, 'stopped');
        }
        watch.when = when;
        // Time the host was held or down is not time the watch failed: the held push and the relay say that.
        const once = grant.when.kind === 'once' ? grant.when.at : null;
        const from = once === null ? watch.since : Math.max(new Date(once).getTime(), watch.since);
        if (down > 0) watch.down = (watch.down ?? 0) + Math.max(0, now - Math.max(now - down, from));
        const lost = watch.down ?? 0;
        const done = once === null ? watch.counted === true : watch.ran === once;
        const at = stoppedAt(grant.when, once === null ? watch.since + lost : watch.since, done, times.stoppedMinMs);
        const due = at === null || once === null ? at : at + lost;
        if (due !== null && now >= due) this.stopped(index, grant, watch.problem ?? 'Nothing has reported a run.', times.repeatMs);

        if (!row.command) {
          this.behind(index, watch, grant, row.behind === true);
          continue;
        }
        const { current, failed } = testedVersions(automationStore(this.host), row.command.grant);
        const unworkable = current !== undefined && failed === row.command.version && current.version !== row.command.version;
        this.behind(index, watch, grant, isBehind(row.command), unworkable);
        this.version(index, row.command.grant);
      }
    });
    // A dead host cannot say so: the relay does, when this stops arriving. Null when there is nothing to watch.
    const watching = rows.some((r) => !r.paused && !r.phonePaused);
    pushOf(this.host).deadline(watching ? times.deadlineMs : null);
  }

  /** Behind: the Mac's newest files are not here, or they are and did not work, so the version before runs. */
  private behind(index: AlertIndex, watch: AlertIndex['watch'][string], grant: Alerted, missing: boolean, unworkable = false): void {
    if (!missing) delete watch.behindSince;
    else watch.behindSince ??= this.host.now();
    if (!unworkable && !missing) return this.clear(index, grant.id, 'behind');
    // A version that failed is settled; one still on its way has a few minutes.
    if (!unworkable && this.host.now() - watch.behindSince! < this.times.behindAfterMs) return;
    const text = unworkable
      ? 'The newest version of this automation’s files did not work in your cloud, so it runs the one before.'
      : 'Your cloud is still running an earlier version of this automation. Open Sideboard on your Mac to see why.';
    this.raise(index, { key: `behind:${grant.id}`, kind: 'behind', grant, title: `${grant.name} in your cloud is behind your Mac`, text, repeatMs: this.times.repeatMs });
  }

  /** A new version passed its test and is what runs now: said each time, with the names of what changed. */
  private version(index: AlertIndex, grant: AutomationGrant): void {
    const watch = index.watch[grant.id]!;
    const approved = grantHash(grant);
    const { current, failed } = testedVersions(automationStore(this.host), grant);
    if (!current || (watch.version === current.version && watch.approved === approved)) return;
    const files = Object.fromEntries(current.files.map((f) => [f.path, createHash('sha256').update(f.bytes).digest('hex')]));
    // A new approval is the person's own doing, and going back to the version before is not a new one.
    if (watch.version && watch.approved === approved && watch.version !== failed) {
      const changed = Object.keys(files).filter((path) => watch.files?.[path] !== files[path]);
      const names = changed.map((path) => path.split('/').pop()).join(', ');
      this.raise(index, {
        key: `version:${grant.id}:${current.version}`,
        kind: 'version',
        grant,
        title: `Your cloud is running a new version of ${grant.name}`,
        text: `Changed: ${names || 'file contents'}. The approved limits did not change.`,
      });
    }
    Object.assign(watch, { version: current.version, approved, files });
  }
}

const alerts = new WeakMap<CloudHost, HostAlerts>();

export function alertsOf(host: CloudHost): HostAlerts {
  let held = alerts.get(host);
  if (!held) alerts.set(host, (held = new HostAlerts(host)));
  return held;
}

/** The end of one cloud firing. Returns the alert it raised, for the responder's report. */
export const onRunEnded = (host: CloudHost, ended: RunEnded): string | null => alertsOf(host).onRunEnded(ended);

export const onAutomationOutcome = (host: CloudHost, outcome: AutomationOutcome): void => alertsOf(host).onOutcome(outcome);

export const addReport = (host: CloudHost, alertId: string, report: ResponderReport | null, push: CloudHostPushKind | null = null): void =>
  alertsOf(host).addReport(alertId, report, push);

/** Give these to `createResponder` for one alert: its records land on the card, pushed once each. */
export const responderHooks = (host: CloudHost, alertId: string) => ({
  onRecord: (record: ResponderActionRecord): void => alertsOf(host).record(alertId, record),
  onChange: (record: ResponderActionRecord): void => alertsOf(host).record(null, record),
});

export const onPromptRunEnded = (host: CloudHost, spec: PromptAutomationSpec, outcome: AutomationOutcome, said = false): void =>
  alertsOf(host).onPromptRunEnded(spec, outcome, said);

export const onPromptStateNotKept = (host: CloudHost, spec: PromptAutomationSpec, reason: string): void =>
  alertsOf(host).onPromptStateNotKept(spec, reason);

export const sayOfRun = (host: CloudHost, spec: PromptAutomationSpec, said: { key: string; title: string; text: string; daily?: boolean }): boolean =>
  alertsOf(host).sayOfRun(spec, said);

/** Called each tick of a host that runs automations. */
export const tickAlerts = (host: CloudHost): void => alertsOf(host).tick();
