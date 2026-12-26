import { chacha20poly1305 } from '@noble/ciphers/chacha';
import { x25519 } from '@noble/curves/ed25519';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha2';
import { b64urlBytes, canonicalJson, fromB64url, fromUtf8, toB64url, utf8 } from './encoding.js';
import { cloudRandomBytes, isPublicKey, ownerProof, SIGN_DOMAIN, signWith, verifySignature } from './keys.js';

/**
 * The E2E channel between a client (owner Mac, or an enrolled phone or Mac)
 * and the cloud host, carried by the relay (docs/system/self-hosted-cloud.md §2.3).
 *
 * - Fresh X25519 ephemeral keys on both sides for every session.
 * - The transcript covers both ephemeral keys, both nonces, the client's
 *   enrolled key and mode, the cloud host's identity key and its boot nonce.
 * - The host signs the transcript with its identity key. The client signs it
 *   with its enrolled key, and in owner mode adds an HMAC with the owner secret.
 * - Every sealed frame carries a strictly increasing counter, bound into the
 *   AEAD nonce and associated data. A replayed, dropped-then-reinserted or
 *   reordered frame fails, and the session closes.
 *
 * Frames on the relay are JSON text: `hello` and `ready` in the clear (the only
 * unauthenticated message the host reads is `hello`), then `box`.
 */

export const CLOUD_PROTOCOL = 'sideboard-cloud-e2e/v1';
const NONCE_BYTES = 32;
const MAX_FRAME_CHARS = 4 * 1024 * 1024;

export type ClientMode = 'enrolled' | 'owner';

/**
 * §19.1 R6: what each side speaks. Both travel in the clear but are covered
 * by the signed transcript, so a relay that strips or edits them breaks the
 * signature. A host adds `features` only when the hello carried `caps`, so an
 * older client's transcript (and its signature check) is unchanged.
 * Journal 2: a turn's entries carry the chat's Plan mode, and a `send` with
 * `planMode` is honoured by the workspaces this host builds.
 */
export type ClientCaps = { proto: number; ops: string[]; approvalKinds: string[]; logKinds: string[]; journal: number };
export type HostFeatures = { proto: number; journal: number; logKinds: string[]; connector: boolean };
/** `ClientCaps.journal` from here on: this app reads what a turn asks from the workspace's row, not the journal (§26.1). */
export const ASKS_FROM_ROWS = 2;
/** From here on it also reads card words sent beside the journal, and note words from the row. */
export const WORDS_BESIDE_JOURNAL = 3;
/** From here on an undelivered first message's words come from the row too (§25.7, C11). */
export const UNSENT_BESIDE_JOURNAL = 4;

export type Hello = { t: 'hello'; v: 1; client: string; mode: ClientMode; eph: string; nonce: string; caps?: ClientCaps };
export type Ready = { t: 'ready'; v: 1; host: string; boot: string; eph: string; nonce: string; sig: string; features?: HostFeatures };

const strings = (v: unknown): string[] | null => (Array.isArray(v) && v.length <= 64 && v.every((x) => typeof x === 'string' && x.length <= 64) ? (v as string[]) : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);

function parseCaps(raw: unknown): ClientCaps | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  const proto = int(c.proto);
  const journal = int(c.journal);
  const ops = strings(c.ops);
  const approvalKinds = strings(c.approvalKinds);
  const logKinds = strings(c.logKinds);
  if (proto === null || journal === null || !ops || !approvalKinds || !logKinds) return null;
  return { proto, ops, approvalKinds, logKinds, journal };
}

function parseFeatures(raw: unknown): HostFeatures | null {
  if (!raw || typeof raw !== 'object') return null;
  const f = raw as Record<string, unknown>;
  const proto = int(f.proto);
  const journal = int(f.journal);
  const logKinds = strings(f.logKinds);
  if (proto === null || journal === null || !logKinds || typeof f.connector !== 'boolean') return null;
  return { proto, journal, logKinds, connector: f.connector };
}
type Box = { t: 'box'; n: number; c: string };

export type AppMessage = Record<string, unknown> & { type: string };

function parseFrame(raw: string): Record<string, unknown> | null {
  if (typeof raw !== 'string' || raw.length > MAX_FRAME_CHARS) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function parseHello(raw: string): Hello | null {
  const f = parseFrame(raw);
  if (!f || f.t !== 'hello' || f.v !== 1) return null;
  if (!isPublicKey(f.client) || (f.mode !== 'enrolled' && f.mode !== 'owner')) return null;
  if (!b64urlBytes(f.eph, 32) || !b64urlBytes(f.nonce, NONCE_BYTES)) return null;
  const caps = f.caps === undefined ? null : parseCaps(f.caps);
  if (f.caps !== undefined && !caps) return null;
  return { t: 'hello', v: 1, client: f.client, mode: f.mode, eph: f.eph as string, nonce: f.nonce as string, ...(caps ? { caps } : {}) };
}

function parseReady(raw: string): Ready | null {
  const f = parseFrame(raw);
  if (!f || f.t !== 'ready' || f.v !== 1 || !isPublicKey(f.host)) return null;
  if (!b64urlBytes(f.boot, 32) || !b64urlBytes(f.eph, 32) || !b64urlBytes(f.nonce, NONCE_BYTES)) return null;
  if (typeof f.sig !== 'string') return null;
  const features = f.features === undefined ? null : parseFeatures(f.features);
  if (f.features !== undefined && !features) return null;
  return { t: 'ready', v: 1, host: f.host, boot: f.boot as string, eph: f.eph as string, nonce: f.nonce as string, sig: f.sig, ...(features ? { features } : {}) };
}

/** SHA-256 of the canonical transcript both sides sign. */
export function transcriptHash(hello: Hello, ready: Omit<Ready, 'sig' | 't' | 'v'>): Uint8Array {
  return sha256(
    utf8(
      canonicalJson({
        proto: CLOUD_PROTOCOL,
        client: hello.client,
        mode: hello.mode,
        clientEph: hello.eph,
        clientNonce: hello.nonce,
        host: ready.host,
        boot: ready.boot,
        hostEph: ready.eph,
        hostNonce: ready.nonce,
        ...(hello.caps ? { caps: hello.caps } : {}),
        ...(ready.features ? { features: ready.features } : {}),
      }),
    ),
  );
}

type Keys = { c2h: Uint8Array; h2c: Uint8Array };

function deriveKeys(ephSecret: Uint8Array, peerEph: string, th: Uint8Array): Keys | null {
  let shared: Uint8Array;
  try {
    shared = x25519.getSharedSecret(ephSecret, fromB64url(peerEph));
  } catch {
    return null;
  }
  // An all-zero shared secret means a low-order peer key.
  if (shared.every((b) => b === 0)) return null;
  const okm = hkdf(sha256, shared, th, utf8(`${CLOUD_PROTOCOL}/keys`), 64);
  return { c2h: okm.slice(0, 32), h2c: okm.slice(32, 64) };
}

function nonceFor(direction: 1 | 2, counter: number): Uint8Array {
  const nonce = new Uint8Array(12);
  nonce[0] = direction;
  const view = new DataView(nonce.buffer);
  view.setUint32(4, Math.floor(counter / 0x100000000));
  view.setUint32(8, counter >>> 0);
  return nonce;
}

/**
 * Sealing state shared by both ends. `open` refuses anything but the next
 * counter; the caller closes the session on any refusal.
 */
class Sealer {
  private sendCounter = 0;
  private recvCounter = 0;
  constructor(
    private readonly keys: Keys,
    private readonly role: 'client' | 'host',
  ) {}

  seal(message: object): string {
    const direction = this.role === 'client' ? 1 : 2;
    const key = direction === 1 ? this.keys.c2h : this.keys.h2c;
    const n = this.sendCounter++;
    const aad = utf8(`${CLOUD_PROTOCOL}/box/${direction}/${n}`);
    const sealed = chacha20poly1305(key, nonceFor(direction, n), aad).encrypt(utf8(JSON.stringify(message)));
    const box: Box = { t: 'box', n, c: toB64url(sealed) };
    return JSON.stringify(box);
  }

  open(raw: string): AppMessage | null {
    const f = parseFrame(raw);
    if (!f || f.t !== 'box' || typeof f.c !== 'string' || f.n !== this.recvCounter) return null;
    const direction = this.role === 'client' ? 2 : 1;
    const key = direction === 1 ? this.keys.c2h : this.keys.h2c;
    const n = this.recvCounter;
    let plain: Uint8Array;
    try {
      const aad = utf8(`${CLOUD_PROTOCOL}/box/${direction}/${n}`);
      plain = chacha20poly1305(key, nonceFor(direction, n), aad).decrypt(fromB64url(f.c));
    } catch {
      return null;
    }
    this.recvCounter += 1;
    const msg = parseFrame(fromUtf8(plain));
    return msg && typeof msg.type === 'string' ? (msg as AppMessage) : null;
  }
}

export type ClientSessionOptions = {
  /** The client's enrolled (or, for a first approval, new) Ed25519 key pair. */
  clientSecretKey: string;
  clientPublicKey: string;
  mode: ClientMode;
  /** Owner mode only: the one-time owner secret from `deploy`. */
  ownerSecret?: string;
  /**
   * Decides whether to trust the host key the relay delivered. Enrolled
   * clients compare with their pinned key. The deploying Mac compares with the
   * key `deploy` read through Fly exec (§2.3).
   */
  acceptHostKey: (hostKey: string) => boolean;
  /** §19.1 R6. Omitted only by tests that play an older client. */
  caps?: ClientCaps;
};

export type ClientStep =
  | { kind: 'send'; frame: string }
  | { kind: 'refused-host-key'; hostKey: string }
  | { kind: 'open'; hostKey: string; boot: string; features: HostFeatures | null }
  | { kind: 'app'; message: AppMessage }
  | { kind: 'close'; reason: string };

/** Client end. Call {@link start}, send its frame, then feed every relay frame to {@link receive}. */
export class CloudClientSession {
  private ephSecret: Uint8Array | null = null;
  private hello: Hello | null = null;
  private sealer: Sealer | null = null;
  private th: Uint8Array | null = null;
  hostKey: string | null = null;
  boot: string | null = null;
  closed = false;

  constructor(private readonly opts: ClientSessionOptions) {}

  start(): string {
    this.ephSecret = cloudRandomBytes(32);
    this.hello = {
      t: 'hello',
      v: 1,
      client: this.opts.clientPublicKey,
      mode: this.opts.mode,
      eph: toB64url(x25519.getPublicKey(this.ephSecret)),
      nonce: toB64url(cloudRandomBytes(NONCE_BYTES)),
      ...(this.opts.caps ? { caps: this.opts.caps } : {}),
    };
    return JSON.stringify(this.hello);
  }

  /** Transcript hash of this session, once the host's `ready` checked out. */
  get transcript(): Uint8Array | null {
    return this.th;
  }

  receive(raw: string, authExtra: Record<string, unknown> = {}): ClientStep[] {
    if (this.closed) return [];
    if (!this.sealer) {
      const ready = parseReady(raw);
      if (!ready || !this.hello || !this.ephSecret) return this.fail('expected the cloud host handshake');
      if (!this.opts.acceptHostKey(ready.host)) {
        this.closed = true;
        return [{ kind: 'refused-host-key', hostKey: ready.host }];
      }
      const th = transcriptHash(this.hello, ready);
      if (!verifySignature(ready.host, SIGN_DOMAIN.hostHandshake, th, ready.sig)) {
        return this.fail('the cloud host signature did not verify');
      }
      const keys = deriveKeys(this.ephSecret, ready.eph, th);
      if (!keys) return this.fail('key agreement failed');
      this.ephSecret = null;
      this.sealer = new Sealer(keys, 'client');
      this.th = th;
      this.hostKey = ready.host;
      this.boot = ready.boot;
      const auth = {
        ...authExtra,
        type: 'auth',
        sig: signWith(this.opts.clientSecretKey, SIGN_DOMAIN.clientHandshake, th),
        ...(this.opts.mode === 'owner' && this.opts.ownerSecret ? { proof: ownerProof(this.opts.ownerSecret, th) } : {}),
      };
      return [
        { kind: 'open', hostKey: ready.host, boot: ready.boot, features: ready.features ?? null },
        { kind: 'send', frame: this.sealer.seal(auth) },
      ];
    }
    const message = this.sealer.open(raw);
    if (!message) return this.fail('a frame was out of order, replayed or forged');
    return [{ kind: 'app', message }];
  }

  seal(message: object): string {
    if (!this.sealer || this.closed) throw new Error('the cloud session is not open');
    return this.sealer.seal(message);
  }

  private fail(reason: string): ClientStep[] {
    this.closed = true;
    return [{ kind: 'close', reason }];
  }
}

export type HostAuth = {
  client: string;
  mode: ClientMode;
  /** The transcript hash, for owner-proof and attestation checks. */
  transcript: Uint8Array;
  message: AppMessage;
};

export type HostStep =
  | { kind: 'send'; frame: string }
  | { kind: 'auth'; auth: HostAuth }
  | { kind: 'app'; message: AppMessage }
  | { kind: 'close'; reason: string };

/** Host end. One per relay channel. */
export class CloudHostSession {
  private sealer: Sealer | null = null;
  private hello: Hello | null = null;
  private th: Uint8Array | null = null;
  private authed = false;
  closed = false;

  constructor(
    private readonly identitySecretKey: string,
    private readonly identityPublicKey: string,
    private readonly bootNonce: string,
    /** §19.1 R6: what this host speaks, sent only to a client whose hello carried `caps`. */
    private readonly features?: HostFeatures,
  ) {}

  /** The client's capabilities, or null for a client that sent none (an older release). */
  get caps(): ClientCaps | null {
    return this.hello?.caps ?? null;
  }

  get client(): string | null {
    return this.authed ? (this.hello?.client ?? null) : null;
  }

  get mode(): ClientMode | null {
    return this.hello?.mode ?? null;
  }

  /** Mark the auth accepted (the host checked enrollment or the owner proof). */
  accept(): void {
    this.authed = true;
  }

  receive(raw: string): HostStep[] {
    if (this.closed) return [];
    if (!this.hello) {
      const hello = parseHello(raw);
      if (!hello) return this.fail('expected a client hello');
      const ephSecret = cloudRandomBytes(32);
      const readyBody = {
        host: this.identityPublicKey,
        boot: this.bootNonce,
        eph: toB64url(x25519.getPublicKey(ephSecret)),
        nonce: toB64url(cloudRandomBytes(NONCE_BYTES)),
        ...(hello.caps && this.features ? { features: this.features } : {}),
      };
      const th = transcriptHash(hello, readyBody);
      const keys = deriveKeys(ephSecret, hello.eph, th);
      if (!keys) return this.fail('key agreement failed');
      this.hello = hello;
      this.th = th;
      this.sealer = new Sealer(keys, 'host');
      const ready: Ready = { t: 'ready', v: 1, ...readyBody, sig: signWith(this.identitySecretKey, SIGN_DOMAIN.hostHandshake, th) };
      return [{ kind: 'send', frame: JSON.stringify(ready) }];
    }
    const message = this.sealer!.open(raw);
    if (!message) return this.fail('a frame was out of order, replayed or forged');
    if (!this.authed) {
      if (message.type !== 'auth' || !verifySignature(this.hello.client, SIGN_DOMAIN.clientHandshake, this.th!, String(message.sig ?? ''))) {
        return this.fail('client signature did not verify');
      }
      return [{ kind: 'auth', auth: { client: this.hello.client, mode: this.hello.mode, transcript: this.th!, message } }];
    }
    return [{ kind: 'app', message }];
  }

  seal(message: object): string {
    if (!this.sealer || this.closed) throw new Error('the cloud session is not open');
    return this.sealer.seal(message);
  }

  private fail(reason: string): HostStep[] {
    this.closed = true;
    return [{ kind: 'close', reason }];
  }
}
