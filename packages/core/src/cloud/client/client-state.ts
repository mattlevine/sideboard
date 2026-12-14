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
