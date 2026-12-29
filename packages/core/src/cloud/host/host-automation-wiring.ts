import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { AUTOMATIONS_FEATURE, type AutomationGrant, type AutomationOccurrence, type AutomationRunResult } from '../automation/types.js';
import { automationReplyType, type AutomationTimes } from '../automation/wire.js';
import type { AppMessage } from '../channel.js';
import { writeAtomic } from './audit-files.js';
import type { CloudHost, HostSessionRow } from './cloud-host.js';
import type { ResponderSend } from '../automation/responder-request.js';
import { onAutomationOutcome, tickAlerts, type AlertTimes } from './host-automation-alerts.js';
import { HostAutomationLead, type AutomationClaimsFile, type AutomationOutcome } from './host-automation-lead.js';

/**
 * The automation claims' place in the cloud host: its store, its clock and its
 * messages (docs/system/cloud-automations-claims.md). Running an automation,
 * and keeping what is approved, are asked of whoever starts the host.
 */

export type HostAutomations = {
  /** The automations ready to run here, and only those. */
  store: { list(): AutomationGrant[] };
  run: (occurrence: AutomationOccurrence) => Promise<AutomationRunResult>;
  /** Each firing's end, for history and alerts. */
  ended?: (outcome: AutomationOutcome) => void;
  times?: Partial<AutomationTimes>;
  alertTimes?: Partial<AlertTimes>;
  /** Tests stand in a vendor for an approved or undone action. */
  responderSend?: ResponderSend;
};

const leads = new WeakMap<CloudHost, HostAutomationLead>();

export function automationLeadOf(host: CloudHost): HostAutomationLead | null {
  const automations = host.opts.automations;
  if (!automations) return null;
  let lead = leads.get(host);
  if (!lead) {
    const path = join(host.store.dir, 'automation-claims.json');
    lead = new HostAutomationLead({
      grants: () => automations.store.list(),
      load: () => (existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as AutomationClaimsFile) : null),
      // A stopped host writes nothing: its successor may already have read the file.
      save: (file) => {
        if (!host.store.stopped) writeAtomic(path, `${JSON.stringify(file)}\n`);
      },
      run: (occurrence) => automations.run(occurrence),
      // The alerts hear every end first; `ended` is whoever started the host.
      ended: (outcome) => {
        try {
          onAutomationOutcome(host, outcome);
        } catch (err) {
          host.say(`automation alerts: ${err instanceof Error ? err.name : 'error'}`);
        }
        automations.ended?.(outcome);
      },
      ...(automations.times ? { times: automations.times } : {}),
      now: host.now,
      audit: (event, data) => host.audit(event, data),
    });
    leads.set(host, lead);
  }
  return lead;
}

/** What `welcome` says this host can do. An older app ignores it. */
export function welcomeFeatures(host: CloudHost): { features?: string[] } {
  return host.opts.automations ? { features: [AUTOMATIONS_FEATURE] } : {};
}

export function tickAutomations(host: CloudHost, elapsed: number): void {
  try {
    automationLeadOf(host)?.tick(elapsed, host.hostState === 'serving', host.relayLive());
    tickAlerts(host);
  } catch (err) {
    host.say(`automation clock: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function handleAutomationOp(host: CloudHost, channel: string, row: HostSessionRow, message: AppMessage): void {
  const refuse = (why: string) => host.reply(channel, { type: 'error', op: message.type, message: why });
  // Only the owner Mac's automations run here.
  if (row.client !== host.state.owner) {
    host.audit('op-refused', { op: message.type, client: row.client, reason: 'only the owner Mac runs automations' });
    return refuse('only the owner Mac runs automations');
  }
  const lead = automationLeadOf(host);
  if (!lead) return refuse('your cloud host does not run automations');
  const reply = message.type === 'automation-claim' ? lead.claim(message) : lead.hear(message);
  if (!reply) return refuse('bad automation message');
  host.reply(channel, { type: automationReplyType(String(message.boot), Number(message.seq)), ...reply });
}
