import { ed25519 } from '@noble/curves/ed25519';
import { hkdf } from '@noble/hashes/hkdf';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha2';
import { b64urlBytes, concatBytes, equalBytes, fromB64url, toB64url, utf8 } from './encoding.js';

/**
 * Keys for the self-hosted cloud stack (docs/system/self-hosted-cloud.md §2.3).
 *
 * - The cloud host's identity key and every client's enrolled key are Ed25519.
 * - Every signature carries a domain tag, so a signature made for one record
 *   kind can never be replayed as another.
 * - Public keys travel as base64url of the 32 raw bytes.
 */

export const PUBLIC_KEY_BYTES = 32;
export const SECRET_KEY_BYTES = 32;
export const SIGNATURE_BYTES = 64;

export type SigningKeyPair = { secretKey: string; publicKey: string };

/** Domain tags. A new record kind gets a new tag; never reuse one. */
export const SIGN_DOMAIN = {
  log: 'sideboard-cloud/v1/log',
  ownerBound: 'sideboard-cloud/v1/owner-bound',
  ledger: 'sideboard-cloud/v1/ledger',
  hostHandshake: 'sideboard-cloud/v1/handshake/host',
  clientHandshake: 'sideboard-cloud/v1/handshake/client',
  attest: 'sideboard-cloud/v1/attest',
  hostStatement: 'sideboard-cloud/v1/host-statement',
  /** A workspace machine's lease, verified by its root watchdog (§2.4). */
  lease: 'sideboard-cloud/v1/lease',
} as const;

export type SignDomain = (typeof SIGN_DOMAIN)[keyof typeof SIGN_DOMAIN];

let randomSource: (length: number) => Uint8Array = defaultRandom;

function defaultRandom(length: number): Uint8Array {
  const api = globalThis.crypto;
  if (!api?.getRandomValues) throw new Error('cloud keys need a CSPRNG');
  const out = new Uint8Array(length);
  api.getRandomValues(out);
  return out;
}

/** React Native passes expo-crypto here. Node and browsers use global crypto. */
export function setCloudRandom(fn: (length: number) => Uint8Array): void {
  randomSource = fn;
}

export function cloudRandomBytes(length: number): Uint8Array {
  const out = randomSource(length);
  if (out.length !== length) throw new Error('CSPRNG returned the wrong length');
  return out;
}

export function generateSigningKeyPair(): SigningKeyPair {
  const secret = cloudRandomBytes(SECRET_KEY_BYTES);
  return { secretKey: toB64url(secret), publicKey: toB64url(ed25519.getPublicKey(secret)) };
}

export function publicKeyFor(secretKey: string): string {
  return toB64url(ed25519.getPublicKey(fromB64url(secretKey)));
}

export function isPublicKey(value: unknown): value is string {
  return b64urlBytes(value, PUBLIC_KEY_BYTES) !== null;
}

function tagged(domain: SignDomain, message: Uint8Array): Uint8Array {
  return concatBytes([utf8(domain), new Uint8Array([0]), message]);
}

export function signWith(secretKey: string, domain: SignDomain, message: Uint8Array): string {
  return toB64url(ed25519.sign(tagged(domain, message), fromB64url(secretKey)));
}

/**
 * §19.1's framing for records a person or device signs outside the log:
 * `"<prefix>\n" ‖ message` (approvals use `sideboard-approval/v1`, relay
 * evidence `sideboard-cloud-evidence/v1`). Each prefix names one record kind.
 */
export const LINE_PREFIX = {
  approval: 'sideboard-approval/v1',
  evidence: 'sideboard-cloud-evidence/v1',
  /** A message a device leaves for the owner Mac (queued-wire.ts). */
  queued: 'sideboard-cloud-queued/v1',
  /** A phone asking the relay for its cloud host's pushes (cloud-protocol.ts). */
  push: 'sideboard-cloud-push/v1',
  /** The owner Mac approving an automation's cloud runs, and each file set under it (automation/grant.ts). */
  automation: 'sideboard-cloud-automation/v1',
  /** A device approving or undoing a responder action on an alert (automation/alert-wire.ts). */
  alertAct: 'sideboard-cloud-alert-act/v1',
} as const;
export type LinePrefix = (typeof LINE_PREFIX)[keyof typeof LINE_PREFIX];

export function signLine(secretKey: string, prefix: LinePrefix, message: Uint8Array): string {
  return toB64url(ed25519.sign(concatBytes([utf8(`${prefix}\n`), message]), fromB64url(secretKey)));
}

/** False for any malformed key or signature, never throws. */
export function verifyLine(publicKey: string, prefix: LinePrefix, message: Uint8Array, signature: string): boolean {
  const pub = b64urlBytes(publicKey, PUBLIC_KEY_BYTES);
  const sig = b64urlBytes(signature, SIGNATURE_BYTES);
  if (!pub || !sig) return false;
  try {
    return ed25519.verify(sig, concatBytes([utf8(`${prefix}\n`), message]), pub, { zip215: false });
  } catch {
    return false;
  }
}

/** False for any malformed key or signature, never throws. */
export function verifySignature(publicKey: string, domain: SignDomain, message: Uint8Array, signature: string): boolean {
  const pub = b64urlBytes(publicKey, PUBLIC_KEY_BYTES);
  const sig = b64urlBytes(signature, SIGNATURE_BYTES);
  if (!pub || !sig) return false;
  try {
    return ed25519.verify(sig, tagged(domain, message), pub, { zip215: false });
  } catch {
    return false;
  }
}

const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * The 16-character pairing code for a cloud host identity key: the first 80
 * bits of SHA-256 over the raw key, in Crockford base32, as four groups.
 * Informational only (§2.3); the gate is the byte-for-byte key comparison.
 */
export function pairingCode(publicKey: string): string {
  const raw = b64urlBytes(publicKey, PUBLIC_KEY_BYTES);
  if (!raw) throw new Error('not a cloud identity key');
  const digest = sha256(raw);
  let bits = 0;
  let acc = 0;
  let out = '';
  for (const byte of digest) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < 16) {
      bits -= 5;
      out += CODE_ALPHABET[(acc >> bits) & 31];
    }
    acc &= (1 << bits) - 1;
    if (out.length >= 16) break;
  }
  return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}`;
}

/** Owner secrets are 32 random bytes, base64url. Made on the deploying Mac only. */
export function generateOwnerSecret(): string {
  return toB64url(cloudRandomBytes(32));
}

/**
 * The bootstrap signing key derived from the one-time owner secret. Its public
 * half is not secret: the cloud host keeps it on its volume so that, even after
 * the owner secret is unset or the volume is restored, it can check that an
 * `owner-bound` entry was made by someone who held that secret.
 */
export function bootstrapKeyPair(ownerSecret: string): SigningKeyPair {
  const seed = hkdf(sha256, fromB64url(ownerSecret), utf8('sideboard-cloud/v1/bootstrap/salt'), utf8('bootstrap-key'), 32);
  return { secretKey: toB64url(seed), publicKey: toB64url(ed25519.getPublicKey(seed)) };
}

/** HMAC over a handshake transcript, proving knowledge of the owner secret (§2.3). */
export function ownerProof(ownerSecret: string, transcriptHash: Uint8Array): string {
  const key = hkdf(sha256, fromB64url(ownerSecret), utf8('sideboard-cloud/v1/owner-proof/salt'), utf8('owner-proof'), 32);
  return toB64url(hmac(sha256, key, transcriptHash));
}

export function checkOwnerProof(ownerSecret: string, transcriptHash: Uint8Array, proof: unknown): boolean {
  const given = b64urlBytes(proof, 32);
  if (!given) return false;
  return equalBytes(fromB64url(ownerProof(ownerSecret, transcriptHash)), given);
}
