import { canonicalJson, sha256B64url, utf8 } from './encoding.js';

/**
 * The cloud host's audit log (docs/system/self-hosted-cloud.md §2.7):
 * append-only, hash-chained JSONL on the host's volume. It records names,
 * ids and outcomes, never a secret value. Clients pull new entries whenever
 * they connect and keep a copy, so an edited or truncated entry on the host
 * shows as a break while the client's copy keeps the original.
 */

export type AuditEntry = {
  seq: number;
  prev: string;
  time: number;
  event: string;
  data: Record<string, string | number | boolean | null | string[]>;
  hash: string;
};

export const AUDIT_GENESIS = 'audit-genesis';

function hashOf(entry: Omit<AuditEntry, 'hash'>): string {
  return sha256B64url(utf8(canonicalJson({ seq: entry.seq, prev: entry.prev, time: entry.time, event: entry.event, data: entry.data })));
}

export function nextAuditEntry(last: Pick<AuditEntry, 'seq' | 'hash'> | null, event: string, data: AuditEntry['data'], time: number): AuditEntry {
  const body = { seq: (last?.seq ?? 0) + 1, prev: last?.hash ?? AUDIT_GENESIS, time, event, data };
  return { ...body, hash: hashOf(body) };
}

/** Index of the first entry that does not chain, or -1 when the whole list holds. */
export function auditBreakIndex(entries: ReadonlyArray<AuditEntry>, start: { seq: number; hash: string } | null = null): number {
  let prev = start?.hash ?? AUDIT_GENESIS;
  let seq = start?.seq ?? 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (!e || e.seq !== seq + 1 || e.prev !== prev || hashOf(e) !== e.hash) return i;
    prev = e.hash;
    seq = e.seq;
  }
  return -1;
}

export function parseAuditJsonl(text: string): AuditEntry[] {
  const out: AuditEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as AuditEntry);
    } catch {
      // A torn last line after a crash; the chain check reports it.
      out.push({ seq: -1, prev: '', time: 0, event: 'unparseable', data: {}, hash: '' });
    }
  }
  return out;
}

export type AuditPullResult =
  | { ok: true; copy: AuditEntry[]; added: number }
  | { ok: false; copy: AuditEntry[]; breakAt: number; reason: string };

/**
 * Merge entries the host sent (`fromSeq` onward) into a client's copy. The
 * copy is never rewritten: entries the client already holds must match
 * byte for byte, and new ones must chain from its last entry.
 */
export function mergeAuditCopy(copy: ReadonlyArray<AuditEntry>, incoming: ReadonlyArray<AuditEntry>): AuditPullResult {
  const kept = [...copy];
  for (const entry of incoming) {
    const have = kept[entry.seq - 1];
    if (have) {
      if (have.hash !== entry.hash || hashOf(entry) !== entry.hash) {
        return { ok: false, copy: kept, breakAt: entry.seq, reason: 'the host changed an entry this device already holds' };
      }
      continue;
    }
    const last = kept[kept.length - 1] ?? null;
    if (auditBreakIndex([entry], last ? { seq: last.seq, hash: last.hash } : null) !== -1) {
      return { ok: false, copy: kept, breakAt: entry.seq, reason: 'the host log does not chain from this device copy' };
    }
    kept.push(entry);
  }
  return { ok: true, copy: kept, added: kept.length - copy.length };
}
