/** The cloud's state set of one automation, of either kind, read from the host in parts. */
import type { CloudClient } from '../client/cloud-client.js';
import { readMirrorReply } from '../client/mirror-client.js';
import type { CloudStateSet } from './upload-wire.js';

/** Far past the largest set, so a host cannot feed parts for ever. */
const STATE_PARTS_MAX = 100;

export async function fetchCloudState(client: CloudClient, id: string): Promise<CloudStateSet | null> {
  let text = '';
  for (let part = 0; part < STATE_PARTS_MAX; part += 1) {
    const reply = await readMirrorReply(client, { type: 'automation-state', id, part }, 'automation-state');
    if (reply.id !== id || reply.part !== part || typeof reply.text !== 'string') throw new Error('an answer to another request');
    text += reply.text;
    if (reply.last === true) return JSON.parse(text) as CloudStateSet | null;
  }
  throw new Error('your cloud host sent a state that does not end');
}
