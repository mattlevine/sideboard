import { createHash, type Hash } from 'node:crypto';
import { createReadStream } from 'node:fs';

/**
 * What the two ends of a session mirror say to each other
 * (docs/system/self-hosted-cloud.md §25.2). Transport-agnostic: a chunk is a
 * plain object, so a caller carries it over the relay, a file or a function
 * call. The sender is `upload-plan.ts`, the receiver `accept-chunk.ts`.
 */

/** A chunk is cut at a line end, at most this long (a longer line goes whole, up to {@link MAX_CHUNK_BYTES}). */
export const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;
/** The receiver refuses a chunk larger than this. */
export const MAX_CHUNK_BYTES = 32 * 1024 * 1024;

/** One file the sender has, by its path under the session root. */
export interface SessionFile {
  /** Relative, `/`-separated, the same on both machines. */
  path: string;
  size: number;
}

export interface UploadChunk {
  path: string;
  /** Where `bytes` belong in the file: how much the receiver is expected to have already. */
  offset: number;
  bytes: Uint8Array;
  /** SHA-256 (hex) of the file's first `offset` bytes, as the sender has them. */
  prefixSha256: string;
}

/** Bytes of each file the receiver has confirmed. A file the receiver lacks is absent. */
export type UploadState = Record<string, number>;

export type RefusalReason =
  /** What the receiver already has differs from what the sender says came before. */
  | 'changed prefix'
  /** The receiver has less than `offset`: something in between is missing. */
  | 'gap'
  | 'bad path'
  | 'symlink'
  | 'bad chunk'
  | 'too large'
  /** A line of a session transcript the receiver will not take (not a JSON object, or a record that can change what a resume does). */
  | 'unsafe record'
  /** The session already has a file here, and this is another one: a second rollout for one session id. */
  | 'second rollout'
  /** The file was not the length that was checked when the receiver opened it (the local CLI appended): nothing was written. */
  | 'file changed'
  /** A name on the way differs only by case from one the receiver already holds there: on a case-insensitive disk it is the same file. */
  | 'case collision';

export type ChunkResult =
  | { status: 'accepted'; size: number }
  /** Identical bytes were already there (a retry). Nothing was written. */
  | { status: 'duplicate'; size: number }
  /**
   * Nothing was written.
   * `recordType`: for an `unsafe record`, the `type` of the record that was refused (a name, never the line), so the host can log it.
   */
  | { status: 'refused'; reason: RefusalReason; detail?: string; recordType?: string }
  /**
   * **Not a refusal: bytes were written.** The receiver's own CLI appended to the file in the moment between the
   * receiver's last length check and the write, so the file now holds the CLI's line and this chunk's bytes together,
   * in an order neither machine ran (`detail` says which came first). The chunk cannot be taken back: nothing in
   * POSIX truncates "only if the file is still this long", and cutting the end could cut the CLI's line. So the
   * session is diverged here: a caller must not resume it, and carries the chat on as text.
   * `size` is the file's length now.
   */
  | { status: 'conflict'; size: number; detail: string };

export const EMPTY_SHA256 = createHash('sha256').digest('hex');

export const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Feed the first `length` bytes of a file into `hash`. */
export async function hashPrefix(file: string, length: number, hash: Hash = createHash('sha256')): Promise<Hash> {
  if (length <= 0) return hash;
  for await (const part of createReadStream(file, { start: 0, end: length - 1 })) hash.update(part as Buffer);
  return hash;
}

/** The part of a file from `start` for `length` bytes. */
export async function readRange(file: string, start: number, length: number): Promise<Buffer> {
  const out: Buffer[] = [];
  if (length > 0) for await (const part of createReadStream(file, { start, end: start + length - 1 })) out.push(part as Buffer);
  return Buffer.concat(out);
}

/**
 * Is this a path a session may name: relative, `/`-separated, no `..`, no
 * empty or `.` parts, no drive letter, backslash or NUL.
 */
export function isSafeRelativePath(path: string): boolean {
  if (!path || path.length > 1024 || path.startsWith('/') || /^[A-Za-z]:/.test(path)) return false;
  if (/[\\\0]/.test(path)) return false;
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && part.length <= 255);
}
