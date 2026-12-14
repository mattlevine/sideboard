import { canonicalJson, sha256B64url, utf8 } from './encoding.js';
import { SIGN_DOMAIN, signWith, verifySignature } from './keys.js';

/**
 * The host ledger (docs/system/self-hosted-cloud.md §2.7): written only by the
 * cloud host, each entry signed by its identity key and chained to the one
 * before. It holds the state no device signs. In S1 that is the owner binding
 * (provisional, then final) and the bootstrap keys the host has held. Later
 * slices add spent approval nonces, metered time, tainted volumes and
 * machine inventory.
 *
 * Copies live on the relay and, as a head, on every client. A host restored
 * from a snapshot takes the longest valid chain it can get; two chains that
 * diverge keep it in hold.
 */

export type LedgerKind = 'bootstrap-key' | 'owner-provisional' | 'owner-final' | 'lock';

export type LedgerEntry = {
  seq: number;
  prev: string;
  time: number;
  kind: LedgerKind;
  data: Record<string, string | number | boolean>;
  hash: string;
  sig: string;
};

export type Ledger = { v: 1; seq: number; head: string; entries: LedgerEntry[] };

export const GENESIS = 'genesis';

export function emptyLedger(): Ledger {
  return { v: 1, seq: 0, head: GENESIS, entries: [] };
}

function hashBody(body: Omit<LedgerEntry, 'hash' | 'sig'>): string {
  return sha256B64url(utf8(canonicalJson(body)));
}

export function appendLedger(
  ledger: Ledger,
  identitySecretKey: string,
  kind: LedgerKind,
  data: LedgerEntry['data'],
  time: number,
): Ledger {
  const body = { seq: ledger.seq + 1, prev: ledger.head, time, kind, data };
  const hash = hashBody(body);
  const entry: LedgerEntry = { ...body, hash, sig: signWith(identitySecretKey, SIGN_DOMAIN.ledger, utf8(hash)) };
  return { v: 1, seq: entry.seq, head: hash, entries: [...ledger.entries, entry] };
}

/** Null when the chain is broken, forged, or not signed by `identityKey`. */
export function verifyLedger(raw: unknown, identityKey: string): Ledger | null {
  if (!raw || typeof raw !== 'object') return null;
  const l = raw as Partial<Ledger>;
  if (l.v !== 1 || !Array.isArray(l.entries)) return null;
  let prev = GENESIS;
  let seq = 0;
  const entries: LedgerEntry[] = [];
  for (const e of l.entries as LedgerEntry[]) {
    if (!e || typeof e !== 'object' || e.seq !== seq + 1 || e.prev !== prev) return null;
    if (typeof e.kind !== 'string' || !e.data || typeof e.data !== 'object' || typeof e.time !== 'number') return null;
    const hash = hashBody({ seq: e.seq, prev: e.prev, time: e.time, kind: e.kind, data: e.data });
    if (hash !== e.hash || !verifySignature(identityKey, SIGN_DOMAIN.ledger, utf8(hash), e.sig)) return null;
    entries.push(e);
    prev = hash;
    seq = e.seq;
  }
  if (l.seq !== seq || l.head !== prev) return null;
  return { v: 1, seq, head: prev, entries };
}

export function parseLedgerBlob(blob: string | null, identityKey: string): Ledger | null {
  if (!blob) return null;
  try {
    return verifyLedger(JSON.parse(blob), identityKey);
  } catch {
    return null;
  }
}

/** Does `ledger` contain the entry `{ seq, head }` (a client's remembered head)? */
export function ledgerHasHead(ledger: Ledger, head: { seq: number; head: string }): boolean {
  if (head.seq === 0) return head.head === GENESIS;
  return ledger.entries[head.seq - 1]?.hash === head.head;
}

/**
 * Longest valid chain. `'diverged'` when neither is a prefix of the other:
 * the host stays in hold and raises Needs you.
 */
export function mergeLedgers(a: Ledger, b: Ledger): Ledger | 'diverged' {
  const [long, short] = a.seq >= b.seq ? [a, b] : [b, a];
  if (!ledgerHasHead(long, { seq: short.seq, head: short.head })) return 'diverged';
  return long;
}

export function ledgerFind(ledger: Ledger, kind: LedgerKind): LedgerEntry[] {
  return ledger.entries.filter((e) => e.kind === kind);
}
