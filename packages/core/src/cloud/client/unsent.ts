import { isDeadCopy } from '../cloud-copies.js';
import type { CloudRow, CloudUnsent } from '../workspace-rows.js';
import type { CloudClient } from './cloud-client.js';
import { enqueue, QueuedError, RestrictedError, sendOp } from './client-outbox.js';

/**
 * A new chat's first message that never reached its workspace
 * (docs/system/self-hosted-cloud.md §25.7, C11), for the chat and Needs you.
 * Read from the saved rows, so nothing here needs the Mac. No Node APIs.
 */

export type CloudUnsentItem = CloudUnsent & {
  workspaceId: string;
  /** The repo (or the workspace's title) it is in. */
  place: string;
  /** Sent again from this device and not taken yet: nothing to tap until it is. */
  waiting: boolean;
};

/** Said wherever one is shown. */
export const UNSENT_TEXT = 'Not sent: your cloud could not deliver it for 7 days. It will not be sent by itself.';

/** One row's. One this device has dismissed is gone before the host says so. */
export function unsentIn(row: CloudRow, ops: CloudClient['state']['ops']): CloudUnsentItem[] {
  if (ops.some((o) => o.op.kind === 'unsent-dismiss' && o.op.payload.workspaceId === row.workspaceId)) return [];
  const sends = ops.filter((o) => o.op.target === `workspace:${row.workspaceId}` && o.op.kind === 'send');
  const place = row.repo || row.title || 'Cloud workspace';
  // One whose words have not come from the row yet waits for them.
  return Object.values(row.unsent ?? {}).filter((u) => u.text).map((u) => ({ ...u, workspaceId: row.workspaceId, place, waiting: sends.some((o) => o.op.payload.chatId === u.chatId && o.op.opId !== u.opId) }));
}

/** Every workspace's, oldest first. */
export function cloudUnsent(client: CloudClient | null): CloudUnsentItem[] {
  if (!client) return [];
  return Object.values(client.state.rows ?? {})
    .filter((row) => !isDeadCopy(row))
    .flatMap((row) => unsentIn(row, client.state.ops))
    .sort((a, b) => a.at - b.at);
}

/**
 * This device's own copy of one the host gave up on leaves the outbox: the
 * notice says it will not be sent by itself, so nothing may replay it.
 */
export function dropGivenUpSends(client: CloudClient): void {
  const given = new Set(Object.values(client.state.rows ?? {}).flatMap((row) => Object.values(row.unsent ?? {}).map((u) => u.opId)));
  const kept = client.state.ops.filter((o) => !given.has(o.op.opId));
  if (kept.length === client.state.ops.length) return;
  client.state.ops = kept;
  client.save();
}

/** The person has read it. Saved, and sent when the cloud is reachable. */
export async function dismissCloudUnsent(client: CloudClient, workspaceId: string): Promise<void> {
  if (client.restricted) throw new RestrictedError();
  const item = enqueue(client, 'unsent-dismiss', { workspaceId });
  try {
    await sendOp(client, item);
  } catch (err) {
    if (!(err instanceof QueuedError)) throw err;
  }
}
