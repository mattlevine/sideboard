import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { nextAuditEntry, parseAuditJsonl, type AuditEntry } from '../audit-log.js';
import {
  appendDurable,
  bodiesMissingFromSpine,
  cutTornTail,
  edgeLines,
  fileLines,
  fileSize,
  fsyncFile,
  parsesAsAuditBody,
  SPINE_LINE,
  writeAtomic,
} from './audit-files.js';
import { Segments, type Segment } from './audit-segments.js';

/**
 * The cloud host's audit log on disk (docs/system/self-hosted-cloud.md §2.7,
 * §19.1 R1), bounded however much is written to it.
 *
 * Bodies and the hash spine are each a run of segment files: sealed ones in
 * `audit-segments/`, named by their first seq, then the active file
 * (`audit.jsonl`, `audit-spine.jsonl`). Every read takes one segment at a
 * time, so memory does not grow with the log. Past {@link AuditLimits} the
 * oldest segments are deleted, and `audit-dropped.json` records, before they
 * go, how many records went and from when. The spine is kept longer than the
 * bodies, so a device's copy can still be checked against records whose bodies
 * are gone.
 */

export type AuditLimits = {
  /** One segment: what a read holds in memory. */
  segmentBytes: number;
  /** Bodies kept, the active segment included. */
  maxBytes: number;
  /** Spine kept. Rows that retained bodies need are kept whatever this says. */
  spineMaxBytes: number;
};

/**
 * The default host is `xs` (256 MB) with a 1 GB volume. 128 MiB of bodies is
 * about 400,000 typical records and takes seconds to check at boot; 32 MiB of
 * spine is about 600,000 rows.
 */
export const AUDIT_LIMITS: AuditLimits = { segmentBytes: 1024 * 1024, maxBytes: 128 * 1024 * 1024, spineMaxBytes: 32 * 1024 * 1024 };

/** Everything retention has ever removed. Kept beside the log, so dropped history is never silent. */
export type AuditDropped = { records: number; fromTime: number; toTime: number; throughSeq: number; throughHash: string; at: number };

/** What the last retention run removed, for the host to put on the chain. */
export type AuditDropNote = { records: number; totalRecords: number; fromSeq: number; toSeq: number; fromTime: number; toTime: number };

export type AuditHead = { seq: number; hash: string };

export type AuditCheck = { bad: number[]; continues: AuditEntry[] };

type SegmentCheck = AuditCheck & { key: string; firstSeq: number; lastSeq: number };

/** Rows held in memory between a burst's body writes and their spine rows. */
const PENDING_MAX = 1024;

function bodyLine(line: string): { seq: number; time: number; hash: string } | null {
  return parsesAsAuditBody(line) ? (JSON.parse(line) as AuditEntry) : null;
}

export class HostAuditLog {
  private readonly bodies: Segments;
  private readonly spine: Segments;
  private readonly droppedFile: string;
  private pending: AuditHead[] = [];
  private dropNote: AuditDropNote | null = null;
  private readonly checked = new Map<string, SegmentCheck>();
  private spineRead: { key: string; rows: Map<number, string> } | null = null;
  /** What boot repaired after a crash (the host records it in its audit log). */
  readonly repairs: string[];

  constructor(
    dir: string,
    private readonly now: () => number,
    private readonly closed: () => boolean,
    readonly limits: AuditLimits = AUDIT_LIMITS,
  ) {
    const segments = join(dir, 'audit-segments');
    this.bodies = new Segments(join(dir, 'audit.jsonl'), segments, 'body', (l) => bodyLine(l)?.seq ?? null);
    this.spine = new Segments(join(dir, 'audit-spine.jsonl'), segments, 'spine', (l) => {
      const m = SPINE_LINE.exec(l.trim());
      return m ? Number(m[1]) : null;
    });
    this.droppedFile = join(dir, 'audit-dropped.json');
    this.repairs = this.repair();
  }

  /**
   * At boot, before the host's chain check (§19.1 R1): cut a torn last line
   * from the bodies and the spine, split a log from before segments, give the
   * bodies a crash left past the spine's tail their rows, and apply the caps.
   */
  private repair(): string[] {
    const notes: string[] = [];
    if (cutTornTail(this.bodies.active, parsesAsAuditBody) > 0) notes.push('torn-body');
    if (cutTornTail(this.spine.active, (l) => SPINE_LINE.test(l)) > 0) notes.push('torn-spine');
    const { segmentBytes, maxBytes } = this.limits;
    // A volume that predates the spine gets it from its bodies.
    if (!existsSync(this.spine.active) && this.spine.sealed().length === 0) this.buildSpine();
    this.bodies.split(segmentBytes, maxBytes);
    // All of the spine, whatever the cap: with small records the retained bodies need more than `spineMaxBytes` of
    // it, and a remainder sealed whole would then be kept and read in one piece. Retention drops what is not needed.
    this.spine.split(segmentBytes, Number.POSITIVE_INFINITY);
    const tail = this.head();
    const past: AuditEntry[] = [];
    const files = this.bodies.all();
    for (let i = files.length - 1; i >= 0; i--) {
      past.unshift(...this.entries(files[i]!.path).filter((e) => e.seq > (tail?.seq ?? 0)));
      if (files[i]!.first <= (tail?.seq ?? 0) + 1) break;
    }
    const missing = bodiesMissingFromSpine(past, tail);
    if (missing.length > 0) {
      appendDurable(this.spine.active, missing.map((e) => `${e.seq} ${e.hash}\n`).join(''));
      this.spine.rewritten();
      notes.push(`spine-rows:${missing[0]!.seq}-${missing[missing.length - 1]!.seq}`);
    }
    this.retain();
    return notes;
  }

  /** Into a temporary name first: a half-built spine would read as a shorter chain. */
  private buildSpine(): void {
    const tmp = `${this.spine.active}.build`;
    rmSync(tmp, { force: true });
    let rows: string[] = [];
    const write = () => {
      if (rows.length > 0) appendFileSync(tmp, rows.join(''), { mode: 0o600 });
      rows = [];
    };
    for (const file of this.bodies.all()) {
      for (const { line } of fileLines(file.path)) {
        const e = bodyLine(line);
        if (e && e.seq > 0) rows.push(`${e.seq} ${e.hash}\n`);
        if (rows.length >= PENDING_MAX) write();
      }
    }
    write();
    if (!existsSync(tmp)) return;
    fsyncFile(tmp);
    renameSync(tmp, this.spine.active);
    this.spine.rewritten();
  }

  private entries(path: string): AuditEntry[] {
    return existsSync(path) ? parseAuditJsonl(readFileSync(path, 'utf8')) : [];
  }

  append(last: AuditHead | null, event: string, data: AuditEntry['data'], time: number): AuditEntry {
    const entry = nextAuditEntry(last, event, data, time);
    // Group commit: the body now; its spine row once the burst's bodies are fsynced (end of this turn,
    // before any later message is handled), so the spine is never ahead of the bodies on disk.
    if (this.closed()) return entry;
    const sealed = this.bodies.append(`${JSON.stringify(entry)}\n`, this.limits.segmentBytes, () => this.flush());
    this.pending.push({ seq: entry.seq, hash: entry.hash });
    if (this.pending.length >= PENDING_MAX) this.flush();
    else if (this.pending.length === 1) queueMicrotask(() => this.flush());
    if (sealed) this.retain();
    return entry;
  }

  /** fsync the bodies, then write and fsync their spine rows (one of each per burst). */
  flush(): void {
    if (this.pending.length === 0) return;
    const rows = this.pending.splice(0);
    fsyncFile(this.bodies.active);
    const text = rows.map((e) => `${e.seq} ${e.hash}\n`).join('');
    this.spine.append(text, this.limits.segmentBytes, () => {});
    fsyncFile(this.spine.active);
  }

  // ── Reads, one segment at a time ────────────────────────────────────────

  /** The newest entry's seq and hash, from the spine and any rows still in memory. */
  head(): AuditHead | null {
    const pending = this.pending[this.pending.length - 1];
    if (pending) return pending;
    const files = this.spine.all();
    for (let i = files.length - 1; i >= 0; i--) {
      const m = SPINE_LINE.exec(edgeLines(files[i]!.path).last.trim());
      if (m) return { seq: Number(m[1]), hash: m[2]! };
    }
    return null;
  }

  /** Where the next entry chains from: the newest body, or the spine when retention left no bodies. */
  last(): AuditHead | null {
    const newest = this.bodies.all().at(-1);
    const body = newest ? bodyLine(edgeLines(newest.path).last) : null;
    return body ? { seq: body.seq, hash: body.hash } : this.head();
  }

  /** The oldest seq the spine still has. */
  spineFloor(): number {
    return this.spine.all()[0]?.first ?? this.pending[0]?.seq ?? 1;
  }

  private spineRows(path: string): Map<number, string> {
    const key = `${path} ${statKey(path)}`;
    if (this.spineRead?.key === key) return this.spineRead.rows;
    const rows = new Map<number, string>();
    for (const { line } of fileLines(path)) {
      const m = SPINE_LINE.exec(line.trim());
      if (m && !rows.has(Number(m[1]))) rows.set(Number(m[1]), m[2]!);
    }
    this.spineRead = { key, rows };
    return rows;
  }

  spineAt(seq: number): AuditHead | null {
    const pending = this.pending.find((r) => r.seq === seq);
    const files = this.spine.all();
    const i = this.spine.holding(seq, files);
    const hash = i >= 0 ? this.spineRows(files[i]!.path).get(seq) : undefined;
    return hash ? { seq, hash } : (pending ?? null);
  }

  /** Every retained spine row, oldest first. The whole log in memory: for tests, not the host. */
  spineAll(): AuditHead[] {
    const out: AuditHead[] = [];
    const add = (seq: number, hash: string) => {
      const last = out[out.length - 1];
      if (!last || seq === last.seq + 1) out.push({ seq, hash });
    };
    for (const s of this.spine.all()) for (const [seq, hash] of this.spineRows(s.path)) add(seq, hash);
    for (const r of this.pending) add(r.seq, r.hash);
    return out;
  }

  /** Every retained body, oldest first. The whole log in memory: for tests, not the host. */
  all(): AuditEntry[] {
    return this.bodies.all().flatMap((s) => this.entries(s.path));
  }

  /** Up to `max` retained entries after `seq`, from the first segment that has any. */
  after(seq: number, max: number): AuditEntry[] {
    const files = this.bodies.all();
    for (let i = Math.max(0, this.bodies.holding(seq + 1, files)); i < files.length; i++) {
      const found = this.entries(files[i]!.path).filter((e) => e.seq > seq);
      if (found.length > 0) return found.slice(0, max);
    }
    return [];
  }

  // ── The host's own chain check ──────────────────────────────────────────

  /**
   * Every retained body hashes to its entry, links to the one before, and
   * matches the spine. A segment is read again only when it, or the spine row
   * it starts from, changed on disk.
   */
  check(corrupt: (entries: AuditEntry[], spine: AuditHead[]) => number[]): AuditCheck {
    const bad: number[] = [];
    const continues: AuditEntry[] = [];
    const files = this.bodies.all();
    const spine = this.spine.all();
    let previousLast: number | null = null;
    for (let i = 0; i < files.length; i++) {
      const file = files[i]!;
      // Anchored at the segment's first record, not at its name: a crash inside a rotate can leave a name ahead of it.
      const head = bodyLine(edgeLines(file.path).first)?.seq ?? file.first;
      const anchor = head > 1 ? (this.spineAt(head - 1) ?? this.droppedAnchor(head - 1)) : null;
      // The spine segments that can hold this segment's rows.
      const next = files[i + 1]?.first;
      const from = Math.max(0, this.spine.holding(head, spine));
      const to = next === undefined ? spine.length - 1 : this.spine.holding(next - 1, spine);
      const near = spine.slice(from, to + 1);
      const key = [statKey(file.path), anchor?.hash ?? '', ...near.map((s) => statKey(s.path))].join(' ');
      let found = this.checked.get(file.path);
      if (found?.key !== key) {
        const entries = this.entries(file.path);
        const firstSeq = entries[0]?.seq ?? file.first;
        const lastSeq = entries[entries.length - 1]?.seq ?? firstSeq;
        const rows = new Map<number, string>(anchor ? [[anchor.seq, anchor.hash]] : []);
        const wanted = new Set(entries.map((e) => e.seq));
        for (const s of near) for (const [seq, hash] of this.spineRows(s.path)) if (wanted.has(seq) && !rows.has(seq)) rows.set(seq, hash);
        for (const r of this.pending) if (!rows.has(r.seq)) rows.set(r.seq, r.hash);
        found = {
          key,
          firstSeq,
          lastSeq,
          bad: corrupt(entries, [...rows].map(([seq, hash]) => ({ seq, hash }))),
          continues: entries.filter((e) => e.event === 'audit-continue'),
        };
        this.checked.set(file.path, found);
      }
      // A body missing between two segments breaks the chain as much as one inside a segment.
      if (previousLast !== null && found.firstSeq !== previousLast + 1 && !found.bad.includes(found.firstSeq)) bad.push(found.firstSeq);
      for (const seq of found.bad) bad.push(seq);
      continues.push(...found.continues);
      previousLast = found.lastSeq;
    }
    const live = new Set(files.map((f) => f.path));
    for (const path of this.checked.keys()) if (!live.has(path)) this.checked.delete(path);
    return { bad, continues };
  }

  // ── Retention ───────────────────────────────────────────────────────────

  dropped(): AuditDropped | null {
    return existsSync(this.droppedFile) ? (JSON.parse(readFileSync(this.droppedFile, 'utf8')) as AuditDropped) : null;
  }

  private droppedAnchor(seq: number): AuditHead | null {
    const d = this.dropped();
    return d && d.throughSeq === seq ? { seq, hash: d.throughHash } : null;
  }

  takeDropNote(): AuditDropNote | null {
    const note = this.dropNote;
    this.dropNote = null;
    return note;
  }

  /** Record bodies `from`…`through` as gone. Written before they are deleted, and by seq, so a crash never counts one twice. */
  private recordDropped(from: { seq: number; time: number }, through: { seq: number; time: number; hash: string }): void {
    const before = this.dropped();
    const fromSeq = Math.max(from.seq, (before?.throughSeq ?? 0) + 1);
    const records = through.seq - fromSeq + 1;
    if (records <= 0) return;
    const total: AuditDropped = {
      records: (before?.records ?? 0) + records,
      fromTime: before ? before.fromTime : from.time,
      toTime: through.time,
      throughSeq: through.seq,
      throughHash: through.hash,
      at: this.now(),
    };
    writeAtomic(this.droppedFile, `${JSON.stringify(total)}\n`);
    this.dropNote = {
      records: (this.dropNote?.records ?? 0) + records,
      totalRecords: total.records,
      fromSeq: this.dropNote?.fromSeq ?? fromSeq,
      toSeq: through.seq,
      fromTime: this.dropNote?.fromTime ?? from.time,
      toTime: through.time,
    };
  }

  private dropSegment(segment: Segment, next: Segment | undefined): void {
    const edges = edgeLines(segment.path);
    const first = bodyLine(edges.first);
    const last = bodyLine(edges.last);
    const throughSeq = last?.seq ?? (next ? next.first - 1 : segment.first);
    this.recordDropped(
      { seq: first?.seq ?? segment.first, time: first?.time ?? 0 },
      { seq: throughSeq, time: last?.time ?? this.now(), hash: last?.hash ?? this.spineAt(throughSeq)?.hash ?? '' },
    );
    rmSync(segment.path, { force: true });
  }

  private retain(): void {
    if (this.closed()) return;
    // Sealed segments leave room in the cap for a full active one, which is never dropped.
    const sealed = this.bodies.sealed();
    let bytes = sealed.reduce((n, s) => n + fileSize(s.path), 0);
    for (let i = 0; i < sealed.length && bytes > this.limits.maxBytes - this.limits.segmentBytes; i++) {
      bytes -= fileSize(sealed[i]!.path);
      this.dropSegment(sealed[i]!, sealed[i + 1]);
    }
    const spine = this.spine.all();
    let spineBytes = this.spine.bytes();
    const oldestBody = this.bodies.all()[0]?.first ?? Number.MAX_SAFE_INTEGER;
    // Never past the row the oldest retained body chains from.
    for (let i = 0; i < spine.length - 1 && spineBytes > this.limits.spineMaxBytes && spine[i + 1]!.first < oldestBody; i++) {
      spineBytes -= fileSize(spine[i]!.path);
      rmSync(spine[i]!.path, { force: true });
    }
  }

  /** Drop bodies before `seq`; the spine stays. */
  rotate(beforeSeq: number): void {
    this.flush();
    const files = this.bodies.all();
    for (let i = 0; i < files.length; i++) {
      const file = files[i]!;
      if (file.first >= beforeSeq) break;
      const entries = this.entries(file.path);
      const kept = entries.filter((e) => e.seq >= beforeSeq);
      const gone = entries.filter((e) => e.seq < beforeSeq);
      if (kept.length === 0) this.dropSegment(file, files[i + 1]);
      else if (gone.length > 0) {
        this.recordDropped(gone[0]!, gone[gone.length - 1]!);
        // Named by its new first seq, or `check` would anchor it at a record that is gone.
        this.bodies.rewrite(file, kept.map((e) => `${JSON.stringify(e)}\n`).join(''), kept[0]!.seq);
      }
    }
    this.bodies.rewritten();
  }
}

/** Changes on any write to the file; `ctime` cannot be set back. */
function statKey(path: string): string {
  try {
    const s = statSync(path);
    return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
  } catch {
    return '';
  }
}
