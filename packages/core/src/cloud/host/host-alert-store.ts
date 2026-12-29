/**
 * The cloud host's alerts and run history (docs/system/cloud-automations-alerts.md),
 * under `/data/automations/alerts/`, encrypted with the automations' key and
 * deleted by Lock with them. Outside the journal: what a run printed is read
 * only over a device's sealed session.
 */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { CloudAlert, CloudAlertRow, CloudRunRow } from '../automation/alert-wire.js';
import type { ResponderReport } from '../automation/responder-types.js';
import { toB64url } from '../encoding.js';
import type { CloudHost } from './cloud-host.js';
import { MirrorFiles } from './host-mirror-store.js';

export type AlertRecord = Omit<CloudAlertRow, 'dismissed' | 'hasReport'> & {
  chatId: string;
  /** The occurrence it is for, so one occurrence is one alert. */
  key: string;
  /** The raise a device dismissed. */
  dismissedRaise: string | null;
  hasReport: boolean;
};

type Body = { text: string; report: ResponderReport | null };

/** What the watch remembers of one automation. */
export type Watch = {
  /** When a run last counted, or when the automation was first watched or resumed. */
  since: number;
  /** Time since then that the host did not run: it is no failure of the watch. */
  down?: number;
  counted?: true;
  /** The schedule being watched, and the time a one-time job ran for. */
  when?: string;
  ran?: string;
  paused?: true;
  /** Why the last run did not count. */
  problem?: string | null;
  behindSince?: number;
  /** The version taken, and under which approval. */
  version?: string;
  approved?: string;
  files?: Record<string, string>;
};

/** `loud`: how much the run had to say. 0 no result, 1 quiet, 2 not quiet. */
/** `approved`: the approval it ran under. */
export type RunRecord = CloudRunRow & { loud: number; approved?: string };

export type AlertIndex = {
  alerts: AlertRecord[];
  runs: RunRecord[];
  watch: Record<string, Watch>;
  /** When the watch last looked. A long gap since then is time the host was not running. */
  checked?: number;
};

/** Alerts and runs kept per automation, besides alerts the Mac has not had. */
export const KEPT_PER_AUTOMATION = 100;
const UNDELIVERED_MAX = 500;
/** The text of one alert. */
export const ALERT_TEXT_BYTES = 64 * 1024;
const STORE_MAX_BYTES = 128 * 1024 * 1024;

export const newAlertId = (): string => toB64url(randomBytes(16));

export class HostAlertStore {
  private readonly files: MirrorFiles;

  constructor(host: CloudHost) {
    this.files = new MirrorFiles(
      join(host.store.dir, 'automations', 'alerts'),
      () => host.store.automationKey(),
      () => host.store.stopped || host.locked,
      STORE_MAX_BYTES,
    );
  }

  index(): AlertIndex {
    return this.files.json<AlertIndex>('index') ?? { alerts: [], runs: [], watch: {} };
  }

  /** Read, change and write in one step: nothing here awaits. */
  update<T>(change: (index: AlertIndex) => T): T {
    const index = this.index();
    const before = JSON.stringify(index);
    const held = new Set(index.alerts.map((a) => a.id));
    let out: T;
    try {
      out = change(index);
      this.trim(index);
      // Past the cap too: an alert is never lost to the size of older ones.
      if (JSON.stringify(index) !== before) this.files.writeJson('index', index, true);
    } catch (err) {
      // The list reads as before, so words written for a row it never got belong to nothing.
      for (const a of index.alerts) if (!held.has(a.id)) this.removeBody(a.id);
      throw err;
    }
    // Only now: a list that could not be saved still names them.
    for (const a of index.alerts) held.delete(a.id);
    for (const id of held) this.removeBody(id);
    return out;
  }

  private removeBody(id: string): void {
    this.files.remove(`b-${safe(id)}`);
  }

  body(id: string): Body {
    return this.files.json<Body>(`b-${safe(id)}`) ?? { text: '', report: null };
  }

  writeBody(id: string, body: Body): void {
    this.files.writeJson(`b-${safe(id)}`, body, true);
  }

  row(record: AlertRecord): CloudAlertRow {
    const { chatId: _chat, key: _key, dismissedRaise, ...row } = record;
    return { ...row, dismissed: dismissedRaise === record.raised };
  }

  alert(id: string): CloudAlert | null {
    const record = this.index().alerts.find((a) => a.id === id);
    if (!record) return null;
    return { ...this.row(record), ...this.body(id) };
  }

  /** Newest first. */
  private trim(index: AlertIndex): void {
    const seen = new Map<string, number>();
    let undelivered = 0;
    index.alerts = index.alerts.filter((a) => {
      const owed = a.kind === 'alert' && !a.delivered && ++undelivered <= UNDELIVERED_MAX;
      const n = (seen.get(a.automationId) ?? 0) + 1;
      seen.set(a.automationId, n);
      return owed || n <= KEPT_PER_AUTOMATION;
    });
    const runs = new Map<string, number>();
    const loud = new Map<string, number>();
    index.runs = index.runs.filter((r) => {
      const n = (runs.get(r.automationId) ?? 0) + 1;
      runs.set(r.automationId, n);
      const l = r.quiet ? 0 : (loud.get(r.automationId) ?? 0) + 1;
      if (!r.quiet) loud.set(r.automationId, l);
      return n <= KEPT_PER_AUTOMATION || (!r.quiet && l <= KEPT_PER_AUTOMATION);
    });
  }
}

const safe = (id: string): string => id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
