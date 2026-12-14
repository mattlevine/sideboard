/**
 * Reading the cloud host's ledger copy on the relay (docs/system/self-hosted-cloud.md §5.1).
 * The relay cannot verify the ledger; it reads just enough to keep the longer
 * copy, and the host's `applied` records.
 */

export const MAX_LEDGER_BYTES = 2 * 1024 * 1024;

/**
 * The host ledger's `applied` records (revocations and locks the host put in
 * force), read loosely: only the host's socket can write the ledger copy, and
 * these ids only ever keep an entry counting.
 */
export function appliedIds(blob: string | null): Set<string> {
  const out = new Set<string>();
  if (!blob) return out;
  try {
    const parsed = JSON.parse(blob) as { entries?: { kind?: unknown; data?: { ids?: unknown } }[] };
    for (const e of parsed.entries ?? []) {
      if (e?.kind === 'applied' && typeof e.data?.ids === 'string') for (const id of e.data.ids.split(',')) if (id) out.add(id);
    }
  } catch {
    // not a ledger
  }
  return out;
}

/** Parse just enough of a ledger blob to keep the longer copy. The relay cannot verify it. */
export function ledgerHead(blob: string): { seq: number; head: string } | null {
  if (blob.length > MAX_LEDGER_BYTES) return null;
  try {
    const parsed = JSON.parse(blob) as { v?: unknown; seq?: unknown; head?: unknown };
    if (parsed.v !== 1 || typeof parsed.seq !== 'number' || !Number.isSafeInteger(parsed.seq) || parsed.seq < 0) return null;
    if (typeof parsed.head !== 'string' || parsed.head.length > 100) return null;
    return { seq: parsed.seq, head: parsed.head };
  } catch {
    return null;
  }
}
