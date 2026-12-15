import { sha256 } from '@noble/hashes/sha2';

/**
 * Byte and JSON helpers for the cloud stack's signed records. Pure, so the
 * phone app (React Native) can import them as well as Node.
 */

export function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function fromUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function toB64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

const B64URL_RE = /^[A-Za-z0-9_-]*$/;

/** Decode base64url. Throws on anything that is not strict base64url. */
export function fromB64url(text: string): Uint8Array {
  if (typeof text !== 'string' || !B64URL_RE.test(text) || text.length % 4 === 1) {
    throw new Error('not base64url');
  }
  const padded = text.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** base64url that decodes to exactly `length` bytes, or null. */
export function b64urlBytes(text: unknown, length: number): Uint8Array | null {
  if (typeof text !== 'string') return null;
  try {
    const bytes = fromB64url(text);
    return bytes.length === length ? bytes : null;
  } catch {
    return null;
  }
}

export function sha256B64url(bytes: Uint8Array): string {
  return toB64url(sha256(bytes));
}

export function sha256Hex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of sha256(bytes)) out += byte.toString(16).padStart(2, '0');
  return out;
}

/**
 * Deterministic JSON: object keys sorted at every level, no whitespace.
 * Only plain JSON values. `undefined` members are dropped (as JSON.stringify
 * does), and non-finite numbers are refused so a signature never covers a
 * value that would not round-trip.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    // §19.1: canonical JSON carries integers only, so every holder (JS or not) hashes the same bytes.
    if (!Number.isSafeInteger(value)) throw new Error('canonical JSON refuses non-integer numbers');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((key) => obj[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(',')}}`;
  }
  throw new Error(`canonical JSON refuses ${typeof value}`);
}

/** Constant-time comparison of two byte arrays (length leaks, content does not). */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}
