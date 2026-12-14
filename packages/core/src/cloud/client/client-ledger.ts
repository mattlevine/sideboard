import { verifyLedgerTail } from '../host-ledger.js';
import { computeLogState, effectiveLogHash } from '../revocation-log.js';
import type { AppMessage } from '../channel.js';
import { signAttestation, verifyHostStatement } from '../statements.js';
import type { CloudClientState } from './client-state.js';

/**
 * Move the ledger checkpoint forward only along entries that continue it and
 * carry the pinned host's signature. A restored host sends none (it does not
 * contain the checkpoint), so the checkpoint never moves back. Collects the
 * host's `applied` records on the way. Returns true when the state changed.
 */
export function advanceLedger(state: CloudClientState, tail: unknown, hostKey: string | null): boolean {
  if (!hostKey) return false;
  const next = verifyLedgerTail(state.ledgerHead, tail, hostKey);
  if (!next) return false;
  state.ledgerHead = { seq: next.seq, head: next.head };
  state.applied = [...new Set([...state.applied, ...next.applied])];
  if (next.ownerFinal) state.ownerFinal = next.ownerFinal;
  return true;
}

/** The hash over the entries that count, computed from this device's own anchor, as the host does. */
export function effectiveHashOf(state: CloudClientState, host: string): string {
  const computed = computeLogState(state.log, {
    host,
    bootstrapKeys: new Set(state.bootstrapKey ? [state.bootstrapKey] : []),
    applied: new Set(state.applied),
  });
  return effectiveLogHash(state.log, computed);
}

type LedgerClient = {
  state: CloudClientState;
  hostKey: string | null;
  boot: string | null;
  hold: boolean;
  device: { secretKey: string };
  save(): void;
  mergeLog(raws: unknown[]): void;
  effectiveHash(): string;
  acceptLedgerTail(tail: unknown): void;
  request(message: Record<string, unknown>, replyTypes: string[], timeoutMs?: number): Promise<AppMessage>;
};

/**
 * A `synced` reply, asked for now or answered late (a host that was frozen
 * answers after the request timed out): its signed acknowledgement still counts.
 */
export function takeSynced(client: LedgerClient, reply: AppMessage): string[] {
  if (Array.isArray(reply.missing)) client.mergeLog(reply.missing);
  const ack = client.hostKey ? verifyHostStatement(client.hostKey, reply.ack) : null;
  const ackIds = ack && ack.kind === 'log-ack' && ack.boot === client.boot ? ack.ids : [];
  client.state.hostAcked = [...new Set([...client.state.hostAcked, ...ackIds])];
  client.hold = reply.hold !== false;
  client.save();
  return ackIds;
}

/** Step 2 of the reconnect order: the log merge both ways. */
export async function syncLog(client: LedgerClient, timeoutMs: number): Promise<{ logHash: string; ackIds: string[] }> {
  const reply = await client.request({ type: 'sync', entries: client.state.log }, ['synced'], timeoutMs);
  return { logHash: String(reply.logHash ?? ''), ackIds: takeSynced(client, reply) };
}

/** Step 3: sync, then attest freshness for this boot with the ledger head (the host leaves hold). */
export async function attestHost(client: LedgerClient): Promise<boolean> {
  const synced = await syncLog(client, 10_000);
  const mine = client.effectiveHash();
  if (synced.logHash !== mine) return false;
  const head = client.state.ledgerHead ?? { seq: 0, head: 'genesis' };
  const body = { host: client.hostKey!, boot: client.boot!, logHash: mine, ledgerSeq: head.seq, ledgerHead: head.head };
  const reply = await client.request({ type: 'attest', logHash: mine, ledgerSeq: head.seq, ledgerHead: head.head, sig: signAttestation(client.device.secretKey, body) }, ['attested']);
  client.acceptLedgerTail(reply.ledgerTail);
  client.hold = false;
  client.save();
  return true;
}
