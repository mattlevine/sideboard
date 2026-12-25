import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { edgeLines, fileSize, lineStartFrom, readRange, truncateDurable, writeAtomic } from './audit-files.js';

/**
 * One of the audit log's file series (audit-store.ts): sealed segments in a
 * directory, named by their first seq, then the active file.
 */

export type Segment = { first: number; path: string };

export class Segments {
  private activeBytes: number;

  constructor(
    readonly active: string,
    private readonly dir: string,
    private readonly name: string,
    private readonly seqOf: (line: string) => number | null,
  ) {
    this.activeBytes = fileSize(active);
  }

  private sealedPath(first: number): string {
    return join(this.dir, `${this.name}-${String(first).padStart(16, '0')}.jsonl`);
  }

  sealed(): Segment[] {
    if (!existsSync(this.dir)) return [];
    const pattern = new RegExp(`^${this.name}-(\\d{16})\\.jsonl$`);
    return readdirSync(this.dir)
      .flatMap((file) => {
        const m = pattern.exec(file);
        return m ? [{ first: Number(m[1]), path: join(this.dir, file) }] : [];
      })
      .sort((a, b) => a.first - b.first);
  }

  private activeFirst(after: number): number {
    return this.seqOf(edgeLines(this.active).first) ?? after + 1;
  }

  /** Oldest first. */
  all(): Segment[] {
    const out = this.sealed();
    if (fileSize(this.active) > 0) out.push({ first: this.activeFirst(out[out.length - 1]?.first ?? 0), path: this.active });
    return out;
  }

  /** The segment holding `seq`, when any reaches back that far. */
  holding(seq: number, all = this.all()): number {
    for (let i = all.length - 1; i >= 0; i--) if (all[i]!.first <= seq) return i;
    return -1;
  }

  /** Append, starting a new segment when this one would pass `segmentBytes`. `before` runs ahead of a seal. */
  append(text: string, segmentBytes: number, before: () => void): boolean {
    const bytes = Buffer.byteLength(text);
    let sealed = false;
    if (this.activeBytes > 0 && this.activeBytes + bytes > segmentBytes) {
      before();
      this.seal();
      sealed = true;
    }
    appendFileSync(this.active, text, { mode: 0o600 });
    this.activeBytes += bytes;
    return sealed;
  }

  seal(): void {
    if (fileSize(this.active) === 0) return;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    renameSync(this.active, this.sealedPath(this.activeFirst(this.sealed().at(-1)?.first ?? 0)));
    this.activeBytes = 0;
  }

  /**
   * At boot: cut an active file larger than a segment (a log from before
   * segments) into segments, newest first, truncating as it goes, so it needs
   * one segment of free disk. Past `maxBytes` the rest is sealed whole, for
   * retention to drop without reading it. A crash part way resumes here.
   */
  split(segmentBytes: number, maxBytes: number): void {
    let kept = 0;
    const big = fileSize(this.active) > segmentBytes;
    while (fileSize(this.active) > segmentBytes && kept < maxBytes) {
      const size = fileSize(this.active);
      const cut = lineStartFrom(this.active, size - segmentBytes);
      if (cut <= 0) break;
      const fd = openSync(this.active, 'r');
      let chunk: Buffer;
      try {
        chunk = readRange(fd, cut, size);
      } finally {
        closeSync(fd);
      }
      const first = this.firstSeqIn(chunk);
      if (first === null) break;
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writeAtomic(this.sealedPath(first), chunk);
      truncateDurable(this.active, cut);
      kept += chunk.length;
    }
    // What is left of a split file is older than the segments cut from it: it is sealed too.
    const newest = this.sealed().at(-1);
    if (fileSize(this.active) > 0 && (big || (newest && this.activeFirst(newest.first) <= newest.first))) this.seal();
    this.activeBytes = fileSize(this.active);
  }

  /** The seq the chunk starts at, counted back from its first readable line. */
  private firstSeqIn(chunk: Buffer): number | null {
    for (let at = 0, lines = 0; at < chunk.length; lines++) {
      const newline = chunk.indexOf(0x0a, at);
      const end = newline < 0 ? chunk.length : newline;
      const seq = this.seqOf(chunk.subarray(at, end).toString('utf8'));
      if (seq !== null) return seq - lines;
      at = end + 1;
    }
    return null;
  }

  /**
   * Replace a segment's contents with what is left of it, starting at `first`.
   * A sealed one is renamed first, then rewritten: a crash between the two
   * leaves a name ahead of its first record, which reads and checks correctly.
   */
  rewrite(segment: Segment, text: string, first: number): void {
    if (segment.path === this.active) {
      writeAtomic(this.active, text);
      this.activeBytes = fileSize(this.active);
      return;
    }
    const path = this.sealedPath(first);
    if (path !== segment.path) renameSync(segment.path, path);
    writeAtomic(path, text);
  }

  rewritten(): void {
    this.activeBytes = fileSize(this.active);
  }

  bytes(): number {
    return this.all().reduce((n, s) => n + fileSize(s.path), 0);
  }
}
