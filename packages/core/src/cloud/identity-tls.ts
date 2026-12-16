import { createPrivateKey, sign as edSign, X509Certificate, type KeyObject } from 'node:crypto';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import WebSocket, { createWebSocketStream } from 'ws';
import { fromB64url, toB64url } from './encoding.js';
import { publicKeyFor } from './keys.js';

/**
 * TLS on 8791 with the cloud host's identity key as the server key
 * (docs/system/self-hosted-cloud.md §2.4). The certificate is self-signed by
 * that Ed25519 key; nothing checks its name or dates. What a workspace checks
 * is the key: TLS 1.3's CertificateVerify proves the server holds the private
 * half, and the public half must equal the key pinned at create time (the
 * Machines API `files`). A workspace sends no byte of its own (no machine
 * token, bearer or audit event) before that check passes.
 */

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function derLength(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

const seq = (...c: Buffer[]) => tlv(0x30, ...c);
const ED25519_ALG = seq(Buffer.from([0x06, 0x03, 0x2b, 0x65, 0x70]));

function ed25519PrivateKey(secretKey: string): KeyObject {
  return createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(fromB64url(secretKey))]), format: 'der', type: 'pkcs8' });
}

/** A self-signed X.509 certificate whose key is the identity key. Its name and validity are fixed and never checked. */
export function identityCertificate(secretKey: string): { cert: string; key: string } {
  const publicKey = Buffer.from(fromB64url(publicKeyFor(secretKey)));
  const name = seq(tlv(0x31, seq(Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]), tlv(0x0c, Buffer.from('sideboard-cloud-host')))));
  const validity = seq(tlv(0x18, Buffer.from('20250101000000Z')), tlv(0x18, Buffer.from('99991231235959Z')));
  const spki = Buffer.concat([ED25519_SPKI_PREFIX, publicKey]);
  const tbs = seq(tlv(0xa0, tlv(0x02, Buffer.from([2]))), tlv(0x02, Buffer.from([1])), ED25519_ALG, name, validity, name, spki);
  const privateKey = ed25519PrivateKey(secretKey);
  const signature = edSign(null, tbs, privateKey);
  const der = seq(tbs, ED25519_ALG, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const pem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;
  return { cert: pem, key: privateKey.export({ format: 'pem', type: 'pkcs8' }) as string };
}

/** The raw Ed25519 key (base64url) of a peer certificate, or null for any other kind of key. */
export function peerIdentityKey(socket: tls.TLSSocket): string | null {
  const cert = socket.getPeerX509Certificate?.();
  if (!(cert instanceof X509Certificate) || cert.publicKey.asymmetricKeyType !== 'ed25519') return null;
  const der = cert.publicKey.export({ format: 'der', type: 'spki' });
  return der.length === 44 ? toB64url(der.subarray(12)) : null;
}

export class PinMismatchError extends Error {
  constructor(readonly presented: string | null) {
    super('cloud host key mismatch: not sending anything');
  }
}

/**
 * The outer hop of the Sprites transport (§21.4): a WebSocket to the cloud
 * host's public route, as a byte stream. It carries **no credential**: Fly's
 * edge and the Sprite's TLS-terminating egress proxy both see this request.
 * Everything that authenticates runs inside, in the pinned TLS.
 */
export function openOuterStream(url: string, timeoutMs: number, address?: string): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    // `address`: the route's address, resolved by root at boot; inside a Sprite the agent's stub never answers that name (§21.5).
    // Node's default autoSelectFamily asks with `all: true` and wants a list; answering one address there gave "Invalid IP address: undefined" (measured in phase 3).
    const family = address?.includes(':') ? 6 : 4;
    const lookup = address
      ? (_h: string, o: { all?: boolean } | undefined, cb: (e: null, a: string | { address: string; family: number }[], f?: number) => void) => (o?.all ? cb(null, [{ address, family }]) : cb(null, address, family))
      : undefined;
    const ws = new WebSocket(url, { perMessageDeflate: false, handshakeTimeout: timeoutMs, maxPayload: 1024 * 1024, ...(lookup ? { lookup: lookup as never } : {}) });
    ws.once('open', () => resolve(createWebSocketStream(ws)));
    ws.once('unexpected-response', (_req, res) => {
      ws.terminate();
      reject(new Error(`cloud host route refused the upgrade (${res.statusCode})`));
    });
    ws.once('error', reject);
  });
}

/**
 * Open TLS 1.3 to the cloud host and check the pin before returning. The
 * socket is returned only when the server's key equals `pin`; otherwise it is
 * destroyed and nothing was written on it but the ClientHello.
 *
 * Sprites (§21.3, §21.4): `outerUrl` runs that same TLS inside the public
 * route's WebSocket, and `clientSecretKey` (the boot's Ed25519 key) is
 * presented as the client certificate, which the router binds tokens to.
 */
export async function connectPinned(opts: {
  host: string;
  port: number;
  pin: string;
  timeoutMs?: number;
  onMismatch?: (presented: string | null) => void;
  outerUrl?: string;
  outerAddress?: string;
  clientSecretKey?: string;
}): Promise<tls.TLSSocket> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const outer = opts.outerUrl ? await openOuterStream(opts.outerUrl, timeoutMs, opts.outerAddress) : null;
  const client = opts.clientSecretKey ? identityCertificate(opts.clientSecretKey) : null;
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      ...(outer ? { socket: outer } : { host: opts.host, port: opts.port }),
      // The pin replaces the CA check: the certificate is self-signed on purpose.
      rejectUnauthorized: false,
      minVersion: 'TLSv1.3',
      ALPNProtocols: ['http/1.1'],
      servername: '',
      ...(client ? { cert: client.cert, key: client.key } : {}),
    });
    const timer = setTimeout(() => {
      socket.destroy();
      outer?.destroy();
      reject(new Error('cloud host did not answer'));
    }, timeoutMs);
    socket.once('secureConnect', () => {
      clearTimeout(timer);
      const presented = peerIdentityKey(socket);
      if (presented !== opts.pin) {
        socket.destroy();
        outer?.destroy();
        opts.onMismatch?.(presented);
        reject(new PinMismatchError(presented));
        return;
      }
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      outer?.destroy();
      reject(err);
    });
  });
}
