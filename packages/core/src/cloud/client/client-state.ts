import type { AuditEntry } from '../audit-log.js';
import type { SigningKeyPair } from '../keys.js';
import type { LogEntry } from '../revocation-log.js';
import type { LedgerEntry } from '../host-ledger.js';

/**
 * What a client keeps about its cloud host (docs/system/self-hosted-cloud.md
 * §2.7): its own enrolled key and counter, the pinned host key, the full
 * revocation log, the ledger head, a copy of the audit log, and an outbox of
 * entries not yet recorded on the relay. The owner Mac keeps it in
 * `~/.sideboard/cloud/state.json` (0600); the phone in its secure store.
 * Pure types and helpers, so the phone app can import this file.
 */

export type ClientAuditRow = { time: number; event: string; data: Record<string, unknown> };

/** A card the cloud host raised (§18.2 `ask`): in S1, "Approve your cloud host" for one boot. */
export type HostCard = { card: string; kind: string; boot: string | null; seq: number; resolvedBy: string | null };

/**
 * One state-changing operation waiting for the host's acknowledgement
 * (§18.3, §19.1 R2). Kept on disk until acknowledged; the host runs a
 * `sendId` once however often it arrives. An approval is never sent after
 * its expiry or to another boot of the host.
 */
export type OutboxOp = {
  sendId: string;
  message: Record<string, unknown>;
  replyTypes: string[];
  queuedAt: number;
  lastSentAt: number | null;
  attempts: number;
  approval: { boot: string; expiresAt: number } | null;
};

export type OutboxDone = { sendId: string; at: number; attempts: number; outcome: 'sent' | 'dropped' | 'failed'; note: string | null };

export type CloudClientState = {
  v: 1;
  device: SigningKeyPair | null;
  counter: number;
  pinnedHostKey: string | null;
  /** The owner secret's bootstrap key: this device's anchor for owner-bound (never a key the claimant chose). */
  bootstrapKey: string | null;
  /** Revocation and lock ids the host's signed ledger says it applied (they count whatever a later removal lists). */
  applied: string[];
  /** The host's own signed `owner-final` record: shown to a restored host as evidence of the commit. */
  ownerFinal: LedgerEntry | null;
  log: LogEntry[];
  ledgerHead: { seq: number; head: string } | null;
  audit: AuditEntry[];
  auditBreak: { at: number; reason: string } | null;
  /** Entries not yet stored on the relay. */
  outbox: LogEntry[];
  /** Entry ids the relay acknowledged. */
  relayAcked: string[];
  /** Entry ids the cloud host acknowledged with a signed statement. */
  hostAcked: string[];
  /** This device's own record: key mismatches, refusals, lock results. */
  localAudit: ClientAuditRow[];
  /** The last journal `seq` applied, for the host identity it came from (§18.2). */
  cursor: { host: string; seq: number } | null;
  cards: HostCard[];
  /** Operations not yet acknowledged by the host. */
  ops: OutboxOp[];
  /** The latest outcomes, newest last (at most 100). */
  opsDone: OutboxDone[];
};

export function emptyClientState(): CloudClientState {
  return {
    v: 1,
    device: null,
    counter: 0,
    pinnedHostKey: null,
    bootstrapKey: null,
    applied: [],
    ownerFinal: null,
    log: [],
    ledgerHead: null,
    audit: [],
    auditBreak: null,
    outbox: [],
    relayAcked: [],
    hostAcked: [],
    localAudit: [],
    cursor: null,
    cards: [],
    ops: [],
    opsDone: [],
  };
}

/** Where a client keeps its state. The Mac writes a 0600 file; the phone uses SecureStore. */
export interface CloudClientStore {
  load(): CloudClientState;
  save(state: CloudClientState): void;
}

export class MemoryClientStore implements CloudClientStore {
  private state: CloudClientState;
  constructor(initial: Partial<CloudClientState> = {}) {
    this.state = { ...emptyClientState(), ...initial };
  }
  load(): CloudClientState {
    return structuredClone(this.state);
  }
  save(state: CloudClientState): void {
    this.state = structuredClone(state);
  }
}

/**
 * The three revoke states a client shows, never merged (§2.7):
 * host-signed acknowledgement, relay acknowledgement only, or neither.
 */
export type RevokeState = 'revoked-on-host' | 'recorded-on-relay' | 'not-recorded';

export function revokeState(state: CloudClientState, entryId: string): RevokeState {
  if (state.hostAcked.includes(entryId)) return 'revoked-on-host';
  if (state.relayAcked.includes(entryId)) return 'recorded-on-relay';
  return 'not-recorded';
}

export const REVOKE_STATE_TEXT: Record<RevokeState, string> = {
  'revoked-on-host': 'Revoked on your cloud host',
  'recorded-on-relay': 'Recorded on the relay, waiting for your cloud host',
  'not-recorded': 'Not recorded yet, retrying',
};

/** The two Lock results, shown separately and never as one "locked" (§2.7). */
export type LockResult = {
  relayDisconnect: boolean;
  hostConfirmed: boolean;
  elapsedMs: number;
};

export function lockResultText(result: LockResult): string[] {
  const exposed = 'Treat its keys as exposed: revoke them at each vendor first.';
  if (result.relayDisconnect && result.hostConfirmed) {
    return ['Relay disconnected your cloud host.', 'Your cloud host confirmed the lock: machines stopped, vault deleted.'];
  }
  if (result.relayDisconnect) return [`Disconnected, but the cloud host did not confirm. ${exposed}`, 'Relay disconnected your cloud host.'];
  if (result.hostConfirmed) {
    return ['Your cloud host confirmed the lock: machines stopped, vault deleted.', 'The relay did not confirm the disconnect; it may still list the host. Try Lock again.'];
  }
  // Neither side confirmed: nothing here may read as locked or disconnected.
  return [`Not locked: neither the relay nor your cloud host confirmed. ${exposed} Then try Lock again.`];
}

/** What a client shows for one operation (§18.3): never "Sent" before the host acknowledged it. */
export type OutboxStatus = 'sending' | 'queued' | 'sent' | 'dropped' | 'failed' | 'unknown';

export const SENDING_GRACE_MS = 5000;

export function outboxStatus(state: CloudClientState, sendId: string, now: number): OutboxStatus {
  const done = state.opsDone.find((d) => d.sendId === sendId);
  if (done) return done.outcome;
  const op = state.ops.find((o) => o.sendId === sendId);
  if (!op) return 'unknown';
  return now - (op.lastSentAt ?? op.queuedAt) < SENDING_GRACE_MS ? 'sending' : 'queued';
}

export const OUTBOX_TEXT: Record<OutboxStatus, string> = {
  sending: 'Sending…',
  queued: 'Queued until online',
  sent: 'Sent',
  dropped: 'Not sent',
  failed: 'Not applied',
  unknown: '',
};

/** The note for an approval that will never be sent (§18.3). */
export function droppedApprovalNote(queuedAt: number): string {
  const at = new Date(queuedAt);
  const hh = String(at.getHours()).padStart(2, '0');
  const mm = String(at.getMinutes()).padStart(2, '0');
  return `Your approval from ${hh}:${mm} didn’t reach your cloud host. Answer again.`;
}
