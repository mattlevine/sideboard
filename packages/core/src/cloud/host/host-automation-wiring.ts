import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { PROMPT_AUTOMATIONS_FEATURE } from '../automation/prompt-types.js';
import { AUTOMATIONS_FEATURE, type AutomationGrant, type AutomationOccurrence, type AutomationRunResult, type ClaimedAutomation } from '../automation/types.js';
import { automationReplyType, type AutomationTimes } from '../automation/wire.js';
import type { AppMessage } from '../channel.js';
import { automationsListed, promptAutomationsListed } from '../automation/sandbox.js';
import { writeAtomic } from './audit-files.js';
import type { CloudHost, HostSessionRow } from './cloud-host.js';
import type { ResponderModel } from '../automation/responder-model.js';
import type { ResponderSend } from '../automation/responder-request.js';
import { tickAlerts, type AlertTimes } from './host-automation-alerts.js';
import { retryLostRuns, tellOutcome } from './host-automation-lost.js';
import { respondDue, setResponderSeams } from './host-automation-respond.js';
import { hostListsOf } from './host-options.js';
import { keepRunEnd, tellRunEnds } from './host-automation-results.js';
import { HostAutomationLead, type AutomationClaimsFile, type AutomationOutcome } from './host-automation-lead.js';

/**
 * The automation claims' place in the cloud host: its store, its clock and its
 * messages (docs/system/cloud-automations-claims.md). Running an automation is
 * the Sprites path (host-automation-path.ts), or whatever a test stands in.
 */

/**
 * The host's side of prompt automations: they share the claims above and
 * nothing else of a command's run, history or alerts.
 */
export type HostPromptAutomations = {
  /** Whether this one is a prompt automation the host holds, ready or not. */
  holds: (id: string) => boolean;
  /** The ones ready to run here, as `claimedPrompt` gives them. */
  list: () => ClaimedAutomation[];
  /** One firing, to the end of its turn. Resolves when it counts; throws with why when it does not. */
  run: (occurrence: AutomationOccurrence) => Promise<void>;
  /** Each firing's end, on either side, for history and alerts. */
  ended?: (outcome: AutomationOutcome) => void;
  /** Each tick of the automations' clock. */
  tick?: () => void;
};

/** What the claim layer is told of a prompt run that counted: it prints nothing and keeps no state. */
const PROMPT_COUNTED: AutomationRunResult = { attempts: [], notifications: [], quiet: true, counted: true, refused: [], state: null };

export type HostAutomations = {
  /** The automations ready to run here, and only those. */
  store: { list(): AutomationGrant[] };
  run: (occurrence: AutomationOccurrence) => Promise<AutomationRunResult>;
  /** Each firing's end, for history and alerts. */
  ended?: (outcome: AutomationOutcome) => void;
  /** Read only where the host also lists `PROMPT_AUTOMATIONS_FEATURE`. */
  prompts?: HostPromptAutomations;
  times?: Partial<AutomationTimes>;
  alertTimes?: Partial<AlertTimes>;
  /** Tests stand in a vendor for the responder's actions and lookups. */
  responderSend?: ResponderSend;
  /** Tests stand in the responder's model. */
  responderModel?: ResponderModel;
};

const leads = new WeakMap<CloudHost, HostAutomationLead>();
const provided = new WeakMap<CloudHost, HostAutomations>();

/** What runs automations on this host, set before its first tick. */
export function setHostAutomations(host: CloudHost, automations: HostAutomations): void {
  provided.set(host, automations);
  const { responderSend: send, responderModel: model } = automations;
  setResponderSeams(host, { ...(send ? { send } : {}), ...(model ? { model } : {}) });
}

export function automationLeadOf(host: CloudHost): HostAutomationLead | null {
  const automations = provided.get(host) ?? host.opts.automations;
  if (!automations || !automationsListed(hostListsOf(host.opts))) return null;
  let lead = leads.get(host);
  if (!lead) {
    const path = join(host.store.dir, 'automation-claims.json');
    const prompts = promptAutomationsListed(hostListsOf(host.opts)) ? automations.prompts : undefined;
    lead = new HostAutomationLead({
      grants: () => [...automations.store.list(), ...(prompts?.list() ?? [])],
      load: () => (existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as AutomationClaimsFile) : null),
      // A stopped host writes nothing: its successor may already have read the file.
      save: (file) => {
        if (!host.store.stopped) writeAtomic(path, `${JSON.stringify(file)}\n`);
      },
      run: (occurrence) => (prompts?.holds(occurrence.id) ? prompts.run(occurrence).then(() => PROMPT_COUNTED) : automations.run(occurrence)),
      // The alerts hear every end first: their watch, and a lost run that may not be repeated.
      ended: (outcome) => {
        if (prompts?.holds(outcome.id)) return prompts.ended?.(outcome);
        tellOutcome(host, outcome);
        keepRunEnd(host, outcome, () => automations.store.list());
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
  const lists = hostListsOf(host.opts);
  if (host.locked || !automationsListed(lists)) return {};
  return { features: [AUTOMATIONS_FEATURE, ...(promptAutomationsListed(lists) ? [PROMPT_AUTOMATIONS_FEATURE] : [])] };
}

export function tickAutomations(host: CloudHost, elapsed: number): void {
  try {
    const lead = automationLeadOf(host);
    if (!lead) return;
    if (promptAutomationsListed(hostListsOf(host.opts))) (provided.get(host) ?? host.opts.automations)?.prompts?.tick?.();
    lead.tick(elapsed, host.hostState === 'serving', host.relayLive());
    tickAlerts(host);
    retryLostRuns(host);
    respondDue(host);
    void tellRunEnds(host).catch((err: unknown) => host.say(`automation run ends: ${err instanceof Error ? err.message : String(err)}`));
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
