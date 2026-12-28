import type { AskedBy } from '../asked-by.js';
import { signOwnerBound, type LogEntry } from '../revocation-log.js';
import type { Autonomy } from '../../types/thread.js';
import { sha256B64url, utf8 } from '../encoding.js';
import { verifyHostStatement } from '../statements.js';
import { revokeState, type KillCount, type LockResult, type RevokeState } from './client-state.js';
import { CloudClient, CloudClientError } from './cloud-client.js';
import { enqueue, MemorySecretSource, QueuedError, RestrictedError, sendOp, unsavedOp } from './client-outbox.js';
import { makeApproval, signApproval, type ApprovalAsk, type ApprovalDecision } from '../approvals.js';
import type { TurnAnswer } from '../turn-ask.js';
import { signedAnswer } from './client-answer.js';
import { parseCloudMcpPolicyChange, type CloudMcpPolicyChange } from '../mcp-item.js';
import type { CloudHarnessId } from '../harnesses.js';
import type { OpView, SecretRef } from './client-state.js';

/**
 * The person's actions, built on {@link CloudClient}
 * (docs/system/self-hosted-cloud.md §2.3, §2.7, §6.2):
 * approve (owner binding, then the one-time push), revoke, Lock my cloud,
 * and adding or removing a client.
 */

export type PushItem = {
  id: string;
  project: string;
  name: string;
  kind: 'env' | 'cli' | 'connector' | 'mcp' | 'harness';
  /** A `harness` item's owner: the one harness whose launches may hold it (H0). */
  harness?: CloudHarnessId;
  version: number;
  value: string;
  cloudOnly: boolean;
  /** Confirmed cloud-only by the person on the S2b sheet; without it, preview withholds the key from launches. */
  cloudOnlyConfirmed?: boolean;
};

export type ApproveResult =
  | { ok: true; ownerBound: LogEntry; stored: string[]; refused: { id: string; reason: string }[]; queued?: string }
  | { ok: false; reason: 'claimed' | 'refused' | 'relay'; message: string };

/**
 * The deploying Mac's Approve (§2.7 owner binding):
 * 1. the host checks the owner proof (already done in the open session) and
 *    writes a provisional binding;
 * 2. this Mac signs `owner-bound` and stores it on the relay: the commit point;
 * 3. `onCommitted` runs (the Mac records the entry and the ack in state.json;
 *    the CLI unsets the Fly secret only after this);
 * 4. the host confirms the commit on the relay and binds;
 * 5. this Mac attests (the host leaves hold) and pushes the chosen items once.
 *    That push is an operation with a receipt (§19.1 R2), stored as
 *    references to the Mac's vault, never values.
 */
export async function approveCloudHost(
  client: CloudClient,
  input: { ownerSecret: string; items: PushItem[] | { refs: SecretRef[] }; onCommitted: (entry: LogEntry) => void },
): Promise<ApproveResult> {
  if (client.role !== 'binding') throw new CloudClientError('open an owner session first');
  await client.request({ type: 'bind' }, ['bind-provisional']);
  // A retry after a lost relay answer sends the same entry again rather than a second one.
  let entry = client.state.outbox.find((e) => e.kind === 'owner-bound' && e.host === client.hostKey && e.device === client.device.publicKey);
  if (!entry) {
    client.state.counter += 1;
    entry = signOwnerBound({
      ownerSecretKey: client.device.secretKey,
      ownerSecret: input.ownerSecret,
      host: client.hostKey!,
      counter: client.state.counter,
      time: client.now(),
    });
    client.mergeLog([entry]);
    client.state.outbox.push(entry);
  }
  client.state.bootstrapKey = (entry.target as { bootstrap: string }).bootstrap;
  const accepted = await client.flushOutbox();
  if (!accepted.includes(entry.id)) {
    const refusal = client.lastRefused.find((r) => r.id === entry!.id);
    if (!refusal) {
      // No answer is not a refusal: keep the entry and ask the person to try again.
      return { ok: false, reason: 'relay', message: 'The relay did not confirm the approval. Approve again.' };
    }
    client.state.outbox = client.state.outbox.filter((e) => e.id !== entry!.id);
    client.state.log = client.state.log.filter((e) => e.id !== entry!.id);
    client.state.localAudit.push({ time: client.now(), event: 'claimed-elsewhere', data: { host: client.hostKey, reason: refusal.reason } });
    return { ok: false, reason: 'claimed', message: 'Your cloud host was claimed by another device' };
  }
  client.state.pinnedHostKey = client.hostKey;
  input.onCommitted(entry);
  const bound = await client.request({ type: 'bind-commit', entry }, ['bound', 'claimed']);
  if (bound.type === 'claimed') return { ok: false, reason: 'claimed', message: 'Your cloud host was claimed by another device' };
  client.role = 'owner';
  await client.attest();
  if ((Array.isArray(input.items) ? input.items : input.items.refs).length === 0) return { ok: true, ownerBound: entry, stored: [], refused: [] };
  const pushed = await pushSecrets(client, input.items);
  return { ok: true, ownerBound: entry, ...pushed };
}

/**
 * Connect (if needed), open a session, send the outbox, sync, and attest
 * freshness when the host is in hold. A connected device does this on its
 * own, with no tap, so a restarted host resumes as soon as one is online.
 */
export async function resumeSession(client: CloudClient): Promise<{ hold: boolean }> {
  if (!client.attached && !client.isOpen()) await client.connect();
  await client.resume();
  return { hold: client.hold };
}

export type PushResult = { stored: string[]; refused: { id: string; reason: string }[]; queued?: string; reason?: string; view?: OpView };

/**
 * Push vault items as one operation (§19.1 R2). The outbox keeps references
 * (`refs`, or items held only in memory), never values; the payload is rebuilt
 * at send time. Without an answer it stays queued (`queued` is its `opId`),
 * goes again at the next reconnect, and the host's receipt makes it run once.
 */
export async function pushSecrets(
  client: CloudClient,
  items: PushItem[] | { refs: SecretRef[] },
  opts: { timeoutMs?: number; record?: { forced?: boolean; cloudOnly?: string[] } } = {},
): Promise<PushResult> {
  if (client.restricted) throw new RestrictedError();
  let refs: SecretRef[];
  if (Array.isArray(items)) {
    if (!(client.secrets instanceof MemorySecretSource)) throw new CloudClientError('push references from the protected store, not values');
    refs = items.map((item) => (client.secrets as MemorySecretSource).put(item));
  } else refs = items.refs;
  // `record`: how the pushing device records what the host stored, kept with the queued operation so a late
  // reply or a replay after a restart records it the same way (never sent; the payload is built from `refs`).
  const item = enqueue(client, 'push', { refs, ...(opts.record ? { record: opts.record } : {}) });
  try {
    const done = await sendOp(client, item, opts.timeoutMs);
    const outcome = done.outcome ?? {};
    if (done.view !== 'applied') return { stored: [], refused: [], view: done.view, ...(done.note ? { reason: done.note } : {}) };
    return {
      stored: Array.isArray(outcome.stored) ? (outcome.stored as string[]) : [],
      refused: Array.isArray(outcome.refused) ? (outcome.refused as { id: string; reason: string }[]) : [],
      view: 'applied',
    };
  } catch (err) {
    if (err instanceof QueuedError) return { stored: [], refused: [], queued: err.opId, reason: err.reason };
    throw err;
  }
}

/**
 * Answer one of the stack's cards (§19.1 R2, R5): the person's decision,
 * signed once with this device's key over the exact card, bound to the
 * host's current boot with a 10-minute expiry. The signed answer is the
 * operation (its nonce is the `opId`). It may go again only as the same
 * signature; it is never signed again without the person.
 */
export async function answerCard(
  client: CloudClient,
  askId: string,
  decision: ApprovalDecision,
  opts: { timeoutMs?: number } = {},
): Promise<{ opId: string; view: OpView | 'queued'; outcome?: Record<string, unknown> }> {
  if (client.restricted) throw new RestrictedError();
  const card = client.state.cards.find((c) => c.askId === askId && !c.resolvedBy);
  if (!card || !client.hostKey || !client.boot) throw new CloudClientError('no open card with that id in this session');
  // R6: a card of a kind this device cannot sign is information only.
  if (!client.caps?.approvalKinds.includes(card.kind)) throw new CloudClientError('Answer on a device with the latest app');
  const ask = { kind: card.kind, askId: card.askId, ...card.fields } as ApprovalAsk;
  const payload = makeApproval({ ask, host: client.hostKey, boot: client.boot, decision, now: client.now() });
  const signed = signApproval(client.device.secretKey, payload);
  const item = enqueue(client, 'approval', signed as unknown as Record<string, unknown>, { opId: payload.nonce });
  try {
    const done = await sendOp(client, item, opts.timeoutMs);
    return { opId: payload.nonce, view: done.view, ...(done.outcome ? { outcome: done.outcome } : {}) };
  } catch (err) {
    if (err instanceof QueuedError) return { opId: payload.nonce, view: 'queued' };
    throw err;
  }
}

/**
 * Revoke one secret version. The entry is kept on this device, sent to the
 * relay, and sent to the host when a session is open. The returned state is
 * one of three, never merged.
 */
export async function revokeSecret(
  client: CloudClient,
  secret: string,
  version: number,
  opts: { hostTimeoutMs?: number } = {},
): Promise<{ entry: LogEntry; state: RevokeState }> {
  const entry = client.sign('revoke-secret', { secret, version });
  await client.flushOutbox();
  if (client.role) {
    try {
      await client.sync(opts.hostTimeoutMs ?? 4000);
    } catch {
      // The host did not answer; the relay copy reaches it when it does.
    }
  }
  return { entry, state: revokeState(client.state, entry.id) };
}

/**
 * After the host has a revoke: asks it until every workspace has answered its
 * kill or been stopped for not answering (§6.3; the host's deadline is 30 s).
 * Null when it could not be asked.
 */
export async function revokeKills(client: CloudClient, secret: string, version: number, opts: { timeoutMs?: number; pollMs?: number } = {}): Promise<KillCount | null> {
  const until = Date.now() + (opts.timeoutMs ?? 60_000);
  let last: KillCount | null = null;
  for (;;) {
    try {
      const status = await client.request({ type: 'status' }, ['status']);
      last = (status.kills as Record<string, KillCount> | undefined)?.[`${secret}@${version}`] ?? { waiting: 0, stopped: 0 };
      if (last.waiting === 0) return last;
    } catch {
      // Ask again until the time is up.
    }
    if (Date.now() >= until) return last;
    await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? 1_000));
  }
}

/**
 * Lock my cloud (§2.7). Order: the `lock` entry is kept here and stored on the
 * relay; the host is told (it wipes, confirms and stops answering); then the
 * relay forgets the cloud device, which works even when the host does not
 * cooperate. The two results are reported separately.
 */
export async function lockCloud(client: CloudClient, opts: { hostWaitMs?: number; startedAt?: number } = {}): Promise<LockResult> {
  // Timed from the person's action; the host part never delays the relay half past its budget.
  const started = opts.startedAt ?? client.now();
  const deadline = started + (opts.hostWaitMs ?? 3000);
  const left = () => Math.max(0, deadline - client.now());
  // A statement from any earlier lock is not this lock's confirmation.
  client.lockStatement = null;
  if (!client.attached) await client.reattach(Math.max(1000, left())).catch(() => undefined);
  const entry = client.sign('lock', {});
  await client.flushOutbox(2000);
  try {
    if (!client.role && left() > 0) await client.openSession(left());
    if (client.role && !client.lockStatement && left() > 0) {
      const reply = await client.request({ type: 'lock', entry }, ['lock-confirmed'], left());
      if (!client.lockStatement && client.hostKey) {
        const statement = verifyHostStatement(client.hostKey, reply.statement);
        if (statement?.kind === 'lock-confirm') client.lockStatement = statement;
      }
    }
  } catch {
    // Not confirmed in time: reported as such.
  }
  const forgotten = await client.forget(entry.id);
  const relayDisconnect = forgotten !== null;
  const confirmed = client.lockStatement as { kind?: string; lockIds?: string[]; macHalf?: string; connector?: { grantsRevoked?: unknown; tunnelClosed?: unknown } } | null;
  const hostConfirmed = confirmed?.kind === 'lock-confirm' && Array.isArray(confirmed.lockIds) && confirmed.lockIds.includes(entry.id);
  // S3b (§17.5): the assistant address, the third result: the host's signed connector result and the relay's credential expiry.
  const c = hostConfirmed ? confirmed?.connector : undefined;
  const until = forgotten?.edgeReachableUntil;
  const edgeReachableUntil = typeof until === 'number' && Number.isFinite(until) ? until : until === null ? null : undefined;
  // `unknown`: the relay restarted recently and a credential from before may be live, so Lock says "up to 10 minutes".
  const addressUnknown = until === 'unknown';
  const connector = c && typeof c.grantsRevoked === 'number' && typeof c.tunnelClosed === 'boolean' ? { grantsRevoked: c.grantsRevoked, tunnelClosed: c.tunnelClosed } : null;
  const result: LockResult = {
    relayDisconnect,
    hostConfirmed,
    elapsedMs: client.now() - started,
    ...(hostConfirmed && confirmed?.macHalf === 'sprites' ? { macHalf: 'sprites' as const } : {}),
    ...(connector || edgeReachableUntil !== undefined || addressUnknown ? { connector, ...(edgeReachableUntil !== undefined ? { edgeReachableUntil } : {}) } : {}),
  };
  client.state.localAudit.push({ time: client.now(), event: 'lock', data: { ...result, lockId: entry.id } });
  if (relayDisconnect) client.state.relayAcked = [...new Set([...client.state.relayAcked, entry.id])];
  return result;
}

/** The owner adds a phone (or another Mac) by signing its key. */
export async function addClient(client: CloudClient, publicKey: string, label: string): Promise<LogEntry> {
  const entry = client.sign('add-client', { client: publicKey, label });
  await client.flushOutbox();
  if (client.role) await client.sync();
  return entry;
}

/**
 * Remove a client. The entry lists that device's entries this device has
 * merged; any other entry it signs, whatever its counter, will not count.
 */
export async function removeClient(client: CloudClient, publicKey: string): Promise<LogEntry> {
  const theirs = client.state.log.filter((e) => e.device === publicKey);
  const upTo = theirs.reduce((max, e) => Math.max(max, e.counter), 0);
  const entry = client.sign('remove-client', { client: publicKey, upTo, ids: theirs.map((e) => e.id) });
  await client.flushOutbox();
  if (client.role) await client.sync();
  return entry;
}

/**
 * An operation on a cloud workspace (§18.3): `send`, `stop`, `archive` or
 * `adopt`, owned by that workspace's host. It goes through the outbox, so a
 * retry reaches the workspace's receipt; the cloud host wakes a stopped
 * machine for it unless `payload.wake` is false.
 */
export async function workspaceOp(
  client: CloudClient,
  workspaceId: string,
  kind: 'send' | 'stop' | 'archive' | 'adopt' | 'answer' | 'setup',
  payload: Record<string, unknown>,
  opts: { timeoutMs?: number; opId?: string } = {},
): Promise<{ view: string; outcome?: Record<string, unknown>; queued?: string; reason?: string; opId: string }> {
  if (client.restricted) throw new RestrictedError();
  const item = enqueue(client, kind, payload, { target: `workspace:${workspaceId}`, ...(opts.opId ? { opId: opts.opId } : {}) });
  try {
    const done = await sendOp(client, item, opts.timeoutMs ?? 60_000);
    return { view: done.view, opId: item.op.opId, ...(done.outcome ? { outcome: done.outcome } : {}), ...(done.note ? { reason: done.note } : {}) };
  } catch (err) {
    if (err instanceof QueuedError) return { view: 'queued', queued: err.opId, reason: err.reason, opId: item.op.opId };
    throw err;
  }
}

/**
 * Stop a cloud turn from the phone or the Mac (§25.7, §26.5). Not saved: the
 * caller decides whether to ask again. `unreachable` carries why. `about`: the
 * person's messages this Stop is also about (workspace/stop-op.ts).
 */
export async function stopCloudTurn(
  client: CloudClient,
  workspaceId: string,
  chatId: string,
  turnId: string,
  opts: { timeoutMs?: number; about?: { sends: string[]; cancel: string[] } } = {},
): Promise<{ view: 'applied' | 'refused' | 'unreachable'; reason?: string; outcome?: Record<string, unknown> }> {
  if (client.restricted) throw new RestrictedError();
  // A stopped machine is not woken for a Stop, except for a message that may be on its way to it.
  const item = unsavedOp(client, 'stop', { chatId, turnId, ...(opts.about ?? {}), ...(opts.about?.cancel.length ? {} : { wake: false }) }, { target: `workspace:${workspaceId}` });
  try {
    const done = await sendOp(client, item, opts.timeoutMs ?? 40_000);
    return done.view === 'applied' ? { view: 'applied', ...(done.outcome ? { outcome: done.outcome } : {}) } : { view: 'refused', reason: done.note ?? done.view };
  } catch (err) {
    if (err instanceof QueuedError) return { view: 'unreachable', reason: err.reason };
    throw err;
  }
}

/** What a cloud workspace starts from (§7). S2c's fork adds `pr`; the shape takes it already. */
export type CloudWorkspaceSpec = { /** §26.6: an orchestration chat; `project`, `repo` and `branch` are then empty. */ kind?: 'orchestration'; first?: { chatId: string; opId: string; text: string; title: string }; project: string; projectId?: string; repo: string; branch: string; title: string; harness: CloudHarnessId; size?: 'medium' | 'large'; pr?: number; autonomy?: Autonomy; askedBy?: AskedBy; lead?: string };

/**
 * Create a cloud workspace (§18.3: the cloud host owns `create`). Made
 * idempotent at Fly by the `opId` label, so a retry after a lost answer finds
 * the machine instead of making a second one.
 */
export async function createCloudWorkspace(
  client: CloudClient,
  spec: CloudWorkspaceSpec,
  /** `byCaller`: a reconnect never replays it; calling again with the same `opId` sends it again. */
  opts: { timeoutMs?: number; opId?: string; byCaller?: boolean } = {},
): Promise<{ view: string; workspaceId?: string; machineId?: string; reason?: string; opId: string }> {
  if (client.restricted) throw new RestrictedError();
  const held = opts.byCaller ? client.state.ops.find((o) => o.op.opId === opts.opId) : undefined;
  const item = held ?? enqueue(client, 'create', spec as unknown as Record<string, unknown>, opts.opId ? { opId: opts.opId } : {});
  if (opts.byCaller && !item.byCaller) {
    item.byCaller = true;
    client.save();
  }
  try {
    const done = await sendOp(client, item, opts.timeoutMs ?? 120_000);
    const id = typeof done.outcome?.workspaceId === 'string' ? done.outcome.workspaceId : undefined;
    // On Sprites the machine id is the Sprite's name: the Mac sets its spend limit (§21.9).
    const machineId = typeof done.outcome?.machineId === 'string' ? done.outcome.machineId : undefined;
    return { view: done.view, opId: item.op.opId, ...(id ? { workspaceId: id } : {}), ...(machineId ? { machineId } : {}), ...(done.note ? { reason: done.note } : {}) };
  } catch (err) {
    if (err instanceof QueuedError) return { view: 'queued', reason: err.reason, opId: item.op.opId };
    throw err;
  }
}

/**
 * The owner Mac's default permission mode (§8.1): what a workspace made
 * without the Mac (an assistant's create) runs with. `at` lets the host ignore
 * an older one replayed after a newer one.
 */
export async function setMacDefaults(client: CloudClient, defaults: { autonomy: 'default' | 'full' }, opts: { timeoutMs?: number } = {}): Promise<{ opId: string; view: OpView | 'queued' }> {
  if (client.restricted) throw new RestrictedError();
  const item = enqueue(client, 'mac-defaults', { autonomy: defaults.autonomy, at: client.now() });
  try {
    return { opId: item.op.opId, view: (await sendOp(client, item, opts.timeoutMs)).view };
  } catch (err) {
    if (err instanceof QueuedError) return { opId: item.op.opId, view: 'queued' };
    throw err;
  }
}

/**
 * Change the cloud MCP broker's policy (S3, §2.6) from any of the person's
 * devices: turn a server off or on, set its tool list or marks, or a project's
 * `mcp-write` mode. One operation with a receipt; a turned-off server's live
 * streams close at once.
 */
export async function setMcpPolicy(
  client: CloudClient,
  change: CloudMcpPolicyChange,
  opts: { timeoutMs?: number } = {},
): Promise<{ opId: string; view: OpView | 'queued'; reason?: string }> {
  if (client.restricted) throw new RestrictedError();
  if (!parseCloudMcpPolicyChange(change)) throw new CloudClientError('invalid MCP policy change');
  const item = enqueue(client, 'mcp-policy', change as unknown as Record<string, unknown>);
  try {
    const done = await sendOp(client, item, opts.timeoutMs);
    return { opId: item.op.opId, view: done.view, ...(done.note ? { reason: done.note } : {}) };
  } catch (err) {
    if (err instanceof QueuedError) return { opId: item.op.opId, view: 'queued' };
    throw err;
  }
}

/** Archive a cloud workspace: it waits until a device keeps its chat record (§7, §18.5). */
export async function archiveCloudWorkspace(client: CloudClient, workspaceId: string, opts: { timeoutMs?: number } = {}): Promise<{ view: string; reason?: string }> {
  const item = enqueue(client, 'archive-workspace', { workspaceId });
  try {
    const done = await sendOp(client, item, opts.timeoutMs ?? 30_000);
    return { view: done.view, ...(done.note ? { reason: done.note } : {}) };
  } catch (err) {
    if (err instanceof QueuedError) return { view: 'queued', reason: err.reason };
    throw err;
  }
}

/**
 * Keep an archiving workspace's chat record on this device, then tell the
 * host. The first page freezes the workspace (pool-archive.ts); the copy
 * comes in pages under the frame caps, and its hash is checked over the
 * whole copy. `store` must have written the records durably before it
 * resolves: only then is the acknowledgement sent, and only an
 * acknowledgement of exactly the frozen copy lets the host delete the volume (T12j).
 */
export async function keepArchiveCopy(
  client: CloudClient,
  workspaceId: string,
  store: (records: unknown[], hash: string) => Promise<void>,
  opts: { timeoutMs?: number } = {},
): Promise<{ kept: boolean; deleted: boolean; reason?: string; pages?: number }> {
  let copy = '';
  let hash: string | null = null;
  let pages = 0;
  for (;;) {
    const reply = await client.request({ type: 'archive-fetch', workspaceId, offset: copy.length }, ['archive-records', 'held'], opts.timeoutMs ?? 120_000);
    if (reply.type === 'held' || typeof reply.hash !== 'string' || typeof reply.chunk !== 'string' || typeof reply.total !== 'number') return { kept: false, deleted: false, reason: String(reply.error ?? 'held') };
    if ((hash && reply.hash !== hash) || reply.offset !== copy.length) return { kept: false, deleted: false, reason: 'the copy changed while it was read' };
    hash = reply.hash;
    copy += reply.chunk;
    pages++;
    if (copy.length >= reply.total) break;
    if (reply.chunk.length === 0) return { kept: false, deleted: false, reason: 'the copy ended early' };
  }
  if (sha256B64url(utf8(copy)) !== hash) return { kept: false, deleted: false, reason: 'the copy does not match its hash' };
  await store(JSON.parse(copy) as unknown[], hash);
  const item = enqueue(client, 'archive-ack', { workspaceId, hash });
  try {
    const done = await sendOp(client, item, opts.timeoutMs ?? 30_000);
    return { kept: true, deleted: done.view === 'applied', pages, ...(done.note ? { reason: done.note } : {}) };
  } catch (err) {
    if (err instanceof QueuedError) return { kept: true, deleted: false, pages, reason: err.reason };
    throw err;
  }
}

/**
 * Answer what a cloud turn asked (F2). The answer is signed here, by this
 * device's key, over the ask as this device shows it and the answer itself:
 * the workspace takes no other. `answer` is a tapped choice or typed text, or
 * a whole answer for several questions or a note.
 */
export async function answerWorkspaceAsk(client: CloudClient, workspaceId: string, chatId: string, askId: string, answer: string | TurnAnswer, opts: { opId?: string } = {}): ReturnType<typeof workspaceOp> {
  const payload = await signedAnswer(client, workspaceId, chatId, askId, answer);
  return workspaceOp(client, workspaceId, 'answer', payload, opts);
}
