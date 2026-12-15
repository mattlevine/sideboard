import { canonicalJson, sha256B64url, utf8 } from './encoding.js';

/**
 * The operation envelope's fingerprint (docs/system/self-hosted-cloud.md
 * §19.1 R2): `fp = H(canonicalJson({kind, target, principal, payload}))`,
 * computed at send time and never stored on the client (a push's payload
 * holds values). Shared by the client library and the host; no Node APIs.
 */
export function opFingerprint(op: { kind: string; target: string; principal: string; payload: unknown }): string {
  return sha256B64url(utf8(canonicalJson({ kind: op.kind, target: op.target, principal: op.principal, payload: op.payload })));
}

/** Receipts outlive the client's 7-day retry window by an hour, so every retry it can make reaches one. */
export const RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000;

/** A journal entry (§19.1 R1), as the host writes it and a client checks it. */
export type JournalEntry = {
  gen: string;
  seq: number;
  id: string;
  kind: string;
  at: number;
  body: Record<string, unknown>;
  prevHash: string;
  hash: string;
};

/** `hash = H(canonicalJson({gen, seq, id, kind, at, body, prevHash}))`. */
export function journalHash(e: Omit<JournalEntry, 'hash'>): string {
  return sha256B64url(utf8(canonicalJson({ gen: e.gen, seq: e.seq, id: e.id, kind: e.kind, at: e.at, body: e.body, prevHash: e.prevHash })));
}
