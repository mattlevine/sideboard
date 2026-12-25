import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, realpath, rename, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  EMPTY_SHA256,
  hashPrefix,
  isSafeRelativePath,
  MAX_CHUNK_BYTES,
  readRange,
  type ChunkResult,
  type RefusalReason,
  type UploadChunk,
  type UploadState,
} from './append-only.js';

/**
 * The receiving side of the append-only mirror (docs/system/self-hosted-cloud.md §25.2).
 *
 * A chunk is accepted only if everything the receiver already holds is
 * exactly what the sender says came before it, so a sender can add to a
 * session but never rewrite it. A refused chunk writes nothing (one exception,
 * below: `conflict`, which is not a refusal). A chunk whose
 * bytes are already there is a `duplicate`, so a retry after a lost answer is
 * harmless, and a file left half-written by a crash is finished by the same
 * chunk again: the check is on the bytes, not on any record of what was sent.
 *
 * Files are made under `root` and nowhere else. A path with `..`, an
 * absolute path, or a symlink anywhere along it is refused, and only a path
 * `opts.allow` names is written (a session folder may hold more than the
 * session: saved approvals, settings). `opts.check` sees the bytes before
 * anything is written (`session-accept.ts` is the one for sessions).
 *
 * An append never overwrites: the file is opened `O_APPEND` and written
 * without a position, so a line the local CLI adds while a chunk is being
 * written lands before the chunk's bytes, not under them. The size is read on
 * the same handle just before the write: a file that is not the length that
 * was checked is refused (`file changed`) and nothing is written.
 *
 * What cannot be closed is the moment between that read and the write itself
 * (microseconds, and the CLI does not take any lock we could take): if the CLI
 * appends then, the chunk's bytes land after its line. The receiver reads the
 * file back to see, and says `conflict`, not `refused`, because bytes *were*
 * written. They are not taken back: POSIX has no "truncate only if the file is
 * still this long", so a cut to where it was before the chunk could cut the
 * CLI's next line too, and the CLI's line is the one that must never be lost.
 * A caller treats `conflict` as a session that has diverged and goes on from
 * text (`session-adopt.ts` does: outcome `conflict`).
 *
 * A name on the way that differs only by case from one already held there is
 * refused (`case collision`): on a case-insensitive disk (the Mac's) it is the
 * same file, and a check by exact name would have been skipped for it. This
 * is judged on the names listed, not on what the disk does, so it holds on a
 * case-sensitive disk too.
 *
 * One receiver process per root: writes to one file are serialized here, not
 * across processes.
 */

export interface ChunkCheck {
  /** The root the chunk is for. */
  root: string;
  /** The chunk's relative path. */
  path: string;
  /** Where in the file the bytes belong. */
  offset: number;
  bytes: Uint8Array;
}

export interface AcceptOptions {
  /**
   * Which relative paths this root takes at all. Required: a receiver with no
   * say over its paths would write whatever a sender names.
   */
  allow: (path: string) => boolean;
  /**
   * What the bytes of a chunk may be, judged before anything is written: a
   * reason to refuse, or null. Required, for the same reason; a root with
   * nothing to say passes `async () => null`.
   */
  check: (chunk: ChunkCheck) => Promise<{ reason: RefusalReason; detail?: string; recordType?: string } | null>;
  /** Chunks whose paths give the same key are judged one after another (default: one key per path). */
  serializeBy?: (path: string) => string;
  /** For a test to run code between the steps of a write; used when `acceptChunk` is not given hooks of its own. Not for callers. */
  hooks?: AcceptTestHooks;
}

/** Hooks for a test to run code at the two moments a concurrent writer could get in. Not for callers. */
export interface AcceptTestHooks {
  /** After the chunk was checked against the file, before it is opened. */
  beforeOpen?: (full: string) => Promise<void>;
  /** After the size was read on the handle, before the write. */
  beforeWrite?: (full: string) => Promise<void>;
  /** After the write, before the file is read back. */
  afterWrite?: (full: string) => Promise<void>;
}

const queues = new Map<string, Promise<unknown>>();

/** Run `task` after every earlier task for the same key. */
function serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(task, task);
  const tail = run.catch(() => undefined);
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}

const refuse = (reason: RefusalReason, detail?: string, recordType?: string): ChunkResult => ({
  status: 'refused',
  reason,
  ...(detail ? { detail } : {}),
  ...(recordType ? { recordType } : {}),
});

type Target = { full: string; size: number | null } | { refusal: ChunkResult };

/** Two names a case-insensitive disk (or Unicode-normalizing one) would not tell apart. */
export const foldedName = (name: string): string => name.normalize('NFD').toLowerCase();

/** The name in `dir` that is `part` but for case or Unicode form, if there is one. */
async function lookalike(dir: string, part: string): Promise<string | null> {
  const key = foldedName(part);
  const names = await readdir(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return [] as string[];
    throw e;
  });
  return names.find((n) => n !== part && foldedName(n) === key) ?? null;
}

/** Where `rel` lands under `root`, and how big it is if it exists. No directory or file on the way may be a link. */
async function resolveTarget(root: string, rel: string): Promise<Target> {
  await mkdir(root, { recursive: true });
  let current = await realpath(root);
  const parts = rel.split('/');
  for (const [i, part] of parts.entries()) {
    const near = await lookalike(current, part);
    if (near !== null) return { refusal: refuse('case collision', `${parts.slice(0, i).concat(part).join('/')} is ${near} here, but for case`) };
    current = join(current, part);
    const stat = await lstat(current).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return null;
      throw e;
    });
    if (!stat) return { full: join(current, ...parts.slice(i + 1)), size: null };
    if (stat.isSymbolicLink()) return { refusal: refuse('symlink', parts.slice(0, i + 1).join('/')) };
    const last = i === parts.length - 1;
    if (last ? !stat.isFile() : !stat.isDirectory()) return { refusal: refuse('bad path', `${parts.slice(0, i + 1).join('/')} is not a ${last ? 'file' : 'folder'}`) };
    if (last) return { full: current, size: stat.size };
  }
  return { refusal: refuse('bad path') };
}

async function syncDir(dir: string): Promise<void> {
  const fh = await open(dir, 'r').catch(() => null);
  await fh?.sync().catch(() => undefined);
  await fh?.close().catch(() => undefined);
}

/** A new file, whole or not at all: written beside it, flushed, then linked into place (never over a file that appeared meanwhile). */
async function createFile(full: string, bytes: Uint8Array): Promise<'created' | 'exists'> {
  await mkdir(dirname(full), { recursive: true });
  const tmp = join(dirname(full), `.${basename(full)}.${randomBytes(6).toString('hex')}.part`);
  const fh = await open(tmp, 'wx', 0o600);
  try {
    await fh.write(bytes);
    await fh.sync();
  } finally {
    await fh.close();
  }
  try {
    await link(tmp, full);
    return 'created';
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return 'exists';
    // A file system without hard links: rename, which is as whole as a link, if nothing is there.
    if (await lstat(full).then(() => true, () => false)) return 'exists';
    await rename(tmp, full);
    return 'created';
  } finally {
    await unlink(tmp).catch(() => undefined);
    await syncDir(dirname(full));
  }
}

/**
 * Add `bytes` to the end of a file that was `expected` bytes long when the
 * chunk was checked. Opened for append and written without a position, so it
 * cannot overwrite a byte; refused, with nothing written, when the file is not
 * the length that was checked. If the file is longer after the write than it
 * should be, something else wrote in the same moment: `conflict` (see above).
 */
async function appendChecked(full: string, expected: number, bytes: Uint8Array, hooks: AcceptTestHooks): Promise<ChunkResult | null> {
  await hooks.beforeOpen?.(full);
  // O_NOFOLLOW: a link swapped in after the check above is not followed.
  const fh = await open(full, constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = (await fh.stat()).size;
    if (before !== expected) return refuse('file changed', `${basename(full)}: was ${expected} bytes when checked, ${before} when opened`);
    await hooks.beforeWrite?.(full);
    let written = 0;
    while (written < bytes.length) written += (await fh.write(bytes, written, bytes.length - written)).bytesWritten;
    await fh.sync();
    await hooks.afterWrite?.(full);
    const after = (await fh.stat()).size;
    if (after === expected + bytes.length) return null;
    return { status: 'conflict', size: after, detail: `${basename(full)}: ${await describeConflict(fh, expected, bytes, after)}` };
  } finally {
    await fh.close();
  }
}

/** Where this chunk's bytes are in a file that is not the length they should have made it. */
async function describeConflict(fh: FileHandle, expected: number, bytes: Uint8Array, after: number): Promise<string> {
  const had = `was ${expected} bytes, now ${after}, after ${bytes.length} were written`;
  if (after < expected + bytes.length) return `${had}: it is shorter than the chunk makes it, so another writer cut it; nothing was taken back`;
  const at = Buffer.alloc(bytes.length);
  const { bytesRead } = await fh.read(at, 0, bytes.length, expected);
  const inPlace = bytesRead === bytes.length && at.equals(bytes);
  return inPlace
    ? `${had}: the chunk is where it belongs and a line from this machine's own CLI follows it; neither was taken back`
    : `${had}: a line from this machine's own CLI came in first and the chunk follows it; neither was taken back`;
}

async function accept(root: string, chunk: UploadChunk, hooks: AcceptTestHooks): Promise<ChunkResult> {
  const target = await resolveTarget(root, chunk.path);
  if ('refusal' in target) return target.refusal;
  const { full, size } = target;
  const { offset, bytes } = chunk;

  if (size === null) {
    if (offset !== 0) return refuse('gap', `${chunk.path}: nothing here yet, chunk starts at ${offset}`);
    if (chunk.prefixSha256 !== EMPTY_SHA256) return refuse('changed prefix', `${chunk.path}: a new file has no earlier bytes`);
    if ((await createFile(full, bytes)) === 'created') return { status: 'accepted', size: bytes.length };
    return accept(root, chunk, hooks); // it appeared since: judge it as it is now
  }
  if (size < offset) return refuse('gap', `${chunk.path}: have ${size}, chunk starts at ${offset}`);
  if ((await hashPrefix(full, offset).then((h) => h.digest('hex'))) !== chunk.prefixSha256) {
    return refuse('changed prefix', `${chunk.path}: the first ${offset} bytes differ`);
  }
  // What overlaps what is there (a retry, or a file a crash cut short) must be the same bytes.
  const overlap = Math.min(size - offset, bytes.length);
  if (overlap > 0 && !Buffer.from(bytes.subarray(0, overlap)).equals(await readRange(full, offset, overlap))) {
    return refuse('changed prefix', `${chunk.path}: bytes ${offset} to ${offset + overlap} differ`);
  }
  if (overlap === bytes.length) return { status: 'duplicate', size };
  const failed = await appendChecked(full, size, bytes.subarray(overlap), hooks);
  return failed ?? { status: 'accepted', size: offset + bytes.length };
}

export async function acceptChunk(root: string, chunk: UploadChunk, opts: AcceptOptions, hooks: AcceptTestHooks = opts.hooks ?? {}): Promise<ChunkResult> {
  if (typeof chunk?.path !== 'string' || !isSafeRelativePath(chunk.path) || !opts.allow(chunk.path)) {
    return refuse('bad path', typeof chunk?.path === 'string' ? chunk.path : undefined);
  }
  if (!Number.isSafeInteger(chunk.offset) || chunk.offset < 0 || !(chunk.bytes instanceof Uint8Array) || !/^[0-9a-f]{64}$/.test(String(chunk.prefixSha256))) {
    return refuse('bad chunk');
  }
  if (chunk.bytes.length > MAX_CHUNK_BYTES) return refuse('too large');
  return serialized(join(root, opts.serializeBy?.(chunk.path) ?? chunk.path), async () => {
    const bad = await opts.check({ root, path: chunk.path, offset: chunk.offset, bytes: chunk.bytes });
    return bad ? refuse(bad.reason, bad.detail, bad.recordType) : accept(root, chunk, hooks);
  });
}

/** What `root` holds of `paths`, in the form a sender plans from. A link or a non-file counts as absent. */
export async function receiverState(root: string, paths: string[]): Promise<UploadState> {
  const state: UploadState = {};
  for (const path of paths) {
    if (!isSafeRelativePath(path)) continue;
    const stat = await lstat(join(root, path)).catch(() => null);
    if (stat?.isFile()) state[path] = stat.size;
  }
  return state;
}
