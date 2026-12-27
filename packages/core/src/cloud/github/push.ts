import type { IncomingMessage } from 'node:http';
import { MAX_COMMANDS, Refused } from './http.js';
import { parsePushCommands, pushRejection, pushVerdict, type RefUpdate, type Verdict } from './policy.js';
import { takeoverPush } from './takeover.js';

/** A `git-receive-pack` request, read as far as it has to be to judge it (proxy.ts sends it on). */

export type PushHooks = {
  /** Why the policy refuses these updates, or null. */
  judge(verdict: Verdict): Promise<string | null>;
  /** The cloud took this workspace over from a silent Mac (§25.3). Asked when it matters, not before. */
  takenOver(): boolean;
  /** GitHub: is `base` an ancestor of `head`? */
  isAncestor(base: string, head: string): Promise<boolean>;
};

export type ReadPush =
  /** `answer` is the receive-pack report to reply with: the request has been taken in full. */
  | { reason: string; updates: RefUpdate[]; answer: Buffer }
  /** `body` when the request was read whole, else `stream`. */
  | { reason: null; updates: RefUpdate[]; body?: Buffer; stream?: AsyncIterable<Buffer> };

export async function readPush(req: IncomingMessage, hooks: PushHooks): Promise<ReadPush> {
  if (req.headers['content-encoding']) throw new Refused(415, 'a compressed push cannot be checked');
  let head = Buffer.alloc(0);
  const chunks = req[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let parsed = parsePushCommands(head);
  let ended = false;
  while (parsed.status === 'need-more') {
    const next = await chunks.next();
    if (next.done) {
      ended = true;
      break;
    }
    head = Buffer.concat([head, next.value]);
    if (head.length > MAX_COMMANDS) throw new Refused(413, 'too many ref updates in one push');
    parsed = parsePushCommands(head);
  }
  if (parsed.status !== 'ok') throw new Refused(400, `the push could not be read: ${parsed.status === 'bad' ? parsed.reason : 'it ended early'}`);
  const { updates, capabilities } = parsed;
  const rest = async function* () {
    yield head;
    while (!ended) {
      const next = await chunks.next();
      if (next.done) return;
      yield next.value;
    }
  };

  // git's probe before a large push is a lone flush packet: no refs, nothing to judge.
  // A taken-over workspace sends exactly that and nothing after it.
  if (updates.length === 0) return hooks.takenOver() ? { reason: null, updates, body: Buffer.from('0000') } : { reason: null, updates, stream: rest() };

  let reason = await hooks.judge(pushVerdict(updates));
  let body: Buffer | undefined;
  if (!reason && hooks.takenOver()) {
    const checked = await takeoverPush({ updates, capabilities, stream: rest(), isAncestor: hooks.isAncestor });
    if ('reason' in checked) reason = checked.reason;
    else body = checked.body;
  }
  if (reason) {
    // Taken in full, then each ref is reported rejected, so git says why beside it.
    while (!ended && !(await chunks.next()).done);
    return { reason, updates, answer: pushRejection(updates, capabilities, `Sideboard: ${reason}`) };
  }
  return body ? { reason: null, updates, body } : { reason: null, updates, stream: rest() };
}
