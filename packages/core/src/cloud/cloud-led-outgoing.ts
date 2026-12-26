import type { ThreadMessage } from '../types/thread.js';
import type { AskedBy } from './asked-by.js';

/**
 * A message typed on this Mac into a cloud-run chat
 * (docs/system/self-hosted-cloud.md §26.5, C2). It is written to the chat
 * before it is sent, and tracked here until the cloud's transcript holds it,
 * so it never drops out of the chat, delivered or not.
 */
export type CloudOutgoing = {
  /** The id it is sent under: the same one every time it is sent again. */
  opId: string;
  text: string;
  /** Its message's `ts` in this Mac's record: how that one is told from the transcript's. */
  ts: string;
  askedBy: AskedBy;
  /**
   * `sending`: on its way now. `waiting`: not delivered yet, and sent again by
   * itself. `sent`: the workspace has it. `failed`: it will not be sent unless
   * the person says so.
   */
  state: 'sending' | 'waiting' | 'sent' | 'failed';
  why?: string | undefined;
  /** Sent as the signed answer to the turn's question, not as a message. */
  answer?: boolean;
  /** How many of the cloud's messages came before it. */
  after: number;
};

/** The transcript's copy of a message sent from here: the text, or the continuation that carries an answer. */
function carries(message: ThreadMessage, entry: CloudOutgoing): boolean {
  if (message.role !== 'user') return false;
  if (message.text === entry.text) return true;
  return entry.answer === true && message.text.startsWith('My answer to your question') && message.text.includes(`→ ${entry.text}`);
}

/**
 * The chat's messages: the cloud's (`cloud`), with what was sent from here and
 * is not among them. A failed or answered one stays where it was typed; one on
 * its way goes last. `arrived` names those the transcript now holds.
 */
export function withOutgoing(cloud: ThreadMessage[], outgoing: CloudOutgoing[]): { messages: ThreadMessage[]; arrived: string[] } {
  const used = new Set<number>();
  const arrived: string[] = [];
  const stays: CloudOutgoing[] = [];
  for (const entry of outgoing) {
    const at = entry.state === 'failed' ? -1 : cloud.findIndex((m, i) => i >= entry.after && !used.has(i) && carries(m, entry));
    if (at < 0) stays.push(entry);
    else {
      used.add(at);
      arrived.push(entry.opId);
    }
  }
  const mine = (entry: CloudOutgoing): ThreadMessage => ({ role: 'user', text: entry.text, ts: entry.ts });
  // An answer the turn took is not a message of the transcript: it stays where it was given.
  const placed = (entry: CloudOutgoing) => entry.state === 'failed' || (entry.state === 'sent' && entry.answer === true);
  const messages = [...cloud];
  let added = 0;
  for (const entry of stays.filter(placed).sort((a, b) => a.after - b.after)) messages.splice(Math.min(entry.after, cloud.length) + added++, 0, mine(entry));
  return { messages: [...messages, ...stays.filter((e) => !placed(e)).map(mine)], arrived };
}
