import { closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, openSync, readSync, renameSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { auditBreakIndex, type AuditEntry } from '../audit-log.js';

/**
 * Crash safety for the host's append-only files (docs/system/self-hosted-cloud.md
 * §19.1 R1): the audit bodies, the audit spine (seq and hash of each entry) and
 * the journal. Audit appends are group-committed: bodies are written at once,
 * and at the end of the burst they are fsynced before their spine rows are
 * written and fsynced, so the spine is never ahead of the bodies on disk. Boot
 * repairs what a crash leaves: a torn last line is cut, and bodies past the
 * spine's tail get their rows, as far as they chain from the spine's last hash.
 *
 * Nothing here reads a whole file of unknown size: a 256 MB host must boot on a
 * volume whose logs are far larger than its memory.
 */

const CHUNK = 64 * 1024;

/** Append and fsync. */
export function appendDurable(file: string, text: string): void {
  const fd = openSync(file, 'a', 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Temp file, fsync, rename: a crash leaves the previous version, never a torn file. */
export function writeAtomic(path: string, contents: string | Buffer): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, contents, { mode: 0o600 });
  const fd = openSync(tmp, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

export function fileSize(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

export function readRange(fd: number, from: number, to: number): Buffer {
  const out = Buffer.alloc(Math.max(0, to - from));
  let got = 0;
  while (got < out.length) {
    const n = readSync(fd, out, got, out.length - got, from + got);
    if (n === 0) break;
    got += n;
  }
  return got === out.length ? out : out.subarray(0, got);
}

/** The offset of the first newline at or after `from` and before `to`, or -1. */
function newlineAfter(fd: number, from: number, to: number): number {
  for (let at = from; at < to; at += CHUNK) {
    const i = readRange(fd, at, Math.min(to, at + CHUNK)).indexOf(0x0a);
    if (i >= 0) return at + i;
  }
  return -1;
}

/** The offset of the last newline before `to`, or -1. */
function newlineBefore(fd: number, to: number): number {
  for (let end = to; end > 0; end -= CHUNK) {
    const at = Math.max(0, end - CHUNK);
    const i = readRange(fd, at, end).lastIndexOf(0x0a);
    if (i >= 0) return at + i;
  }
  return -1;
}

/** The start of the first line that begins at or after `from`, or of the last line when none does. */
export function lineStartFrom(file: string, from: number): number {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const next = newlineAfter(fd, Math.max(0, from - 1), size - 1);
    return next >= 0 ? next + 1 : newlineBefore(fd, size - 1) + 1;
  } finally {
    closeSync(fd);
  }
}

/** The first and last lines of a file, without reading what is between them. */
export function edgeLines(file: string): { first: string; last: string } {
  if (fileSize(file) === 0) return { first: '', last: '' };
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const firstEnd = newlineAfter(fd, 0, size);
    const end = readRange(fd, size - 1, size)[0] === 0x0a ? size - 1 : size;
    return {
      first: readRange(fd, 0, firstEnd < 0 ? size : firstEnd).toString('utf8'),
      last: readRange(fd, newlineBefore(fd, end) + 1, end).toString('utf8'),
    };
  } finally {
    closeSync(fd);
  }
}

/** Every line of a file, a chunk at a time. `end` is the byte after the line's newline (or the file's end). */
export function* fileLines(file: string): Generator<{ line: string; end: number; terminated: boolean }> {
  if (!existsSync(file)) return;
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const parts: Buffer[] = [];
    for (let at = 0; at < size; at += CHUNK) {
      const chunk = readRange(fd, at, Math.min(size, at + CHUNK));
      let start = 0;
      for (let i = chunk.indexOf(0x0a); i >= 0; i = chunk.indexOf(0x0a, start)) {
        parts.push(chunk.subarray(start, i));
        yield { line: Buffer.concat(parts).toString('utf8'), end: at + i + 1, terminated: true };
        parts.length = 0;
        start = i + 1;
      }
      if (start < chunk.length) parts.push(chunk.subarray(start));
    }
    if (parts.length > 0) yield { line: Buffer.concat(parts).toString('utf8'), end: size, terminated: false };
  } finally {
    closeSync(fd);
  }
}

export function truncateDurable(file: string, bytes: number): void {
  const fd = openSync(file, 'r+');
  try {
    ftruncateSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Cut a torn tail: an unterminated last line (a write the crash stopped), or a
 * terminated last line `valid` refuses. Returns the bytes removed (0 when the
 * tail is whole). Only the last line is touched; a bad line with good lines
 * after it is left for the chain check to report.
 */
export function cutTornTail(file: string, valid: (line: string) => boolean): number {
  const size = fileSize(file);
  if (size === 0) return 0;
  const fd = openSync(file, 'r');
  let start: number;
  let line: string;
  let terminated: boolean;
  try {
    terminated = readRange(fd, size - 1, size)[0] === 0x0a;
    const end = terminated ? size - 1 : size;
    start = newlineBefore(fd, end) + 1;
    line = readRange(fd, start, end).toString('utf8');
  } finally {
    closeSync(fd);
  }
  if (terminated && (line.trim() === '' || valid(line))) return 0;
  truncateDurable(file, start);
  return size - start;
}

export const SPINE_LINE = /^(\d+) ([A-Za-z0-9_-]{43})$/;

export function parsesAsAuditBody(line: string): boolean {
  try {
    const e = JSON.parse(line) as Partial<AuditEntry>;
    return typeof e.seq === 'number' && typeof e.hash === 'string' && typeof e.prev === 'string';
  } catch {
    return false;
  }
}

/**
 * Bodies a crash left past the spine's tail (written, their rows not yet):
 * those that chain from the spine's last hash, in order. The first that does
 * not chain, and everything after it, stays for the chain check to report.
 */
export function bodiesMissingFromSpine(bodies: ReadonlyArray<AuditEntry>, tail: { seq: number; hash: string } | null): AuditEntry[] {
  const past = bodies.filter((e) => e.seq > (tail?.seq ?? 0));
  const broken = auditBreakIndex(past, tail);
  return broken === -1 ? past : past.slice(0, broken);
}

/** fsync a file that was appended to without it. */
export function fsyncFile(file: string): void {
  if (!existsSync(file)) return;
  const fd = openSync(file, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
