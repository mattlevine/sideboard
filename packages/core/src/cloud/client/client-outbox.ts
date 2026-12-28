import { toB64url } from '../encoding.js';
import { cloudRandomBytes } from '../keys.js';
import type { AppMessage } from '../channel.js';
import { opFingerprint } from '../op-envelope.js';
import { CLOUD_NOT_ATTACHED } from '../../relay/cloud-protocol.js';
import { OP_RETRY_MS, type CloudClientState, type OpDone, type OpView, type OutboxOp, type SecretRef } from './client-state.js';

/**
 * The client's outbox (docs/system/self-hosted-cloud.md §18.3, §19.1 R2),
 * next to the log-entry outbox that goes to the relay.
 *
 * - Every state-changing operation gets an `opId` when the person acts, and
 *   is kept on disk until the host's receipt answers it. It is replayed only
 *   at step 6 of the reconnect order, after the log, the attestation, the
 *   audit chain and the journal.
 * - `transmitted` is saved before the operation is written to a session, so
 *   a crash can only over-report it: after a host replacement it shows
 *   `unknown`, never "Not delivered" for something that may have arrived.
 * - It holds no secret value, nor a hash of one (T12k). A push is stored as
 *   references to local revisions and rebuilt from the protected store at
 *   send time; a reference that no longer resolves is not sent ("approve again").
 * - Not replayed to another host identity, nor after 7 days.
 * - Approvals (`kind: "approval"`, `opId` = the signed nonce) are retransmitted
 *   only as the same signature, in the same boot, before their expiry. After
 *   that the device asks `op-status` and reads the card's state, and shows
 *   "answer again" only when there is no receipt and the card is still open
 *   in the host's current boot. It never signs again by itself.
 */

/** A pushable item, rebuilt at send time from the protected store. */
export type ResolvedItem = { id: string; project: string; name: string; kind: string; harness?: string; version: number; value: string; cloudOnly: boolean; cloudOnlyConfirmed?: boolean };

/** The device's protected store: the Mac's vault, the phone's secure storage. */
export interface SecretSource {
  resolve(ref: SecretRef): ResolvedItem | null;
  /** Asked before every send, first or replayed: must this item stay on this device now (M1)? */
  withheld?(ref: SecretRef): Promise<boolean>;
}

/** In-memory source (tests, and a caller that passes values directly): nothing is written anywhere. */
export class MemorySecretSource implements SecretSource {
  private readonly items = new Map<string, { revision: string; item: ResolvedItem }>();
  put(item: ResolvedItem): SecretRef {
    const revision = toB64url(cloudRandomBytes(16));
    this.items.set(item.id, { revision, item });
    return { itemId: item.id, localRevision: revision, scope: item.project };
  }
  resolve(ref: SecretRef): ResolvedItem | null {
    const held = this.items.get(ref.itemId);
    return held && held.revision === ref.localRevision ? held.item : null;
  }
}

export type OutboxClient = {
  state: CloudClientState;
  boot: string | null;
  role: string | null;
  hostKey: string | null;
  secrets: SecretSource;
  /** True while an audit chain break waits for the person's decision: only Lock may run. */
  restricted: boolean;
  device: { publicKey: string };
  now(): number;
  save(): void;
  note(event: string, data: Record<string, unknown>): void;
  request(message: Record<string, unknown>, replyTypes: string[], timeoutMs?: number): Promise<AppMessage>;
  /** Every finished operation, whichever path finished it (a direct send, or the replay after a restart). */
  emit?(event: { kind: 'op'; op: OutboxOp['op']; done: OpDone }): void;
  /** Tests only: called after `transmitted` is saved and again after the write, to play a crash at either point. */
  onTransmit?: (opId: string, phase: 'saved' | 'written') => void;
};

/** The host answered with an error (as opposed to no answer at all). */
export class HostRefusal extends Error {}

export class QueuedError extends Error {
  constructor(
    readonly opId: string,
    readonly reason: string,
  ) {
    super(`queued until online: ${reason}`);
  }
}

export class RestrictedError extends Error {
  constructor() {
    super('Your cloud host’s audit history doesn’t match your copy. Only Lock works until you decide.');
  }
}

const KEEP_DONE = 100;

export function newOpId(): string {
  return toB64url(cloudRandomBytes(16));
}

function hostOf(client: OutboxClient): string {
  return client.hostKey ?? client.state.pinnedHostKey ?? '';
}

function finish(client: OutboxClient, item: OutboxOp, view: OpView, note: string | null, outcome?: Record<string, unknown>): OpDone {
  const done: OpDone = { opId: item.op.opId, at: client.now(), attempts: item.attempts, view, note, ...(outcome ? { outcome } : {}) };
  client.state.ops = client.state.ops.filter((o) => o.op.opId !== item.op.opId);
  client.state.opsDone = [...client.state.opsDone, done].slice(-KEEP_DONE);
  client.save();
  client.emit?.({ kind: 'op', op: item.op, done });
  return done;
}

/** An operation that is sent once and not saved: with no answer it is forgotten, never replayed. */
export function unsavedOp(client: OutboxClient, kind: string, payload: Record<string, unknown>, opts: { opId?: string; target?: string } = {}): OutboxOp {
  return {
    op: { opId: opts.opId ?? newOpId(), kind, target: opts.target ?? 'host', principal: client.device.publicKey, payload, createdAt: client.now() },
    transmitted: false,
    firstSentAt: null,
    lastSentAt: null,
    attempts: 0,
    hostIdentity: hostOf(client),
  };
}

export function enqueue(client: OutboxClient, kind: string, payload: Record<string, unknown>, opts: { opId?: string; target?: string } = {}): OutboxOp {
  const item = unsavedOp(client, kind, payload, opts);
  client.state.ops.push(item);
  client.save();
  return item;
}

/** May this approval still go out as is? Only in its own boot, before its expiry. */
function approvalSendable(client: OutboxClient, item: OutboxOp): boolean {
  const p = (item.op.payload as { payload?: { boot?: unknown; expiresAt?: unknown } }).payload;
  return Boolean(p && p.boot === client.boot && typeof p.expiresAt === 'number' && client.now() < p.expiresAt);
}

/** The items of a push that must not leave this device as things stand now. */
async function heldBack(client: OutboxClient, item: OutboxOp): Promise<Set<string>> {
  const held = new Set<string>();
  if (item.op.kind !== 'push') return held;
  for (const ref of (item.op.payload.refs ?? []) as SecretRef[]) if (await client.secrets.withheld?.(ref)) held.add(ref.itemId);
  return held;
}

/**
 * The exact payload, built at send time, without the `held` items; null when a
 * referenced secret changed or is gone, or an item of a push already sent is
 * now held (the host's receipt decides before anything else goes under its opId).
 */
function build(client: OutboxClient, item: OutboxOp, held: Set<string>): Record<string, unknown> | null {
  if (item.op.kind !== 'push') return item.op.payload;
  const refs = (item.op.payload.refs ?? []) as SecretRef[];
  const items: ResolvedItem[] = [];
  for (const ref of refs) {
    if (held.has(ref.itemId)) {
      if (item.transmitted) return null;
      continue;
    }
    const resolved = client.secrets.resolve(ref);
    if (!resolved) return null;
    items.push(resolved);
  }
  return { items };
}

/** Send one queued operation now. Resolves with the finished outcome; throws {@link QueuedError} while it stays queued. */
export async function sendOp(client: OutboxClient, item: OutboxOp, timeoutMs = 10_000): Promise<OpDone> {
  if (client.restricted) throw new RestrictedError();
  if (item.hostIdentity !== hostOf(client)) return finish(client, item, item.transmitted ? 'unknown' : 'not-delivered', 'your cloud host was replaced');
  if (client.now() - item.op.createdAt >= OP_RETRY_MS) return finish(client, item, 'unknown', 'not answered within 7 days');
  if (item.op.kind === 'approval' && !approvalSendable(client, item)) throw new QueuedError(item.op.opId, 'approval needs reconciling');
  if (!client.role) throw new QueuedError(item.op.opId, 'no open session');
  const held = await heldBack(client, item);
  const payload = build(client, item, held);
  // A push the host may already have applied is unknown, not stale, until the host says (third review of #600).
  if (!payload && item.op.kind === 'push' && item.transmitted) throw new QueuedError(item.op.opId, PUSH_UNSETTLED);
  if (!payload) return finish(client, item, 'stale', 'changed since you approved');
  if (held.size > 0 && (payload.items as unknown[]).length === 0) return finish(client, item, 'stale', 'it stays on this Mac');
  const fp = opFingerprint({ kind: item.op.kind, target: item.op.target, principal: item.op.principal, payload });
  item.transmitted = true;
  item.firstSentAt ??= client.now();
  item.lastSentAt = client.now();
  item.attempts += 1;
  client.save();
  client.onTransmit?.(item.op.opId, 'saved');
  let reply: AppMessage;
  try {
    const sent = client.request({ type: 'op', ...item.op, payload, fp }, ['op-result', 'held'], timeoutMs);
    // A crash right after the write (the test hook) must not leave the reply's rejection unhandled.
    sent.catch(() => undefined);
    client.onTransmit?.(item.op.opId, 'written');
    reply = await sent;
  } catch (err) {
    throw stillQueued(client, item, err instanceof Error ? err.message : String(err));
  }
  if (reply.type === 'held') throw stillQueued(client, item, 'held');
  const done = settle(client, item, String(reply.state ?? ''), reply.outcome);
  // No receipt yet (an ambiguous create, a workspace that did not wake): it stays queued, and the retry reaches the owner.
  if (!done) throw stillQueued(client, item, noReceipt(reply));
  return done;
}

export const PUSH_UNSETTLED = 'push needs reconciling';

/** Keep why on the saved operation: a replay has no caller to tell. */
function stillQueued(client: OutboxClient, item: OutboxOp, reason: string): QueuedError {
  // Not one a late reply already finished, or one that is never saved (Stop).
  if (client.state.ops.includes(item)) {
    item.why = reason;
    client.save();
  }
  return new QueuedError(item.op.opId, reason);
}

/** What an answer with no receipt says is in the way. */
const noReceipt = (reply: AppMessage): string => String((reply.outcome as { reason?: unknown } | undefined)?.reason ?? reply.state);

/** An operation's answer from its owner: finished (refused or applied), or null while there is no receipt. */
function settle(client: OutboxClient, item: OutboxOp, state: string, raw: unknown): OpDone | null {
  const outcome = (raw ?? undefined) as Record<string, unknown> | undefined;
  if (state === 'refused') return finish(client, item, 'refused', String(outcome?.reason ?? 'refused'), outcome);
  if (state === 'unknown' || state === 'owner-offline' || state === 'none') return null;
  return finish(client, item, 'applied', null, outcome);
}

/**
 * A reply that came after `sendOp` stopped waiting (third review of #600): it
 * finishes its own operation by `opId`, never the request waiting now.
 */
export function finishLate(client: OutboxClient, message: AppMessage): void {
  const item = client.state.ops.find((o) => o.op.opId === message.opId && o.transmitted);
  // Still no receipt: its reason replaces the silence the timeout left.
  if (item && !settle(client, item, String(message.state ?? ''), message.outcome)) stillQueued(client, item, noReceipt(message));
}

/**
 * Pushes sent with no answer: ask the host for each receipt before anything
 * else is pushed, so the next version is assigned from what the host stored.
 * With no receipt (`none`) the host never applied it, so it may be resent or
 * found stale. Throws when the host does not answer: the outcome stays unknown.
 */
export async function reconcilePushes(client: OutboxClient, timeoutMs = 10_000): Promise<void> {
  // Past the 7-day retry window an operation is unknown (§19.1 R2); `sendOp` says so.
  const sent = client.state.ops.filter((o) => o.op.kind === 'push' && o.transmitted && o.hostIdentity === hostOf(client) && client.now() - o.op.createdAt < OP_RETRY_MS);
  if (sent.length === 0) return;
  const reply = await client.request({ type: 'op-status', ops: sent.map((o) => ({ opId: o.op.opId, owner: o.op.target })) }, ['op-status', 'held'], timeoutMs);
  if (reply.type === 'held') throw new QueuedError(sent[0]!.op.opId, 'held');
  const results = new Map((reply.results as { opId: string; state: string; outcome?: Record<string, unknown> }[]).map((r) => [r.opId, r]));
  for (const item of sent) {
    const r = results.get(item.op.opId);
    if (r?.state === 'none') item.transmitted = false;
    else if (r && client.state.ops.includes(item)) settle(client, item, r.state, r.outcome);
  }
  client.save();
}

/**
 * Approvals that may no longer go out (another boot, or expired): ask the
 * owner for its receipt, then read the card, and decide what to show.
 */
export async function reconcileApprovals(client: OutboxClient, timeoutMs = 10_000): Promise<void> {
  const stuck = client.state.ops.filter((o) => o.op.kind === 'approval' && o.hostIdentity === hostOf(client) && !approvalSendable(client, o));
  if (stuck.length === 0 || !client.role) return;
  const reply = await client.request({ type: 'op-status', ops: stuck.map((o) => ({ opId: o.op.opId, owner: o.op.target })) }, ['op-status', 'held'], timeoutMs);
  if (reply.type === 'held') return;
  const results = new Map((reply.results as { opId: string; state: string; outcome?: Record<string, unknown> }[]).map((r) => [r.opId, r]));
  for (const item of stuck) {
    const r = results.get(item.op.opId);
    if (!r || r.state === 'owner-offline') continue;
    if (r.state === 'applied') finish(client, item, 'applied', null, r.outcome);
    else if (r.state === 'refused') finish(client, item, 'refused', String(r.outcome?.reason ?? 'refused'), r.outcome);
    else {
      const askId = (item.op.payload as { payload?: { askId?: string } }).payload?.askId;
      const card = client.state.cards.find((c) => c.askId === askId);
      if (card && !card.resolvedBy && card.boot === client.boot) finish(client, item, 'answer-again', 'didn’t reach your cloud host');
      else if (card?.resolvedBy) finish(client, item, 'resolved', `answered by ${card.resolvedBy}`);
      else finish(client, item, 'unknown', 'no receipt, and the card is gone');
    }
  }
}

/** Store queued log entries on the relay (the commit point for owner-bound, the relay half of a revoke). */
export async function flushLogOutbox(
  client: {
    state: CloudClientState;
    attached: boolean;
    lastRefused: { id: string; reason: string }[];
    isOpen(): boolean;
    reattach(timeoutMs?: number): Promise<void>;
    save(): void;
    sendRelay(msg: Record<string, unknown>): boolean;
    waitRelay(type: string, timeoutMs: number): Promise<Record<string, unknown> | null>;
  },
  timeoutMs: number,
): Promise<string[]> {
  if (client.state.outbox.length === 0) return [];
  // The outbox goes to the relay whether or not a session is open; a closed channel is attached again.
  if (!client.attached && client.isOpen()) await client.reattach(timeoutMs).catch(() => undefined);
  // `undefined`: not sent (no open socket); `null`: no answer in time.
  const send = async () => (client.sendRelay({ type: 'cloud_log_append', entries: client.state.outbox }) ? client.waitRelay('cloud_log_ack', timeoutMs) : undefined);
  let ack = await send();
  if (ack?.type === 'error' && ack.message === CLOUD_NOT_ATTACHED) {
    // The relay dropped this channel (the host closed it, as after a refused handshake) before its
    // `cloud_closed` reached this client: let that arrive, attach again, and send once more.
    if (client.attached) await client.waitRelay('cloud_closed', Math.min(timeoutMs, 2000));
    await client.reattach(timeoutMs).catch(() => undefined);
    ack = await send();
  }
  if (ack === undefined) return [];
  const accepted = Array.isArray(ack?.accepted) ? (ack!.accepted as string[]) : [];
  client.lastRefused = Array.isArray(ack?.refused) ? (ack!.refused as { id: string; reason: string }[]) : [];
  client.state.relayAcked = [...new Set([...client.state.relayAcked, ...accepted])];
  client.state.outbox = client.state.outbox.filter((e) => !accepted.includes(e.id));
  client.save();
  return accepted;
}

/**
 * Step 6: settle approvals, then send everything still queued, in order.
 * Returns how many were answered. A workspace that cannot take one (stopped,
 * will not wake) holds back only its own later operations; anything else that
 * stays queued means the cloud host is not taking them, and the rest wait.
 */
export async function replayOutbox(client: OutboxClient, timeoutMs = 10_000): Promise<number> {
  if (client.restricted) return 0;
  await reconcileApprovals(client, timeoutMs);
  let answered = 0;
  const stuck = new Set<string>();
  for (const item of [...client.state.ops]) {
    if (!client.state.ops.includes(item) || item.byCaller || stuck.has(item.op.target)) continue;
    try {
      await sendOp(client, item, timeoutMs);
      answered++;
    } catch (err) {
      if (!(err instanceof QueuedError) || err.reason === 'approval needs reconciling' || err.reason === PUSH_UNSETTLED) continue;
      if (!client.role || !item.op.target.startsWith('workspace:')) break;
      stuck.add(item.op.target);
    }
  }
  return answered;
}
