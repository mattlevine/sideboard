/**
 * Who asked for a cloud turn (docs/system/self-hosted-cloud.md §26.3, §26.8):
 * carried in the operation, over the device's authenticated session, and kept
 * on the chat from its first message. Unknown is treated as an outside
 * assistant. No Node APIs: the phone and the workspace host use it too.
 */

export type AskedBy = 'person' | 'lead' | 'assistant' | 'unknown';

export function readAskedBy(value: unknown): AskedBy {
  return value === 'person' || value === 'lead' || value === 'assistant' ? value : 'unknown';
}

/** A create through the cloud connector is the assistant's, whatever it says (§26.8). */
export function askedCreate<T extends { askedBy?: unknown }>(spec: T, principal: unknown): T & { askedBy: AskedBy } {
  const askedBy = String(principal ?? '').startsWith('connector:') ? 'assistant' : readAskedBy(spec?.askedBy);
  // The Lead it is for (F11: its chats wake it), only as the very device that asked names it.
  const { lead, ...rest } = (spec ?? {}) as T & { lead?: unknown };
  const mine = askedBy === 'lead' && typeof lead === 'string' && LEAD_OWNER.test(lead) && lead.startsWith(`mac:${String(principal)}/`);
  return { ...rest, askedBy, ...(mine ? { lead } : {}) } as unknown as T & { askedBy: AskedBy };
}

/** `mac:<the Mac's device key>/<its Lead chat>`: the owner a Lead's cloud chat reports to. */
export const LEAD_OWNER = /^mac:[A-Za-z0-9_-]{43}\/[A-Za-z0-9_-]{1,100}$/;

/** A chat of a workspace an assistant (or nobody known) asked for is no more trusted than the workspace. */
export function chatStartedBy(workspace: unknown, chat: unknown): AskedBy {
  return workspace !== undefined && !agentMayRead(workspace) ? readAskedBy(workspace) : readAskedBy(chat);
}

/** The Lead and other agents may read a chat only the person or the verified Lead started. */
export function agentMayRead(startedBy: unknown): boolean {
  return startedBy === 'person' || startedBy === 'lead';
}
