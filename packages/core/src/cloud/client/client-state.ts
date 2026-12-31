import type { CloudDigestFact, CloudRow } from '../workspace-rows.js';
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

/** A card the cloud host raised (§18.2 `ask`), and how it ended (`ask-resolved`). */
export type HostCard = {
  askId: string;
  kind: string;
  boot: string | null;
  fields: Record<string, unknown>;
  /** Shown beside the signed fields (S3 `mcp-write`: "Allow `<tool>` on `<server>`?" and the arguments); never signed. */
  display?: { title: string; detail?: string; origin?: 'workspace'; consent?: { codes: string[]; redirectHost: string; verification: 'cimd' | 'dcr'; clientName: string; scopes: string[]; projectNames: string[] } };
  seq: number;
  resolvedBy: string | null;
  decision?: string;
};

/** A reference to one secret version in the device's protected store: never the value, nor a hash of it (§18.3, T12k). */
export type SecretRef = { itemId: string; localRevision: string; scope: string };

/**
 * One state-changing operation (§19.1 R2). `transmitted` is set and saved
 * before the operation is written to a session, so a crash can only
 * over-report it. A push holds references, rebuilt from the protected store
 * at send time.
 */
export type OutboxOp = {
  op: {
    opId: string;
    kind: string;
    target: string;
    principal: string;
    payload: Record<string, unknown>;
    createdAt: number;
  };
  transmitted: boolean;
  /**
   * Only whoever asked sends it: a reconnect's replay leaves it. The phone's
   * create, which may go only while the Mac is off (§25.7).
   */
  byCaller?: true;
  firstSentAt: number | null;
  lastSentAt: number | null;
  attempts: number;
  /** The cloud host identity the operation was made for. */
  hostIdentity: string;
  /** Why it is still queued after it was last sent. */
  why?: string;
};

/** What a device shows for an operation (§18.3). */
export type OpView = 'sending' | 'queued' | 'applied' | 'refused' | 'not-delivered' | 'unknown' | 'stale' | 'answer-again' | 'resolved';

export type OpDone = { opId: string; at: number; attempts: number; view: OpView; note: string | null; outcome?: Record<string, unknown> };

export type AuditPoint = { seq: number; hash: string };

/** A chain break or a corrupt host entry: the copy is never rewritten, and the device is restricted until the person decides. */
export type AuditBreak = {
  reason: 'shorter' | 'diverged' | 'corrupt';
  at: number | null;
  /** `corrupt`: every affected `seq` the host or this client found. */
  seqs?: number[];
  clientHead: AuditPoint | null;
  hostHead: AuditPoint | null;
  time: number;
  /** The signed "Continue anyway", kept until the host's checkpoint arrives, so a retry sends the same signature. */
  ack?: unknown;
};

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
  /** The current audit copy segment: entries after `auditRoot` (a checkpoint after "Continue anyway"), or from the start. */
  audit: AuditEntry[];
  auditRoot: AuditPoint | null;
  /** The newest verified position: the last entry, or the end of a gap. */
  auditTip: AuditPoint | null;
  /** When this device last pulled the copy up to the host's newest entry (this device's clock). Absent: never, or not recorded. */
  auditSyncedAt?: number;
  /** The identity key of the cloud host the copy was last pulled from. A replacement host has another. */
  auditHost?: string;
  /** Verified history whose bodies the host rotated away (§19.1 R1 `audit-gap`). */
  auditGaps: { fromSeq: number; toSeq: number }[];
  auditBreak: AuditBreak | null;
  /** Earlier copies moved aside after "Continue anyway": read-only evidence, never rewritten. */
  auditEvidence: { host: string; at: number; root: AuditPoint | null; copy: AuditEntry[]; gaps: { fromSeq: number; toSeq: number }[]; brk: AuditBreak; ack: unknown }[];
  /** Entries not yet stored on the relay. */
  outbox: LogEntry[];
  /** Entry ids the relay acknowledged. */
  relayAcked: string[];
  /** Entry ids the cloud host acknowledged with a signed statement. */
  hostAcked: string[];
  /** This device's own record: key mismatches, refusals, lock results. */
  localAudit: ClientAuditRow[];
  /** The last journal entry applied (§19.1 R1). */
  cursor: { gen: string; seq: number; hash: string } | null;
  cards: HostCard[];
  /** S2: cloud workspace rows from the journal (workspace-rows.ts), saved with the cursor. */
  rows?: Record<string, CloudRow>;
  /** S2: facts for the Mac's Lead not yet handed to its digest, by source event id (§17.3). */
  digestQueue?: CloudDigestFact[];
  /** Source ids already queued, so a page applied twice is not reported twice (bounded). */
  digestSeen?: string[];
  /** Operations not yet answered by the host (§19.1 R2). */
  ops: OutboxOp[];
  /** The latest outcomes, newest last (at most 100). */
  opsDone: OpDone[];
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
    auditRoot: null,
    auditTip: null,
    auditGaps: [],
    auditBreak: null,
    auditEvidence: [],
    outbox: [],
    relayAcked: [],
    hostAcked: [],
    localAudit: [],
    cursor: null,
    cards: [],
    rows: {},
    digestQueue: [],
    digestSeen: [],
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

/** One revoked secret's kills on the cloud host: workspaces still to answer, and ones stopped because they did not (§6.3). */
export type KillCount = { waiting: number; stopped: number };

/** What a Revoke result adds about workspaces; empty when every one answered. Null: the host could not be asked. */
export function revokeKillsText(kills: KillCount | null): string {
  if (!kills) return 'Could not check whether every workspace stopped its agents.';
  const of = (n: number) => `${n} workspace${n === 1 ? '' : 's'}`;
  return [
    ...(kills.stopped ? [`${of(kills.stopped)} stopped because ${kills.stopped === 1 ? 'it' : 'they'} didn’t answer.`] : []),
    ...(kills.waiting ? [`${of(kills.waiting)} ${kills.waiting === 1 ? 'has' : 'have'} not answered and ${kills.waiting === 1 ? 'is' : 'are'} not stopped yet. Your cloud host keeps trying.`] : []),
  ].join(' ');
}

/** The two Lock results, shown separately and never as one "locked" (§2.7). */
export type LockResult = {
  relayDisconnect: boolean;
  hostConfirmed: boolean;
  elapsedMs: number;
  /** The host confirmed a Sprites stack: its Sprites credentials end on the Mac (§21.22a). */
  macHalf?: 'sprites';
  /** S3b (§17.5): when the assistant address's last edge credential runs out (relay); null: none live; absent: unknown. */
  edgeReachableUntil?: number | null;
  /** S3b: the host-signed connector result in `lock-confirm`, when the host confirmed. */
  connector?: { grantsRevoked: number; tunnelClosed: boolean } | null;
};

/** Shown with a Lock from a device without the Fly login (the phone): the Mac ends the Sprites credentials. */
export const SPRITES_MAC_HALF_TEXT = 'Sprites tokens end when your Mac next connects.';

export function lockResultText(result: LockResult): string[] {
  return [...lockCoreText(result), ...(result.macHalf === 'sprites' ? [SPRITES_MAC_HALF_TEXT] : []), ...assistantAddressText(result)];
}

/**
 * The third result, the assistant address (§17.5), never merged with the other two: closed only on
 * the host's signed word; otherwise how long the edge may still route to it (its credential's expiry).
 */
function assistantAddressText(result: LockResult): string[] {
  if (result.connector === undefined && result.edgeReachableUntil === undefined) return [];
  const revoked = result.connector?.grantsRevoked ?? 0;
  // No address was live and nothing was revoked: Assistants were not in use, so there is nothing to say.
  if (result.edgeReachableUntil === null && revoked === 0) return [];
  if (result.connector?.tunnelClosed) return [`Assistant address closed, confirmed by your cloud host${revoked ? `; ${revoked} assistant ${revoked === 1 ? 'grant' : 'grants'} revoked` : ''}.`];
  const until = result.edgeReachableUntil;
  const when = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (typeof until === 'number') return [`Your assistant address can stay reachable until ${when(until)}, when its edge credential runs out.`];
  if (until === null) return ['Your assistant address has no live edge credential.'];
  return ['Your assistant address can stay reachable for up to 10 minutes, until its edge credential runs out.'];
}

function lockCoreText(result: LockResult): string[] {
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

export const OP_RETRY_MS = 7 * 24 * 60 * 60 * 1000;
export const SENDING_GRACE_MS = 5000;

/** The view of one operation, for this device's current host identity. */
export function outboxStatus(state: CloudClientState, opId: string, now: number, currentHost?: string | null): OpView | 'none' {
  const done = state.opsDone.find((d) => d.opId === opId);
  if (done) return done.view;
  const item = state.ops.find((o) => o.op.opId === opId);
  if (!item) return 'none';
  if (currentHost && item.hostIdentity !== currentHost) return item.transmitted ? 'unknown' : 'not-delivered';
  if (now - item.op.createdAt >= OP_RETRY_MS) return 'unknown';
  return now - (item.lastSentAt ?? item.op.createdAt) < SENDING_GRACE_MS ? 'sending' : 'queued';
}

export const OUTBOX_TEXT: Record<OpView, string> = {
  sending: 'Sending…',
  queued: 'Queued until online',
  applied: 'Done',
  refused: 'Not applied',
  'not-delivered': 'Not delivered: your cloud host was replaced',
  unknown: 'Unknown: check',
  stale: 'Changed since you approved; approve again',
  'answer-again': 'Your answer didn’t reach your cloud host. Answer again.',
  resolved: 'Already answered',
};

export const AUDIT_BREAK_TEXT = 'Your cloud host’s audit history doesn’t match your copy. It was rolled back or rewritten.';
