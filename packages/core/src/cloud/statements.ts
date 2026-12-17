import { canonicalJson, utf8 } from './encoding.js';
import { SIGN_DOMAIN, signWith, verifySignature } from './keys.js';

/**
 * Signed statements between the cloud host and clients
 * (docs/system/self-hosted-cloud.md §2.7).
 *
 * - `log-ack`: the host merged a log state; "Revoked on your cloud host" is
 *   shown only with one that names the revoke entry.
 * - `lock-confirm`: the host-confirmed lock, covering the log state with the
 *   `lock` entry. Shown apart from the relay's disconnect, never merged with it.
 * - An attestation: a client signs the host's boot nonce and the hash of its
 *   merged log; that is the only way a host leaves hold.
 */

export type LogAck = {
  kind: 'log-ack';
  host: string;
  boot: string;
  logHash: string;
  ids: string[];
  time: number;
};

export type LockConfirm = {
  kind: 'lock-confirm';
  host: string;
  boot: string;
  logHash: string;
  lockIds: string[];
  machinesStopped: number;
  vaultDeleted: boolean;
  upstreamRevocations: number;
  /** S3b (§17.5): "tunnel closed, grants revoked", host-confirmed. Absent from hosts before S3b. */
  connector?: { grantsRevoked: number; tunnelClosed: boolean };
  answering: false;
  time: number;
  /** `sprites`: the stack's Sprites credentials end only on the Mac, with its Fly login (§21.22a). */
  macHalf?: 'sprites';
};

export type HostStatementBody = LogAck | LockConfirm;
export type HostStatement<T extends HostStatementBody = HostStatementBody> = T & { sig: string };

export function signHostStatement<T extends HostStatementBody>(identitySecretKey: string, body: T): HostStatement<T> {
  return { ...body, sig: signWith(identitySecretKey, SIGN_DOMAIN.hostStatement, utf8(canonicalJson(body))) };
}

export function verifyHostStatement(hostKey: string, raw: unknown): HostStatement | null {
  if (!raw || typeof raw !== 'object') return null;
  const { sig, ...body } = raw as Record<string, unknown>;
  if (typeof sig !== 'string' || body.host !== hostKey) return null;
  if (body.kind !== 'log-ack' && body.kind !== 'lock-confirm') return null;
  try {
    return verifySignature(hostKey, SIGN_DOMAIN.hostStatement, utf8(canonicalJson(body)), sig)
      ? (raw as HostStatement)
      : null;
  } catch {
    return null;
  }
}

export type Attestation = { host: string; boot: string; logHash: string; ledgerSeq: number; ledgerHead: string };

export function signAttestation(clientSecretKey: string, body: Attestation): string {
  return signWith(clientSecretKey, SIGN_DOMAIN.attest, utf8(canonicalJson(body)));
}

export function verifyAttestation(clientKey: string, body: Attestation, sig: unknown): boolean {
  return typeof sig === 'string' && verifySignature(clientKey, SIGN_DOMAIN.attest, utf8(canonicalJson(body)), sig);
}
