import { appendFileSync, closeSync, ftruncateSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson, toB64url, utf8 } from '../encoding.js';
import { journalHash, type JournalEntry } from '../op-envelope.js';
import { cloudRandomBytes } from '../keys.js';

/**
 * The cloud host's event journal (docs/system/self-hosted-cloud.md §18.2,
 * §19.1 R1): one append-only, hash-chained feed.
 *
 * - `gen`: 128 random bits, drawn when the journal is created. A new host
 *   identity always means a new journal, so a new generation.
 * - `seq` ≥ 1 within `gen`; `id` = `host:<gen>:<seq>` (S2's workspace entries
 *   bring their own source ids).
 * - `hash = H(canonicalJson({gen, seq, id, kind, at, body, prevHash}))`, with
 *   `prevHash` "" for the first entry of a generation.
 *
 * A client's cursor is `(gen, seq, hash)`. The host continues only from an
 * entry it holds with that exact hash, or from the entry just before the
 * oldest retained one when the hash equals that entry's `prevHash`. A volume
 * restored to an earlier point that has since written different entries
 * therefore never serves a stale cursor.
 *
 * S1 kinds: `owner`, `ask`, `ask-resolved` (the stack's own cards), and
 * pointers: `log` (entry ids) and `audit` (the audit seq). The revocation log
 * and the audit chain never depend on the journal.
 *
 * Retention: 14 days or 50,000 entries, whichever keeps more.
 */

export type JournalKind = 'owner' | 'ask' | 'ask-resolved' | 'log' | 'audit' | 'row' | 'turn' | 'send' | 'pr' | 'plan' | 'archived' | 'machine';

export type { JournalEntry } from '../op-envelope.js';

export type Cursor = { gen: string; seq: number; hash: string };

export const JOURNAL_KEEP_ENTRIES = 50_000;
export const JOURNAL_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
/** §18.7: a catch-up or snapshot frame holds at most 500 items or 256 KB. */
export const PAGE_ITEMS = 500;
export const PAGE_BYTES = 256 * 1024;

const FILE = 'journal.jsonl';
const META = 'journal-meta.json';

type Acks = Record<string, { seq: number; time: number }>;
type Meta = { gen: string; head: Cursor | null; acks: Acks; sources?: Record<string, Record<string, number>> };

export { journalHash };

/** Split items into pages of at most 500 items and 256 KB (one item always fits, whatever its size). */
export function pageItems<T>(items: readonly T[]): T[][] {
  const pages: T[][] = [];
  let page: T[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = utf8(canonicalJson(item)).length;
    if (page.length > 0 && (page.length >= PAGE_ITEMS || bytes + size > PAGE_BYTES)) {
      pages.push(page);
      page = [];
      bytes = 0;
    }
    page.push(item);
    bytes += size;
  }
  if (page.length > 0) pages.push(page);
  return pages;
}

export type ResumeCheck = { ok: true; after: number } | { ok: false; reason: 'unknown-gen' | 'hash-mismatch' | 'below-retention' | 'first-sync' };

/**
 * `<workspace>:<wgen>:<seq>`, split on its last two colons. Structural only:
 * whether the workspace part is a valid id is checked where events come in
 * (host-workspaces.ts); the journal records every source id it holds, so it
 * never takes one twice.
 */
export function parseSourceId(id: string): { workspace: string; wgen: string; seq: number } | null {
  const last = id.lastIndexOf(':');
  const mid = last > 0 ? id.lastIndexOf(':', last - 1) : -1;
  if (mid <= 0) return null;
  const seqText = id.slice(last + 1);
  if (!/^[1-9][0-9]*$/.test(seqText) || !Number.isSafeInteger(Number(seqText))) return null;
  const wgen = id.slice(mid + 1, last);
  return wgen ? { workspace: id.slice(0, mid), wgen, seq: Number(seqText) } : null;
}

export class HostJournal {
  private entries: JournalEntry[];
  private meta: Meta;

  constructor(
    private readonly dir: string,
    private readonly now: () => number,
  ) {
    this.entries = HostJournal.read(join(dir, FILE));
    const saved = existsSync(join(dir, META)) ? (JSON.parse(readFileSync(join(dir, META), 'utf8')) as Partial<Meta>) : null;
    const gen = this.entries[0]?.gen ?? saved?.gen ?? toB64url(cloudRandomBytes(16));
    // The head survives a retention that dropped every entry, so `seq` never repeats in a generation.
    const last = this.entries[this.entries.length - 1];
    const head = last ? { gen, seq: last.seq, hash: last.hash } : (saved?.head ?? null);
    this.meta = { gen, head, acks: saved?.acks ?? {}, ...(saved?.sources ? { sources: saved.sources } : {}) };
    if (!saved) this.saveMeta();
  }

  /**
   * The readable journal. A torn last line after a crash, or anything that
   * does not chain, ends it, and the file is cut back to that point, so the
   * next append follows the last good entry instead of the garbage (without
   * the cut, every boot would roll back to the torn point and reuse its seqs).
   */
  private static read(path: string): JournalEntry[] {
    if (!existsSync(path)) return [];
    const text = readFileSync(path, 'utf8');
    const out: JournalEntry[] = [];
    let good = 0;
    let at = 0;
    for (const line of text.split('\n')) {
      const end = at + line.length + 1;
      if (end > text.length && line !== '') break; // unterminated: a write the crash stopped
      if (line.trim()) {
        try {
          const e = JSON.parse(line) as JournalEntry;
          const prev = out[out.length - 1];
          if (e.hash !== journalHash(e) || (prev && (e.seq !== prev.seq + 1 || e.prevHash !== prev.hash || e.gen !== prev.gen))) break;
          out.push(e);
        } catch {
          break;
        }
      }
      good = Math.min(end, text.length);
      at = end;
    }
    if (Buffer.byteLength(text.slice(0, good)) < Buffer.byteLength(text)) cutJournal(path, Buffer.byteLength(text.slice(0, good)));
    return out;
  }

  /** Set when the host stops: a stopped host writes nothing (host-store.ts `close`). */
  private closed = false;

  close(): void {
    this.closed = true;
  }

  private saveMeta(): void {
    if (this.closed) return;
    writeFileSync(join(this.dir, META), `${JSON.stringify(this.meta)}\n`, { mode: 0o600 });
  }

  get gen(): string {
    return this.meta.gen;
  }

  /** The newest entry, or null in a journal that never had one. */
  get head(): Cursor | null {
    return this.meta.head;
  }

  /** The oldest retained entry. */
  get oldest(): JournalEntry | null {
    return this.entries[0] ?? null;
  }

  /** Every append happens here, synchronously: this is the append lock a snapshot is taken under. */
  append(kind: JournalKind, body: Record<string, unknown>, sourceId?: string): JournalEntry {
    const prev = this.meta.head;
    const seq = (prev?.seq ?? 0) + 1;
    const draft = { gen: this.meta.gen, seq, id: sourceId ?? `host:${this.meta.gen}:${seq}`, kind, at: this.now(), body, prevHash: prev?.hash ?? '' };
    const entry: JournalEntry = { ...draft, hash: journalHash(draft) };
    // Not fsynced: a journal the crash shortened is recoverable (a torn tail is cut at load, and a
    // client whose cursor is past the head takes a snapshot); the audit files are the durable record.
    if (!this.closed) appendFileSync(join(this.dir, FILE), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    this.entries.push(entry);
    this.meta.head = { gen: entry.gen, seq: entry.seq, hash: entry.hash };
    // Every source id journaled is recorded, whatever its workspace part looks like: an id the
    // head did not record would look new on every replay and be journaled again (a loop).
    const src = sourceId ? parseSourceId(sourceId) : null;
    if (src) {
      const ws = (this.meta.sources ??= {})[src.workspace] ??= {};
      ws[src.wgen] = Math.max(ws[src.wgen] ?? 0, src.seq);
    }
    this.saveMeta();
    if (this.entries.length > JOURNAL_KEEP_ENTRIES) this.trim();
    return entry;
  }

  private trim(): void {
    const cutoff = this.now() - JOURNAL_KEEP_MS;
    let drop = 0;
    while (this.entries.length - drop > JOURNAL_KEEP_ENTRIES && this.entries[drop]!.at < cutoff) drop++;
    if (drop > 0) this.dropBefore(this.entries[drop]!.seq);
  }

  /** Drop entries below `seq` (retention; tests move the boundary directly). */
  dropBefore(seq: number): void {
    this.entries = this.entries.filter((e) => e.seq >= seq);
    if (this.closed) return;
    const path = join(this.dir, FILE);
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, this.entries.map((e) => `${JSON.stringify(e)}\n`).join(''), { mode: 0o600 });
    const fd = openSync(tmp, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  }

  /** R1's resume rule. */
  check(cursor: Cursor | null): ResumeCheck {
    if (!cursor) return { ok: false, reason: 'first-sync' };
    if (cursor.gen !== this.meta.gen) return { ok: false, reason: 'unknown-gen' };
    const head = this.meta.head;
    if (head && cursor.seq === head.seq) return cursor.hash === head.hash ? { ok: true, after: cursor.seq } : { ok: false, reason: 'hash-mismatch' };
    const held = this.entries.find((e) => e.seq === cursor.seq);
    if (held) return held.hash === cursor.hash ? { ok: true, after: cursor.seq } : { ok: false, reason: 'hash-mismatch' };
    const oldest = this.entries[0];
    if (oldest && cursor.seq === oldest.seq - 1) return cursor.hash === oldest.prevHash ? { ok: true, after: cursor.seq } : { ok: false, reason: 'hash-mismatch' };
    // Past the head (a host rolled back behind the client) is a mismatch too: never serve a stale position.
    return { ok: false, reason: head && cursor.seq > head.seq ? 'hash-mismatch' : 'below-retention' };
  }

  /** Every retained entry, oldest first (S2 rebuilds its workspace rows from them at start). */
  all(): JournalEntry[] {
    return [...this.entries];
  }

  /** Entries after `seq`, one page. */
  after(seq: number): JournalEntry[] {
    const rest = this.entries.filter((e) => e.seq > seq);
    return pageItems(rest)[0] ?? [];
  }

  /** Open cards as of now (call it inside the same synchronous step as reading `head`). */
  openAsks(): JournalEntry[] {
    const resolved = new Map<unknown, number>();
    for (const e of this.entries) if (e.kind === 'ask-resolved') resolved.set(e.body.askId, e.seq);
    const latest = new Map<unknown, JournalEntry>();
    for (const e of this.entries) if (e.kind === 'ask') latest.set(e.body.askId, e);
    return [...latest.values()].filter((e) => (resolved.get(e.body.askId) ?? 0) < e.seq);
  }

  /**
   * §18.2: the highest source seq journaled per workspace generation. A
   * workspace event `<ws>:<wgen>:<seq>` is journaled once; a reconnecting
   * workspace host is asked for anything above this.
   */
  sourceHeads(workspaceId: string): Record<string, number> {
    return { ...(this.meta.sources?.[workspaceId] ?? {}) };
  }

  /** Has this source event id been journaled? Ids within one wgen are journaled in order. */
  hasSource(id: string): boolean {
    const src = parseSourceId(id);
    return Boolean(src && (this.meta.sources?.[src.workspace]?.[src.wgen] ?? 0) >= src.seq);
  }

  /** Each client's last acknowledged `seq`: for status only ("last synced"); it never trims the journal. */
  ack(client: string, seq: number): void {
    this.meta.acks[client] = { seq, time: this.now() };
    this.saveMeta();
  }

  acked(): Acks {
    return { ...this.meta.acks };
  }
}

function cutJournal(path: string, bytes: number): void {
  const fd = openSync(path, 'r+');
  try {
    ftruncateSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
