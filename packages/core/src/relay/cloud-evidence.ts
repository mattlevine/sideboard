import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { canonicalJson, utf8 } from '../cloud/encoding.js';
import { generateSigningKeyPair, LINE_PREFIX, verifyLine } from '../cloud/keys.js';
import type { RemoteSocket } from '../remote/hub.js';
import type { CloudEvidenceError, CloudRelayMessage } from './cloud-protocol.js';
import type { RelayCloudStore } from './cloud-store.js';

/**
 * `cloud_evidence` (docs/system/self-hosted-cloud.md §5.1, §19.1 R7): the
 * relay's log and ledger copies for a live or forgotten cloud host, read back
 * by the CLI before a recovery cutover. Two steps:
 *
 * 1. `cloud_evidence_challenge {deviceId}` → `{challenge, expiresAt}`: 32
 *    random bytes, single use, 60 s, kept against the requesting connection.
 * 2. `cloud_evidence {deviceId, challenge, keyId, sig}`: `sig` is Ed25519 by
 *    `keyId` over `"sideboard-cloud-evidence/v1\n" ‖ canonicalJson({deviceId,
 *    relayOrigin, accountId, challenge, keyId})`.
 *
 * The relay answers only for the same account (Mac credential or phone
 * session), an owner or enrolled key, a valid signature and a fresh challenge
 * from this connection. A device the caller's account cannot see is
 * `not-found`; a visible one with a bad key or signature is `forbidden`. Both
 * do the same work (one lookup, one signature check, a dummy key when the key
 * is not allowed) and answer no sooner than `EVIDENCE_ANSWER_MS`, so the two
 * take the same time. Every read is logged, never its contents.
 */

export const EVIDENCE_CHALLENGE_TTL_MS = 60_000;
/** Every `cloud_evidence` answer waits until this long after the request, so outcomes are timed alike. */
export const EVIDENCE_ANSWER_MS = 200;
/** Outstanding challenges per connection; the oldest goes first. */
const MAX_CHALLENGES_PER_SOCKET = 8;

export type EvidenceFields = { deviceId: string; relayOrigin: string; accountId: string; challenge: string; keyId: string };

/** The bytes a client signs (with `signLine(secret, LINE_PREFIX.evidence, …)`) and the relay verifies. */
export function evidenceSigningBytes(fields: EvidenceFields): Uint8Array {
  const { deviceId, relayOrigin, accountId, challenge, keyId } = fields;
  return utf8(canonicalJson({ deviceId, relayOrigin, accountId, challenge, keyId }));
}

/** `new URL(origin).origin`: scheme, host and non-default port, no path or trailing slash. */
export function normalizeRelayOrigin(origin: string): string {
  try {
    return new URL(origin).origin;
  } catch {
    return origin.trim().replace(/\/+$/, '');
  }
}

type Challenge = { socket: RemoteSocket; deviceId: string; expiresAt: number };

/** A real key nobody holds, so a refused key costs the same signature check as an allowed one. */
const DUMMY_KEY = generateSigningKeyPair().publicKey;

export class CloudEvidenceReads {
  private readonly challenges = new Map<string, Challenge>();
  private reads = 0;

  constructor(
    private readonly store: RelayCloudStore,
    private readonly opts: {
      relayOrigin: () => string;
      now: () => number;
      onLog?: (line: string) => void;
      answerMs?: number;
    },
  ) {}

  /** Step 1. Answered for any device id, so it reveals nothing about which exist. */
  challenge(socket: RemoteSocket, deviceId: string): CloudRelayMessage {
    const now = this.opts.now();
    const mine: string[] = [];
    for (const [key, row] of this.challenges) {
      if (row.expiresAt < now) this.challenges.delete(key);
      else if (row.socket === socket) mine.push(key);
    }
    while (mine.length >= MAX_CHALLENGES_PER_SOCKET) this.challenges.delete(mine.shift()!);
    const challenge = randomBytes(32).toString('base64url');
    const expiresAt = now + EVIDENCE_CHALLENGE_TTL_MS;
    this.challenges.set(challenge, { socket, deviceId, expiresAt });
    return { type: 'cloud_evidence_challenge', challenge, expiresAt };
  }

  /** Step 2. `accountId` is the account the connection authenticated as, or null. */
  async read(
    socket: RemoteSocket,
    msg: { deviceId: string; challenge: string; keyId: string; sig: string },
    accountId: string | null,
  ): Promise<CloudRelayMessage> {
    const started = performance.now();
    let reply: CloudRelayMessage;
    try {
      reply = this.decide(socket, msg, accountId);
    } catch (err) {
      this.opts.onLog?.(`cloud relay error: ${err instanceof Error ? err.message : String(err)}`);
      reply = { type: 'error', message: 'cloud relay error' };
    }
    const wait = (this.opts.answerMs ?? EVIDENCE_ANSWER_MS) - (performance.now() - started);
    if (wait > 0) await sleep(wait);
    return reply;
  }

  /** Drop a closed connection's challenges. */
  detach(socket: RemoteSocket): void {
    for (const [key, row] of this.challenges) if (row.socket === socket) this.challenges.delete(key);
  }

  private decide(
    socket: RemoteSocket,
    msg: { deviceId: string; challenge: string; keyId: string; sig: string },
    accountId: string | null,
  ): CloudRelayMessage {
    const now = this.opts.now();
    const issued = this.challenges.get(msg.challenge);
    // Single use: spent on any attempt from its own connection. Another connection cannot burn it.
    if (issued?.socket === socket) this.challenges.delete(msg.challenge);
    const fresh = issued?.socket === socket && issued.deviceId === msg.deviceId && issued.expiresAt >= now;
    // The same work on every path: one lookup and one signature check.
    const source = this.store.evidence(msg.deviceId, now);
    const visible = Boolean(source && accountId && source.accountId === accountId);
    const keys = source ? [source.ownerKey, ...source.enrolledKeys].filter((k): k is string => Boolean(k)) : [];
    const keyAllowed = keys.includes(msg.keyId);
    const bytes = evidenceSigningBytes({
      deviceId: msg.deviceId,
      relayOrigin: normalizeRelayOrigin(this.opts.relayOrigin()),
      accountId: source?.accountId ?? accountId ?? '',
      challenge: msg.challenge,
      keyId: msg.keyId,
    });
    const signed = verifyLine(keyAllowed ? msg.keyId : DUMMY_KEY, LINE_PREFIX.evidence, bytes, msg.sig) && keyAllowed;
    const error: CloudEvidenceError | null = !fresh ? 'challenge' : !visible ? 'not-found' : !signed ? 'forbidden' : null;
    this.reads += 1;
    if (error || !source) {
      this.opts.onLog?.(`cloud evidence read #${this.reads}: refused (${error ?? 'not-found'})`);
      return { type: 'cloud_evidence', error: error ?? 'not-found' };
    }
    this.opts.onLog?.(`cloud evidence read #${this.reads}: ${source.status} ${msg.deviceId}`);
    return {
      type: 'cloud_evidence',
      deviceId: msg.deviceId,
      status: source.status,
      log: source.log,
      ledger: source.ledger,
      ...(source.forgottenAt !== undefined ? { forgottenAt: source.forgottenAt } : {}),
    };
  }
}
