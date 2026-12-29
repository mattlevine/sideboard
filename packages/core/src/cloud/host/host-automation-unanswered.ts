/**
 * The host's own words when an alert has no response, and why
 * (docs/system/cloud-automations-responder.md#no-response). No model writes any
 * of it. It reaches the card, the chat and the push.
 */
import type { CloudHostPushKind } from '../../relay/cloud-protocol.js';
import type { ResponderFailure } from '../automation/responder-memory.js';
import { actionLine, cleanRecord, plainText } from '../automation/responder-report.js';
import type { ResponderActionRecord, ResponderReport } from '../automation/responder-types.js';
import type { CloudHost } from './cloud-host.js';
import { automationStore } from './host-automation-store.js';
import { hashName } from './host-mirror-store.js';
import { responderEntries } from './host-responder-store.js';
import type { Responder } from './host-responder.js';

export type NoResponseWhy = Exclude<ResponderFailure, 'stopped'> | 'setup' | 'backlog';

const SAID: Record<NoResponseWhy, string> = {
  cap: 'today’s model calls are used up, and they start again at midnight UTC',
  key: 'the model key was refused. It may be wrong, revoked or expired',
  declined: 'the model declined to answer',
  time: 'the model did not answer in time',
  model: 'the model could not be reached, or gave no usable answer',
  limit: 'the model ran out of turns or room before it finished',
  config: 'the responder’s action and lookup names cannot be offered to a model',
  setup: 'the responder is not fully set up in your cloud',
  backlog: 'too many runs were already waiting for a response',
  cut: 'the responder was cut off after it had begun to act, and it is not asked again',
};

const PUSHED: Partial<Record<NoResponseWhy, CloudHostPushKind>> = {
  cap: 'unanswered_cap',
  key: 'unanswered_key',
  declined: 'unanswered_declined',
  time: 'unanswered_time',
};

export const REPEATED = 'The same output as an earlier run, so nothing new was sent.';

export function noResponseReport(why: NoResponseWhy, account: string, actions: ResponderActionRecord[]): ResponderReport {
  return { verdict: 'unsure', noResponse: true, summary: `No response: ${SAID[why]}.\n${account}`, recommendations: [], actions: actions.map(cleanRecord) };
}

/** The push for it, or null: a used-up cap is pushed once a day, not on every run until midnight. */
export function noResponsePush(host: CloudHost, automationId: string, why: NoResponseWhy): CloudHostPushKind | null {
  if (why === 'cap') {
    const store = automationStore(host);
    const name = capName(automationId);
    const day = new Date(host.now()).toISOString().slice(0, 10);
    if (store.note<string>(name) === day) return null;
    store.setNote(name, day);
  }
  return PUSHED[why] ?? 'unanswered';
}

export const capName = (automationId: string): string => `w/${hashName(automationId)}`;

/** `actions` as the log has them now: the person may have approved or undone one since. */
export function asNow(host: CloudHost, automationId: string, actions: readonly ResponderActionRecord[]): ResponderActionRecord[] {
  const held = new Map(responderEntries(host.store, automationId).map((e) => [e.record.id, e.record]));
  return actions.map((a) => {
    const now = held.get(a.id);
    return now ? cleanRecord(now) : a;
  });
}

/**
 * The account of an earlier run's actions, for output that repeats it. Nothing is
 * called done unless the vendor says so now.
 */
export async function earlierAccount(host: CloudHost, automationId: string, actions: readonly ResponderActionRecord[], responder: Responder | null): Promise<string> {
  if (!actions.length) return REPEATED;
  const sent = actions.filter((a) => a.state === 'done' || a.state === 'failed').map((a) => a.id);
  const answers = (await responder?.verify(sent)) ?? new Map<string, string>();
  const now = asNow(host, automationId, actions);
  const named = (list: ResponderActionRecord[]) => list.map((a) => `${a.action} ${plainText(a.value, 80)}`).join(', ');
  const unchecked = now.filter((a) => a.state === 'done' && answers.get(a.id) !== 'yes');
  const gone = now.filter((a) => a.state === 'undone');
  return [
    `${REPEATED} As that run’s actions stand: ${actionLine(now.filter((a) => !unchecked.includes(a)))}`,
    unchecked.length ? `Sent then, and not checked with the vendor just now: ${named(unchecked)}.` : '',
    gone.length ? `No longer in force: ${named(gone)}.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}
