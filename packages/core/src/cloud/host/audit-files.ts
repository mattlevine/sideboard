import { closeSync, existsSync, fsyncSync, ftruncateSync, openSync, readFileSync, writeSync } from 'node:fs';
import { auditBreakIndex, type AuditEntry } from '../audit-log.js';

/**
 * Crash safety for the host's append-only files (docs/system/self-hosted-cloud.md
 * §19.1 R1): `audit.jsonl` (bodies), `audit-spine.jsonl` (seq and hash of
 * every entry ever written) and the journal. Audit appends are group-committed:
 * bodies are written at once, and at the end of the burst they are fsynced
 * before their spine rows are written and fsynced, so the spine is never
 * ahead of the bodies on disk. Boot repairs what a crash leaves: a torn last
 * line is cut, and bodies past the spine's tail get their rows, as far as
 * they chain from the spine's last hash.
 */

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

/**
 * Cut a torn tail: an unterminated last line (a write the crash stopped), or a
 * terminated last line `valid` refuses. Returns the bytes removed (0 when the
 * tail is whole). Only the last line is touched; a bad line with good lines
 * after it is left for the chain check to report.
 */
export function cutTornTail(file: string, valid: (line: string) => boolean): number {
  if (!existsSync(file)) return 0;
  const text = readFileSync(file);
  if (text.length === 0) return 0;
  const terminated = text[text.length - 1] === 0x0a;
  const body = terminated ? text.subarray(0, text.length - 1) : text;
  const start = body.lastIndexOf(0x0a) + 1;
  const line = body.subarray(start).toString('utf8');
  if (terminated && (line.trim() === '' || valid(line))) return 0;
  const fd = openSync(file, 'r+');
  try {
    ftruncateSync(fd, start);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return text.length - start;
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
export function bodiesMissingFromSpine(bodies: ReadonlyArray<AuditEntry>, spine: ReadonlyArray<{ seq: number; hash: string }>): AuditEntry[] {
  const tail = spine[spine.length - 1] ?? null;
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
