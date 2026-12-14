import { appendFileSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson, utf8 } from '../encoding.js';

/**
 * The cloud host's event journal (docs/system/self-hosted-cloud.md §18.2,
 * §19.1 R1): one append-only feed with a strictly increasing `seq` for this
 * host identity. Clients keep a cursor (the last `seq` they applied) and catch
 * up from it at the start of every session, inside the E2E channel.
 *
 * S1 writes what S1 has:
 * - `log`: ids of revocation-log entries the host merged (pointers; `sync` carries the entries);
 * - `audit`: an audit entry itself (names and outcomes only, never a value);
 * - `ask` / `ask-resolved`: the stack's own cards (in S1, "Approve your cloud host");
 * - `owner`: ownership changes (the binding).
 * S2 adds workspace events; S3b connector grants.
 *
 * Retention: 14 days or 50,000 entries, whichever keeps more. The low-water
 * mark is the oldest `seq` still held; a cursor below it gets `snapshot-required`.
 */

export type JournalKind = 'log' | 'audit' | 'ask' | 'ask-resolved' | 'owner';

export type JournalEntry = {
  seq: number;
  time: number;
  kind: JournalKind;
  data: Record<string, unknown>;
};

export const JOURNAL_KEEP_ENTRIES = 50_000;
export const JOURNAL_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
/** §18.6: a catch-up frame holds at most 500 entries or 256 KB. */
export const JOURNAL_PAGE_ENTRIES = 500;
export const JOURNAL_PAGE_BYTES = 256 * 1024;

const FILE = 'journal.jsonl';
/** The low-water mark and each client's acknowledged `seq`. */
const META = 'journal-meta.json';

export type JournalPage = { entries: JournalEntry[]; to: number };
type Acks = Record<string, { seq: number; time: number }>;

export class HostJournal {
  private entries: JournalEntry[];
  private acks: Acks = {};
  /** Highest `seq` dropped by retention; kept so `seq` never repeats, even with every entry trimmed. */
  private trimmedTo = 0;

  constructor(
    private readonly dir: string,
    private readonly now: () => number,
  ) {
    this.entries = HostJournal.read(join(dir, FILE));
    if (existsSync(join(dir, META))) {
      const meta = JSON.parse(readFileSync(join(dir, META), 'utf8')) as { trimmedTo?: number; acks?: Acks };
      this.trimmedTo = typeof meta.trimmedTo === 'number' ? meta.trimmedTo : 0;
      this.acks = meta.acks ?? {};
    }
  }

  private saveMeta(): void {
    writeFileSync(join(this.dir, META), `${JSON.stringify({ trimmedTo: this.trimmedTo, acks: this.acks })}\n`, { mode: 0o600 });
  }

  private static read(path: string): JournalEntry[] {
    if (!existsSync(path)) return [];
    const out: JournalEntry[] = [];
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as JournalEntry;
        // A torn last line after a crash is skipped; seq stays strictly increasing.
        if (typeof e.seq === 'number' && (out.length === 0 || e.seq > out[out.length - 1]!.seq)) out.push(e);
      } catch {
        // skip
      }
    }
    return out;
  }

  /** The newest `seq` (0 when empty). */
  get head(): number {
    return this.entries[this.entries.length - 1]?.seq ?? this.low - 1;
  }

  /** The oldest `seq` still held. A client whose cursor is below `low - 1` needs a snapshot. */
  get low(): number {
    return this.entries[0]?.seq ?? this.trimmedTo + 1;
  }

  append(kind: JournalKind, data: Record<string, unknown>): JournalEntry {
    const entry: JournalEntry = { seq: this.head + 1, time: this.now(), kind, data };
    this.entries.push(entry);
    appendFileSync(join(this.dir, FILE), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    if (this.entries.length > JOURNAL_KEEP_ENTRIES) this.trim();
    return entry;
  }

  /** Drop entries past both limits (older than 14 days and beyond the newest 50,000). */
  private trim(): void {
    const cutoff = this.now() - JOURNAL_KEEP_MS;
    let drop = 0;
    while (this.entries.length - drop > JOURNAL_KEEP_ENTRIES && this.entries[drop]!.time < cutoff) drop++;
    if (drop > 0) this.truncateBefore(this.entries[drop]!.seq);
  }

  /** Move the low-water mark to `seq` (retention, and the tests for the snapshot path). */
  truncateBefore(seq: number): void {
    const kept = this.entries.filter((e) => e.seq >= seq);
    this.trimmedTo = Math.max(this.trimmedTo, seq - 1);
    this.entries = kept;
    this.saveMeta();
    const path = join(this.dir, FILE);
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, kept.map((e) => `${JSON.stringify(e)}\n`).join(''), { mode: 0o600 });
    const fd = openSync(tmp, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  }

  /** True when entries after `cursor` are all still held. */
  covers(cursor: number): boolean {
    return cursor >= this.low - 1 && cursor <= this.head;
  }

  /** The page after `cursor`: at most 500 entries and 256 KB (one entry always fits, whatever its size). */
  page(cursor: number): JournalPage {
    const out: JournalEntry[] = [];
    let bytes = 0;
    for (const e of this.entries) {
      if (e.seq <= cursor) continue;
      const size = utf8(canonicalJson(e)).length;
      if (out.length > 0 && (out.length >= JOURNAL_PAGE_ENTRIES || bytes + size > JOURNAL_PAGE_BYTES)) break;
      out.push(e);
      bytes += size;
    }
    return { entries: out, to: out[out.length - 1]?.seq ?? cursor };
  }

  /** Open cards: `ask` entries with no `ask-resolved` for the same card. */
  openAsks(): JournalEntry[] {
    const resolved = new Set(this.entries.filter((e) => e.kind === 'ask-resolved').map((e) => e.data.card));
    return this.entries.filter((e) => e.kind === 'ask' && !resolved.has(e.data.card));
  }

  /** Each client's last acknowledged `seq`: for status only ("last synced"); it never trims the journal. */
  ack(client: string, seq: number): void {
    this.acks[client] = { seq, time: this.now() };
    this.saveMeta();
  }

  acked(): Record<string, { seq: number; time: number }> {
    return { ...this.acks };
  }
}
