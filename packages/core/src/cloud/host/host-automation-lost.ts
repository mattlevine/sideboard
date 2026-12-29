/**
 * "Nobody can say whether this run happened" is the only word the person gets of
 * that run, so one the alert list could not take is kept and tried again
 * (docs/system/cloud-automations-alerts.md). Ids and times only, so it is kept
 * in the clear beside the claims.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeAtomic } from './audit-files.js';
import type { CloudHost } from './cloud-host.js';
import { onAutomationOutcome } from './host-automation-alerts.js';
import type { AutomationOutcome } from './host-automation-lead.js';

const KEPT = 100;

/** By host, so one that cannot be written down is still tried while this process lives. */
const held = new WeakMap<CloudHost, AutomationOutcome[]>();

const path = (host: CloudHost): string => join(host.store.dir, 'automation-lost.json');

function lost(host: CloudHost): AutomationOutcome[] {
  let list = held.get(host);
  if (!list) {
    try {
      list = existsSync(path(host)) ? (JSON.parse(readFileSync(path(host), 'utf8')) as AutomationOutcome[]) : [];
    } catch {
      list = [];
    }
    held.set(host, list);
  }
  return list;
}

function keep(host: CloudHost, list: AutomationOutcome[]): void {
  held.set(host, list);
  if (host.store.stopped) return;
  try {
    writeAtomic(path(host), JSON.stringify(list));
  } catch {
    // Held in memory, and written at the next try.
  }
}

/** Tell the alerts how a run ended. A lost run they could not take is tried again. */
export function tellOutcome(host: CloudHost, outcome: AutomationOutcome): void {
  try {
    onAutomationOutcome(host, outcome);
  } catch (err) {
    host.say(`automation alerts: ${err instanceof Error ? err.name : 'error'}`);
    if (!outcome.alert) return;
    const { result: _result, ...kept } = outcome;
    keep(host, [...lost(host).filter((o) => o.run !== kept.run), kept].slice(-KEPT));
  }
}

/** Called each tick of a serving host. */
export function retryLostRuns(host: CloudHost): void {
  const list = lost(host);
  if (!list.length || host.hostState !== 'serving') return;
  const left = list.filter((outcome) => {
    try {
      onAutomationOutcome(host, outcome);
      return false;
    } catch {
      return true;
    }
  });
  if (left.length !== list.length) keep(host, left);
}
