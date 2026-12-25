import { QUEUED_TEXT_MAX, signQueuedMessage, type CloudChatPage, type QueuedItem, type QueuedState } from '../queued-wire.js';
import type { CloudClient } from './cloud-client.js';
import { enqueue, newOpId, QueuedError, sendOp } from './client-outbox.js';
import { readMirrorReply, type MirrorRequester } from './mirror-client.js';

/**
 * A device's side of C10 (docs/system/self-hosted-cloud.md §25.7): leaving a
 * message for the Mac, hearing what became of it, and reading a cloud chat. No
 * Node APIs: the phone imports it.
 */

export type SentForMac = { id: string; view: 'sent' | 'queued' | 'refused'; reason?: string };

/**
 * Sign the person's message and leave it for the Mac. It is saved before it is
 * sent, under one id: with the host out of reach it stays `queued` and goes at
 * the next reconnect, once.
 */
export async function queueForMac(client: CloudClient, input: { chatId: string; text: string; ask?: string }, opts: { timeoutMs?: number; id?: string } = {}): Promise<SentForMac> {
  const { device, pinnedHostKey } = client.state;
  if (!device?.secretKey || !pinnedHostKey) throw new Error('This device is not on your cloud host.');
  if (!input.text.trim() || input.text.length > QUEUED_TEXT_MAX) return { id: '', view: 'refused', reason: 'too long to leave for your Mac' };
  const id = opts.id ?? newOpId();
  const signed = signQueuedMessage(device.secretKey, { v: 1, id, host: pinnedHostKey, device: device.publicKey, chatId: input.chatId, text: input.text, at: client.now(), ...(input.ask ? { ask: input.ask } : {}) });
  const item = enqueue(client, 'mac-message', signed, { opId: id });
  try {
    const done = await sendOp(client, item, opts.timeoutMs ?? 15_000);
    return done.view === 'applied' ? { id, view: 'sent' } : { id, view: 'refused', reason: done.note ?? done.view };
  } catch (err) {
    if (err instanceof QueuedError) return { id, view: 'queued', reason: err.reason };
    throw err;
  }
}

/** The owner Mac: what waits for it. Another device: its own messages and what became of them. */
export async function readQueue(client: MirrorRequester): Promise<QueuedItem[]> {
  const reply = await readMirrorReply(client, { type: 'mirror-queue' }, 'mirror-queue-page');
  return Array.isArray(reply.items) ? (reply.items as QueuedItem[]) : [];
}

/** The owner Mac says what became of one. */
export async function setQueued(client: MirrorRequester, id: string, state: Exclude<QueuedState, 'waiting'>, reason?: string): Promise<void> {
  await readMirrorReply(client, { type: 'mirror-queue-set', id, state, ...(reason ? { reason } : {}) }, 'mirror-queue-ok');
}

/** One page of a cloud chat; null when there is none to show. Wakes nothing. */
export async function readWorkspacePage(client: MirrorRequester, workspaceId: string, chatId: string, before?: number): Promise<CloudChatPage | null> {
  const reply = await readMirrorReply(client, { type: 'workspace-page', workspaceId, chatId, ...(before !== undefined ? { before } : {}) }, 'workspace-page-result');
  return (reply.result as CloudChatPage | null) ?? null;
}
