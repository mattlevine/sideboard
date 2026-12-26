import { appendFileSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson, toB64url, utf8 } from '../encoding.js';
import { journalHash, type JournalEntry } from '../op-envelope.js';
import { cloudRandomBytes } from '../keys.js';
import { fileLines, fileSize, truncateDurable } from './audit-files.js';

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
 * Retention: the newest 50,000 entries or 12 MiB, whichever is less
 * ({@link JOURNAL_LIMITS}). The journal is held in memory on a 256 MB host, so
 * an entry's age no longer keeps it past those caps.
 */

export type JournalKind = 'owner' | 'ask' | 'ask-resolved' | 'log' | 'audit' | 'row' | 'turn' | 'send' | 'pr' | 'plan' | 'archived' | 'machine' | 'note';

export type { JournalEntry } from '../op-envelope.js';

export type Cursor = { gen: string; seq: number; hash: string };

export const JOURNAL_KEEP_ENTRIES = 50_000;
/** The most the journal holds, in memory and on disk. Age alone never drops or keeps an entry. */
export const JOURNAL_LIMITS = { entries: JOURNAL_KEEP_ENTRIES, bytes: 12 * 1024 * 1024 };
/** §18.7: a catch-up or snapshot frame holds at most 500 items or 256 KB. */
export const PAGE_ITEMS = 500;
export const PAGE_BYTES = 256 * 1024;

const FILE = 'journal.jsonl';
const META = 'journal-meta.json';

type Acks = Record<string, { seq: number; time: number }>;
type Meta = { gen: string; head: Cursor | null; acks: Acks; sources?: Record<string, Record<string, number>>; redactedGens?: string[] };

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
  private readonly entries: JournalEntry[] = [];
  /** Each entry's line length, and their sum. */
  private readonly sizes: number[] = [];
  private bytes = 0;
  private meta: Meta;

  constructor(
    private readonly dir: string,
    private readonly now: () => number,
    private readonly limits: { entries: number; bytes: number } = JOURNAL_LIMITS,
  ) {
    const released = this.load(join(dir, FILE));
    const saved = existsSync(join(dir, META)) ? (JSON.parse(readFileSync(join(dir, META), 'utf8')) as Partial<Meta>) : null;
    const gen = this.entries[0]?.gen ?? saved?.gen ?? toB64url(cloudRandomBytes(16));
    // The head survives a retention that dropped every entry, so `seq` never repeats in a generation.
    const last = this.entries[this.entries.length - 1];
    const head = last ? { gen, seq: last.seq, hash: last.hash } : (saved?.head ?? null);
    this.meta = { gen, head, acks: saved?.acks ?? {}, ...(saved?.sources ? { sources: saved.sources } : {}), ...(saved?.redactedGens ? { redactedGens: saved.redactedGens } : {}) };
    if (!saved) this.saveMeta();
    // A journal from before the caps: what was not held in memory leaves the file too.
    if (released) this.dropBefore(this.entries[0]!.seq);
    this.trim();
  }

  /**
   * The readable journal. A torn last line after a crash, or anything that
   * does not chain, ends it, and the file is cut back to that point, so the
   * next append follows the last good entry instead of the garbage (without
   * the cut, every boot would roll back to the torn point and reuse its seqs).
   * Read a chunk at a time, keeping only what the caps allow.
   */
  private load(path: string): boolean {
    let released = false;
    let good = 0;
    let previous: JournalEntry | null = null;
    for (const { line, end, terminated } of fileLines(path)) {
      if (!terminated && line !== '') break; // unterminated: a write the crash stopped
      if (line.trim()) {
        let e: JournalEntry;
        try {
          e = JSON.parse(line) as JournalEntry;
          if (e.hash !== journalHash(e) || (previous && (e.seq !== previous.seq + 1 || e.prevHash !== previous.hash || e.gen !== previous.gen))) break;
        } catch {
          break;
        }
        previous = e;
        this.hold(e, Buffer.byteLength(line) + 1);
        // Twice the cap at most while reading; `trim` settles it once the whole file is in.
        if (this.entries.length > this.limits.entries * 2 || this.bytes > this.limits.bytes * 2) released = this.release(this.excess()).length > 0;
      }
      good = end;
    }
    if (good < fileSize(path)) truncateDurable(path, good);
    return released;
  }

  private hold(entry: JournalEntry, bytes: number): void {
    this.entries.push(entry);
    this.sizes.push(bytes);
    this.bytes += bytes;
  }

  private release(count: number): JournalEntry[] {
    for (const size of this.sizes.splice(0, count)) this.bytes -= size;
    return this.entries.splice(0, count);
  }

  /** How many of the oldest entries to drop to get back under four fifths of the caps (so a full journal is not rewritten on every append). */
  private excess(): number {
    let drop = 0;
    let bytes = this.bytes;
    while (this.entries.length - drop > 1 && (this.entries.length - drop > this.limits.entries * 0.8 || bytes > this.limits.bytes * 0.8)) bytes -= this.sizes[drop++]!;
    return drop;
  }

  private full(): boolean {
    return this.entries.length > this.limits.entries || this.bytes > this.limits.bytes;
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
    const line = `${JSON.stringify(entry)}\n`;
    if (!this.closed) appendFileSync(join(this.dir, FILE), line, { mode: 0o600 });
    this.hold(entry, Buffer.byteLength(line));
    this.meta.head = { gen: entry.gen, seq: entry.seq, hash: entry.hash };
    // Every source id journaled is recorded, whatever its workspace part looks like: an id the
    // head did not record would look new on every replay and be journaled again (a loop).
    const src = sourceId ? parseSourceId(sourceId) : null;
    if (src) {
      const ws = (this.meta.sources ??= {})[src.workspace] ??= {};
      ws[src.wgen] = Math.max(ws[src.wgen] ?? 0, src.seq);
    }
    this.saveMeta();
    this.trim();
    return entry;
  }

  private trimming = false;

  /**
   * Retention: past either cap, the oldest go, so a flood cannot grow the
   * journal past what the host can load. Cards still open survive: they are
   * appended again, or a flood would take an approval with it.
   */
  private trim(): void {
    if (!this.full() || this.trimming) return;
    const drop = this.excess();
    const cut = this.entries[drop]!.seq;
    const open = this.openAsks().filter((ask) => ask.seq < cut);
    this.trimming = true;
    try {
      this.dropBefore(cut);
      for (const ask of open) this.append('ask', ask.body);
    } finally {
      this.trimming = false;
    }
  }

  /** Drop entries below `seq` (retention; tests move the boundary directly). */
  dropBefore(seq: number): void {
    const first = this.entries.findIndex((e) => e.seq >= seq);
    this.release(first < 0 ? this.entries.length : first);
    this.writeAll();
  }

  /** Replace the file with what is held. */
  private writeAll(): void {
    if (this.closed) return;
    const path = join(this.dir, FILE);
    const tmp = `${path}.tmp-${process.pid}`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      for (let at = 0; at < this.entries.length; at += PAGE_ITEMS) writeSync(fd, this.entries.slice(at, at + PAGE_ITEMS).map((e) => `${JSON.stringify(e)}\n`).join(''));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  }

  /**
   * Take out of retained bodies what an earlier release should not have
   * written; `rewrite` answers null to keep one, and sees every entry in
   * order. The chain cannot be edited in place, so a changed journal is chained
   * again under a new generation and every device takes a snapshot.
   */
  redact(rewrite: (e: JournalEntry) => Record<string, unknown> | null): boolean {
    const bodies = this.entries.map(rewrite);
    if (bodies.every((b) => b === null)) return false;
    const gen = toB64url(cloudRandomBytes(16));
    let prevHash = '';
    for (const [i, e] of this.entries.entries()) {
      const id = e.id === `host:${e.gen}:${e.seq}` ? `host:${gen}:${e.seq}` : e.id;
      const draft = { gen, seq: e.seq, id, kind: e.kind, at: e.at, body: bodies[i] ?? e.body, prevHash };
      const entry: JournalEntry = { ...draft, hash: journalHash(draft) };
      const size = Buffer.byteLength(`${JSON.stringify(entry)}\n`);
      this.bytes += size - this.sizes[i]!;
      this.sizes[i] = size;
      this.entries[i] = entry;
      prevHash = entry.hash;
    }
    const last = this.entries[this.entries.length - 1]!;
    this.meta.redactedGens = [...(this.meta.redactedGens ?? []), this.meta.gen].slice(-8);
    this.meta.gen = gen;
    this.meta.head = { gen, seq: last.seq, hash: last.hash };
    // The meta first: a crash between the two leaves the old entries, which are redacted again.
    this.saveMeta();
    this.writeAll();
    return true;
  }

  /** Was `gen` this journal before `redact` chained it again? Its `seq`s still name the same entries. */
  redactedFrom(gen: string): boolean {
    return this.meta.redactedGens?.includes(gen) ?? false;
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
    const rest = this.entries.filter((e) => e.seq > seq).slice(0, PAGE_ITEMS);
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
