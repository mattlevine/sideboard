/**
 * Whether what the responder sent before still holds, asked of the vendor
 * (docs/system/cloud-automations-actions.md#before-it-is-sent-again). A block
 * may have been removed by hand, and a request that timed out may have taken
 * effect, so the log alone does not say.
 */
import type { ResponderHostAction } from '../automation/responder-config.js';
import { ACTION_MAX_BYTES, buildRequest, dig, fillText, sendRequest, type ResponderSend, type Slots } from '../automation/responder-request.js';
import type { ResponderEntry } from './host-responder-store.js';

/** `unknown`: there is no read for it, or the read did not answer the question. */
export type Holds = 'yes' | 'no' | 'unknown';

/** Sent, and nothing says it is not in force: done, or gone out with no answer. */
export const mayHold = (entry: ResponderEntry): boolean =>
  entry.sentAt !== null && (entry.record.state === 'done' || (entry.record.state === 'failed' && entry.unsure === true));

export async function stillHolds(
  entry: ResponderEntry,
  action: ResponderHostAction,
  at: { key: string | undefined; send: ResponderSend | undefined; now: number },
): Promise<Holds> {
  const read = action.inForce?.request ?? action.undoFind?.request;
  if (!read || !at.key) return 'unknown';
  const slots: Slots = { value: entry.record.value, record: entry.record.id };
  try {
    const sent = await sendRequest(buildRequest(read, slots, at.key), ACTION_MAX_BYTES, at.send);
    if (!sent.ok) return 'unknown';
    const answered: unknown = JSON.parse(sent.text);
    if (!answered || typeof answered !== 'object') return 'unknown';
    if (action.inForce) {
      const until = dig(answered, action.inForce.until);
      if (until === undefined || until === null) return 'no';
      const time = typeof until === 'string' ? Date.parse(until) : Number.NaN;
      return Number.isNaN(time) ? 'unknown' : time > at.now ? 'yes' : 'no';
    }
    const list = dig(answered, action.undoFind!.list);
    if (!Array.isArray(list)) return 'unknown';
    const where = Object.entries(action.undoFind!.where).map(([field, v]) => [field, fillText(v, slots)] as const);
    return list.some((item) => where.every(([field, v]) => dig(item, field) === v)) ? 'yes' : 'no';
  } catch {
    return 'unknown';
  }
}
