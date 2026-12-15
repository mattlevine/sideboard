import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { canonicalJson, utf8 } from '../cloud/encoding.js';
import { generateSigningKeyPair, LINE_PREFIX, verifyLine } from '../cloud/keys.js';
import type { RemoteSocket } from '../remote/hub.js';
import type { CloudEvidenceCredential, CloudEvidenceError, CloudRelayMessage } from './cloud-protocol.js';
import type { RelayCloudStore } from './cloud-store.js';

/**
 * `cloud_evidence` (docs/system/self-hosted-cloud.md §5.1, §19.1 R7): the
 * relay's log and ledger copies for a live or forgotten cloud host, read back
 * by the CLI before a recovery cutover. It needs no attachment: after
 * `forget()` there is no device row to attach to. Two steps, on one connection:
 *
 * 1. `cloud_evidence_challenge {deviceId, credential: {accountToken} |
 *    {sessionTokens}}` → `{challenge, accountId, expiresAt}`. The relay
 *    authenticates the credential itself (as `cloud_attach` does, with no
 *    device required) and returns the caller's own `accountId`. It binds
 *    `{challenge, deviceId, accountId, credential}` to this connection: 32
 *    random bytes, single use, 60 s. A credential that does not authenticate
 *    gets `{error: "forbidden"}`. Neither reply depends on `deviceId`.
 * 2. `cloud_evidence {deviceId, challenge, keyId, sig}`: `sig` is Ed25519 by
 *    `keyId` over `"sideboard-cloud-evidence/v1\n" ‖ canonicalJson({deviceId,
 *    relayOrigin, accountId, challenge, keyId})`, with step 1's `accountId`.
 *
 * The relay answers only when the bound credential still authenticates as the
 * bound account (checked again here, so a sign-out or a revoked phone session
 * between the steps is `forbidden`), that account is the device's, the key is
 * the owner or an enrolled key, the signature verifies over that account, and
 * the challenge is fresh and this connection's. A device the caller's account
 * cannot see is `not-found`; a revoked credential, a bad key or signature is
 * `forbidden`. Every path does the same work (one credential check, one
 * lookup, one signature check, a dummy key when the key is not allowed) and
 * answers no sooner than `EVIDENCE_ANSWER_MS`, so `not-found` and `forbidden`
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

/** A challenge and what step 1 bound to it. */
type Challenge = { socket: RemoteSocket; deviceId: string; accountId: string; credential: CloudEvidenceCredential; expiresAt: number };

/** Exactly one of `accountToken` or `sessionTokens`, as the spec's `{accountToken} | {sessionTokens}`. */
function oneCredential(c: CloudEvidenceCredential): CloudEvidenceCredential | null {
  if (c.accountToken && !c.sessionTokens?.length) return { accountToken: c.accountToken };
  if (!c.accountToken && c.sessionTokens?.length) return { sessionTokens: [...c.sessionTokens] };
  return null;
}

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

  /**
   * Step 1. Authenticates the credential directly; no attachment or live
   * device. Either reply is the same for every device id, so it reveals
   * nothing about which exist. Returns the caller's account, or null when refused.
   */
  challenge(socket: RemoteSocket, deviceId: string, sent: CloudEvidenceCredential): { reply: CloudRelayMessage; accountId: string | null } {
    const now = this.opts.now();
    const credential = oneCredential(sent);
    const accountId = credential ? this.store.accountFor(credential) : null;
    if (!credential || !accountId) return { reply: { type: 'cloud_evidence_challenge', error: 'forbidden' }, accountId: null };
    const mine: string[] = [];
    for (const [key, row] of this.challenges) {
      if (row.expiresAt < now) this.challenges.delete(key);
      else if (row.socket === socket) mine.push(key);
    }
    while (mine.length >= MAX_CHALLENGES_PER_SOCKET) this.challenges.delete(mine.shift()!);
    const challenge = randomBytes(32).toString('base64url');
    const expiresAt = now + EVIDENCE_CHALLENGE_TTL_MS;
    this.challenges.set(challenge, { socket, deviceId, accountId, credential, expiresAt });
    return { reply: { type: 'cloud_evidence_challenge', challenge, accountId, expiresAt }, accountId };
  }

  /** Step 2. Authorized only by what step 1 bound to the challenge on this connection. */
  async read(socket: RemoteSocket, msg: { deviceId: string; challenge: string; keyId: string; sig: string }): Promise<CloudRelayMessage> {
    const started = performance.now();
    let reply: CloudRelayMessage;
    try {
      reply = this.decide(socket, msg);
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

  private decide(socket: RemoteSocket, msg: { deviceId: string; challenge: string; keyId: string; sig: string }): CloudRelayMessage {
    const now = this.opts.now();
    const found = this.challenges.get(msg.challenge);
    const issued = found?.socket === socket ? found : undefined;
    // Single use: spent on any attempt from its own connection. Another connection cannot burn it.
    if (issued) this.challenges.delete(msg.challenge);
    const fresh = Boolean(issued && issued.deviceId === msg.deviceId && issued.expiresAt >= now);
    const accountId = issued?.accountId ?? '';
    // The same work on every path: one credential check, one lookup and one signature check.
    // The bound credential must still name the bound account: a sign-out or revoked session in between is refused.
    const stillValid = Boolean(issued) && this.store.accountFor(issued?.credential ?? {}) === accountId;
    const source = this.store.evidence(msg.deviceId, now);
    const visible = Boolean(source && accountId && source.accountId === accountId);
    const keys = source ? [source.ownerKey, ...source.enrolledKeys].filter((k): k is string => Boolean(k)) : [];
    const keyAllowed = keys.includes(msg.keyId);
    const bytes = evidenceSigningBytes({
      deviceId: msg.deviceId,
      relayOrigin: normalizeRelayOrigin(this.opts.relayOrigin()),
      accountId,
      challenge: msg.challenge,
      keyId: msg.keyId,
    });
    const signed = verifyLine(keyAllowed ? msg.keyId : DUMMY_KEY, LINE_PREFIX.evidence, bytes, msg.sig) && keyAllowed;
    const error: CloudEvidenceError | null = !fresh ? 'challenge' : !stillValid ? 'forbidden' : !visible ? 'not-found' : !signed ? 'forbidden' : null;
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
