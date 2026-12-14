import { toB64url } from '../encoding.js';
import { cloudRandomBytes } from '../keys.js';
import type { AppMessage } from '../channel.js';
import { droppedApprovalNote, type CloudClientState, type OutboxDone, type OutboxOp } from './client-state.js';

/**
 * The client's outbox for operations (docs/system/self-hosted-cloud.md §18.3,
 * §19.1 R2), next to the log-entry outbox that goes to the relay. Every
 * state-changing operation gets a `sendId`, is kept on disk until the host
 * acknowledges it, and is sent again on every reconnect; the host runs each
 * `sendId` once. An approval carries the host boot it was made for and a
 * 10-minute expiry. It is never sent after either: it is dropped with a note,
 * and the person answers again if the card is still open.
 */

export const APPROVAL_TTL_MS = 10 * 60 * 1000;
const KEEP_DONE = 100;

type OutboxClient = {
  state: CloudClientState;
  boot: string | null;
  role: string | null;
  now(): number;
  save(): void;
  note(event: string, data: Record<string, unknown>): void;
  request(message: Record<string, unknown>, replyTypes: string[], timeoutMs?: number): Promise<AppMessage>;
};

/** The host answered with an error (as opposed to no answer at all). */
export class HostRefusal extends Error {}

export class QueuedError extends Error {
  constructor(
    readonly sendId: string,
    readonly reason: string,
  ) {
    super(`queued until online: ${reason}`);
  }
}

function newSendId(): string {
  return toB64url(cloudRandomBytes(18));
}

function finish(client: OutboxClient, op: OutboxOp, outcome: OutboxDone['outcome'], note: string | null): void {
  client.state.ops = client.state.ops.filter((o) => o.sendId !== op.sendId);
  client.state.opsDone = [...client.state.opsDone, { sendId: op.sendId, at: client.now(), attempts: op.attempts, outcome, note }].slice(-KEEP_DONE);
  if (note) client.note(outcome === 'dropped' ? 'approval-dropped' : 'op-failed', { sendId: op.sendId, op: String(op.message.type), note });
}

/** Queue an operation. An approval is bound to the host boot of the session it was made in. */
export function enqueue(
  client: OutboxClient,
  message: Record<string, unknown>,
  replyTypes: string[],
  opts: { approval?: boolean } = {},
): OutboxOp {
  if (opts.approval && !client.boot) throw new Error('an approval needs an open session');
  const op: OutboxOp = {
    sendId: newSendId(),
    message,
    replyTypes,
    queuedAt: client.now(),
    lastSentAt: null,
    attempts: 0,
    approval: opts.approval ? { boot: client.boot!, expiresAt: client.now() + APPROVAL_TTL_MS } : null,
  };
  client.state.ops.push(op);
  client.save();
  return op;
}

/**
 * Drop approvals that may no longer be sent: past their expiry, or (with
 * `boot`, the boot of a newly opened session) made for another boot.
 * Runs at start, at every session open, and before every send.
 */
export function dropStaleApprovals(client: OutboxClient, boot: string | null): number {
  let dropped = 0;
  for (const op of [...client.state.ops]) {
    if (!op.approval) continue;
    if (client.now() > op.approval.expiresAt || (boot && op.approval.boot !== boot)) {
      finish(client, op, 'dropped', droppedApprovalNote(op.queuedAt));
      dropped++;
    }
  }
  if (dropped > 0) client.save();
  return dropped;
}


/** Send one queued operation now. Resolves with the host's reply; throws {@link QueuedError} if it stays queued. */
export async function sendOp(client: OutboxClient, op: OutboxOp, timeoutMs = 10_000): Promise<AppMessage> {
  dropStaleApprovals(client, client.boot);
  if (!client.state.ops.some((o) => o.sendId === op.sendId)) throw new Error(droppedApprovalNote(op.queuedAt));
  if (!client.role) throw new QueuedError(op.sendId, 'no open session');
  op.attempts += 1;
  op.lastSentAt = client.now();
  client.save();
  try {
    const reply = await client.request({ ...op.message, sendId: op.sendId, ...(op.approval ? { approval: op.approval } : {}) }, op.replyTypes, timeoutMs);
    finish(client, op, 'sent', null);
    client.save();
    return reply;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    // No answer (a dropped session, a timeout), or a refusal that lifts (hold): sent again on reconnect.
    if (!(err instanceof HostRefusal) || /hold/i.test(reason)) throw new QueuedError(op.sendId, reason);
    finish(client, op, 'failed', reason);
    client.save();
    throw err;
  }
}

/** Queue and send at once; the operation stays queued (and is retried on reconnect) if it cannot be delivered now. */
export async function runOp(
  client: OutboxClient,
  message: Record<string, unknown>,
  replyTypes: string[],
  opts: { approval?: boolean; timeoutMs?: number } = {},
): Promise<AppMessage> {
  const op = enqueue(client, message, replyTypes, opts);
  return sendOp(client, op, opts.timeoutMs);
}

/** Store queued log entries on the relay (the commit point for owner-bound, the relay half of a revoke). */
export async function flushLogOutbox(
  client: OutboxClient & {
    attached: boolean;
    isOpen(): boolean;
    reattach(timeoutMs?: number): Promise<void>;
    lastRefused: { id: string; reason: string }[];
    sendRelay(msg: Record<string, unknown>): boolean;
    waitRelay(type: string, timeoutMs: number): Promise<Record<string, unknown> | null>;
  },
  timeoutMs: number,
): Promise<string[]> {
  if (client.state.outbox.length === 0) return [];
  // The outbox goes to the relay whether or not a session is open; a closed channel is attached again.
  if (!client.attached && client.isOpen()) await client.reattach(timeoutMs).catch(() => undefined);
  if (!client.sendRelay({ type: 'cloud_log_append', entries: client.state.outbox })) return [];
  const ack = await client.waitRelay('cloud_log_ack', timeoutMs);
  const accepted = Array.isArray(ack?.accepted) ? (ack!.accepted as string[]) : [];
  client.lastRefused = Array.isArray(ack?.refused) ? (ack!.refused as { id: string; reason: string }[]) : [];
  client.state.relayAcked = [...new Set([...client.state.relayAcked, ...accepted])];
  client.state.outbox = client.state.outbox.filter((e) => !accepted.includes(e.id));
  client.save();
  return accepted;
}

/** Send everything still queued, in order (after a reconnect). Returns how many were acknowledged. */
export async function sendQueued(client: OutboxClient, timeoutMs = 10_000): Promise<number> {
  let sent = 0;
  for (const op of [...client.state.ops]) {
    if (!client.state.ops.includes(op)) continue;
    try {
      await sendOp(client, op, timeoutMs);
      sent++;
    } catch (err) {
      if (err instanceof QueuedError) break;
    }
  }
  return sent;
}
