import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import type { RawData } from 'ws';

/**
 * The MCP edge (`edge/server.ts`) and a Mac's tunnel (`edge/tunnel-client.ts`)
 * share one outbound WebSocket. Every TLS connection the edge accepts for that
 * Mac's hostname is a stream on it. Frames are binary:
 *
 *   [type u8][stream id u32 BE][payload]
 *
 * OPEN (edge → Mac) starts a stream, its payload the client's address (for
 * the Mac's per-source limits; may be empty); the Mac answers OPENED, or CLOSE
 * when it cannot serve. DATA carries raw TLS bytes both ways (the edge never decrypts).
 * CLOSE ends a stream from either side. CREDENTIAL (Mac → edge, stream 0)
 * carries the Mac's renewed relay credential: the edge drops a tunnel whose
 * credential expires, so a signed-out or revoked Mac loses its public address
 * within one credential lifetime. WebSocket ping/pong is the keepalive.
 */
export const FRAME_OPEN = 1;
export const FRAME_OPENED = 2;
export const FRAME_DATA = 3;
export const FRAME_CLOSE = 4;
export const FRAME_CREDENTIAL = 5;

export type EdgeFrame = { type: number; stream: number; payload: Buffer };

export const EDGE_TUNNEL_PATH = '/tunnel';
/**
 * Keepalive both ways. A tunnel silent for two intervals plus slack is dead
 * (a Mac asleep with a half-open socket), so open connections through it fail
 * within ~15s instead of hanging until TCP gives up.
 */
export const EDGE_PING_MS = 5_000;
export const EDGE_DEAD_AFTER_MS = EDGE_PING_MS * 2 + 3_000;

export function encodeFrame(type: number, stream: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt8(type, 0);
  head.writeUInt32BE(stream >>> 0, 1);
  return payload.length ? Buffer.concat([head, payload]) : head;
}

export function decodeFrame(data: RawData | Buffer): EdgeFrame | null {
  const raw = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
  if (raw.length < 5) return null;
  const type = raw.readUInt8(0);
  if (type < FRAME_OPEN || type > FRAME_CREDENTIAL) return null;
  return { type, stream: raw.readUInt32BE(1), payload: raw.subarray(5) };
}

/**
 * What a credential is for. The edge sees only `tunnel` credentials and
 * accepts nothing else; the relay's ACME TXT route accepts only `dns` ones,
 * which go only to the Mac. So the edge can never publish a challenge record
 * and get a certificate for a Mac's name.
 */
export const EDGE_AUD = { tunnel: 'sideboard-mcp-edge', dns: 'sideboard-mcp-dns' } as const;
export type EdgeAudience = keyof typeof EDGE_AUD;

/**
 * Short-lived credential the relay signs (Ed25519) for one Mac's hostname and
 * one audience ({@link EDGE_AUD}). Format: `base64url(json).base64url(signature)`.
 */
export type EdgeCredentialClaims = {
  /** Full hostname, e.g. `m-abcdefghjkmn.mac.sideboard.build`. */
  host: string;
  deviceId: string;
  /** Unix ms. */
  exp: number;
  aud: (typeof EDGE_AUD)[EdgeAudience];
};

/**
 * Also the longest a tunnel lives without a renewed credential, so the longest
 * a Mac the relay no longer vouches for (signed out, forgotten) stays public.
 */
export const EDGE_CREDENTIAL_TTL_MS = 10 * 60 * 1000;

function asPrivateKey(key: string | KeyObject): KeyObject {
  return typeof key === 'string' ? createPrivateKey(key) : key;
}

function asPublicKey(key: string | KeyObject): KeyObject {
  return typeof key === 'string' ? createPublicKey(key) : key;
}

export function signEdgeCredential(privateKey: string | KeyObject, claims: Omit<EdgeCredentialClaims, 'aud'>, audience: EdgeAudience = 'tunnel'): string {
  const body = Buffer.from(JSON.stringify({ ...claims, aud: EDGE_AUD[audience] })).toString('base64url');
  const sig = sign(null, Buffer.from(body), asPrivateKey(privateKey)).toString('base64url');
  return `${body}.${sig}`;
}

/** Claims when the signature, the `audience`, and expiry hold; otherwise null. */
export function verifyEdgeCredential(
  publicKey: string | KeyObject,
  token: string,
  audience: EdgeAudience = 'tunnel',
  now = Date.now(),
): EdgeCredentialClaims | null {
  const [body, sig, extra] = token.trim().split('.');
  if (!body || !sig || extra !== undefined) return null;
  try {
    if (!verify(null, Buffer.from(body), asPublicKey(publicKey), Buffer.from(sig, 'base64url'))) return null;
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Partial<EdgeCredentialClaims>;
    if (claims.aud !== EDGE_AUD[audience] || typeof claims.host !== 'string' || typeof claims.deviceId !== 'string') return null;
    if (typeof claims.exp !== 'number' || claims.exp <= now) return null;
    return claims as EdgeCredentialClaims;
  } catch {
    return null;
  }
}

/** The token from an `Authorization: Bearer …` header, or ''. */
export function bearerToken(header: string | undefined): string {
  return /^Bearer\s+(\S+)/i.exec(header?.trim() ?? '')?.[1] ?? '';
}

/** A key from env: PEM as is, or base64 of the PEM (Fly secrets keep one line). */
export function pemFromEnv(raw: string): string {
  const v = raw.trim();
  return v.startsWith('-----BEGIN') ? v : Buffer.from(v, 'base64').toString('utf8');
}

/** Lowercased hostname that is `<one label>.<zone>`, or null. */
export function hostInZone(host: string, zone: string): string | null {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  const z = zone.trim().toLowerCase().replace(/^\./, '').replace(/\.$/, '');
  if (!h.endsWith(`.${z}`)) return null;
  const label = h.slice(0, -(z.length + 1));
  return /^m-[a-z2-7]{12}$/.test(label) ? h : null;
}
