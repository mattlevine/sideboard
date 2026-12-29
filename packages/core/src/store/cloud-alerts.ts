/**
 * What this Mac keeps about its cloud's alerts, `cloud-alerts.json`: which ones
 * reached Needs you, the cloud's run history, and the alerts Needs you lists
 * (docs/system/cloud-automations-alerts.md).
 */
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { CloudAlertRow, CloudAutomationState, CloudRunRow } from '../cloud/automation/alert-wire.js';
import { appDataDir } from './paths.js';
import { writePrivateFile } from './private-file.js';
import type { ScheduleRunRecord } from './schedules.js';

/** A stopped or behind alert, with its words, for Needs you. */
export type CloudAlertNotice = Pick<CloudAlertRow, 'id' | 'automationId' | 'name' | 'kind' | 'raised' | 'title'> & { text: string };

export interface CloudAlertsFile {
  /** `<id>@<raised>`, `<id>:report` or `<id>:actions:<hash>`: in Needs you, whatever the host has heard. */
  delivered: string[];
  runs: CloudRunRow[];
  /** How each automation was doing at the last look. */
  states: CloudAutomationState[];
  notices: CloudAlertNotice[];
  /** `<id>@<raised>` already announced by a Mac notification. */
  announced: string[];
}

const KEPT = 2000;
const empty = (): CloudAlertsFile => ({ delivered: [], runs: [], states: [], notices: [], announced: [] });

export function cloudAlertsPath(): string {
  return join(appDataDir(), 'cloud-alerts.json');
}

export function readCloudAlerts(): CloudAlertsFile {
  const path = cloudAlertsPath();
  if (!existsSync(path)) return empty();
  try {
    return { ...empty(), ...(JSON.parse(readFileSync(path, 'utf8')) as Partial<CloudAlertsFile>) };
  } catch {
    return empty();
  }
}

export function writeCloudAlerts(file: CloudAlertsFile): void {
  const path = cloudAlertsPath();
  const tmp = `${path}.${process.pid}.tmp`;
  writePrivateFile(tmp, `${JSON.stringify({ ...file, delivered: file.delivered.slice(-KEPT), announced: file.announced.slice(-KEPT) })}\n`);
  renameSync(tmp, path);
}

/** A run in an automation's history as the window shows it. `cloud`: it ran in the person's cloud. */
export type HistoryRun = ScheduleRunRecord & { cloud?: true; alert?: true };

/** The Mac's runs with the cloud's among them, newest first. */
export function withCloudRuns<R extends ScheduleRunRecord>(runs: readonly R[], automationId: string, limit = 10): Array<R | HistoryRun> {
  const cloud = readCloudAlerts()
    .runs.filter((run) => run.automationId === automationId)
    .map((run): HistoryRun => ({ at: new Date(run.at).toISOString(), threadId: null, cloud: true, ...(run.error ? { error: run.error } : {}), ...(run.alertId ? { alert: true } : {}) }));
  return [...runs, ...cloud].sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
}
