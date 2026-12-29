/**
 * What the cloud host and a person's devices say about automation alerts
 * (docs/system/cloud-automations-alerts.md), inside their sealed session only:
 * a push carries none of it. No Node here, so the phone app can import this.
 */
import { canonicalJson, utf8 } from '../encoding.js';
import type { ResponderActionRecord, ResponderReport } from './responder-types.js';

/**
 * `alert`: a run that was not quiet. `stopped`: nothing has counted for three
 * intervals. `behind`: the cloud runs older files than the Mac has. `version`:
 * the cloud took new files.
 */
export type CloudAlertKind = 'alert' | 'stopped' | 'behind' | 'version';

/** One alert without its words, which are fetched one at a time. */
export interface CloudAlertRow {
  id: string;
  automationId: string;
  name: string;
  kind: CloudAlertKind;
  at: number;
  /** Which raise of this id: a dismissal is of the raise, so a later one shows again. */
  raised: string;
  title: string;
  dismissed: boolean;
  /** The Mac has the alert, and its report when there is one. */
  delivered: boolean;
  reportDelivered: boolean;
  hasReport: boolean;
  actions: ResponderActionRecord[];
}

export interface CloudAlert extends CloudAlertRow {
  /** What the run printed, or why the alert is raised. Untrusted: show it as plain text. */
  text: string;
  /** The model's words are untrusted too. */
  report: ResponderReport | null;
}

/** One firing in the cloud, for the automation's history. */
export interface CloudRunRow {
  run: string;
  automationId: string;
  at: number;
  ok: boolean;
  quiet: boolean;
  error: string | null;
  alertId: string | null;
}

/** How one approved automation is doing in the cloud, for the Mac's status lines. */
export interface CloudAutomationState {
  automationId: string;
  /** The approval and the version of the files this is about. */
  grantHash: string;
  version: string | null;
  /** That version's test run under this approval. */
  test: 'passed' | 'failed' | 'none';
  /** A version that passed before runs in its place. */
  earlier: boolean;
  /** The newest cloud run under this approval. */
  last: { at: number; ok: boolean; error: string | null } | null;
  /** The responder approval (when it was made) whose model key was refused. */
  keyRefused?: number;
}

export interface CloudAlertList {
  alerts: CloudAlertRow[];
  runs: CloudRunRow[];
  /** Automations a phone paused that the Mac has not turned off yet. */
  paused: string[];
  /** Automations that run here now, so a phone can offer Pause. */
  running: string[];
  states?: CloudAutomationState[];
}

/**
 * `dismiss` hides this raise. `pause` stops the automation's cloud runs until
 * the Mac turns it on again. `approve` and `undo` act on one responder record.
 * `delivered` is the owner Mac's word that Needs you has the alert.
 */
export type CloudAlertAct = 'dismiss' | 'pause' | 'approve' | 'undo' | 'delivered';

export interface CloudAlertActRequest {
  act: CloudAlertAct;
  alertId: string;
  /** The record to approve or undo; `report` for a delivered report. Otherwise empty. */
  record: string;
  /** The raise being dismissed; empty otherwise. */
  raised: string;
}

export const ALERT_MESSAGES = {
  list: 'automation-alerts',
  get: 'automation-alert',
  act: 'automation-alert-act',
} as const;

export const isAlertMessage = (type: string): boolean =>
  type === ALERT_MESSAGES.list || type === ALERT_MESSAGES.get || type === ALERT_MESSAGES.act;

/** A reply names its request, so a late one never answers the next. */
export const alertReplyType = (req: string): string => `alert-reply:${req}`;

/**
 * What a device signs with its own key to approve or undo: the exact record, on
 * this host, at this time. The host checks the key is the session's and still
 * one of the person's devices.
 */
export function alertActSigningBytes(input: { act: CloudAlertAct; alertId: string; record: string; host: string; at: number }): Uint8Array {
  const { act, alertId, record, host, at } = input;
  return utf8(canonicalJson({ act, alertId, record, host, at }));
}

/** How far a signed act's time may be from the host's clock. */
export const ALERT_ACT_WINDOW_MS = 10 * 60_000;
