import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  EMPTY_SHA256,
  hashPrefix,
  isSafeRelativePath,
  MAX_CHUNK_BYTES,
  readRange,
  type ChunkResult,
  type UploadChunk,
  type UploadState,
} from './append-only.js';

/**
 * The receiving side of the append-only mirror (docs/system/self-hosted-cloud.md §25.2).
 *
 * A chunk is accepted only if everything the receiver already holds is
 * exactly what the sender says came before it, so a sender can add to a
 * session but never rewrite it. A refused chunk writes nothing. A chunk whose
 * bytes are already there is a `duplicate`, so a retry after a lost answer is
 * harmless, and a file left half-written by a crash is finished by the same
 * chunk again: the check is on the bytes, not on any record of what was sent.
 *
 * Files are made under `root` and nowhere else. A path with `..`, an
 * absolute path, or a symlink anywhere along it is refused, and only a path
 * `opts.allow` names is written (a session folder may hold more than the
 * session: saved approvals, settings).
 *
 * One receiver process per root: writes to one file are serialized here, not
 * across processes.
 */

export interface AcceptOptions {
  /** Which relative paths this root takes at all. */
  allow?: (path: string) => boolean;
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

const refuse = (reason: Extract<ChunkResult, { status: 'refused' }>['reason'], detail?: string): ChunkResult => ({
  status: 'refused',
  reason,
  ...(detail ? { detail } : {}),
});

type Target = { full: string; size: number | null } | { refusal: ChunkResult };

/** Where `rel` lands under `root`, and how big it is if it exists. No directory or file on the way may be a link. */
async function resolveTarget(root: string, rel: string): Promise<Target> {
  await mkdir(root, { recursive: true });
  let current = await realpath(root);
  const parts = rel.split('/');
  for (const [i, part] of parts.entries()) {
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

async function appendAt(full: string, position: number, bytes: Uint8Array): Promise<void> {
  // O_NOFOLLOW: a link swapped in after the check above is not followed.
  const fh = await open(full, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    let written = 0;
    while (written < bytes.length) written += (await fh.write(bytes, written, bytes.length - written, position + written)).bytesWritten;
    await fh.sync();
  } finally {
    await fh.close();
  }
}

async function accept(root: string, chunk: UploadChunk): Promise<ChunkResult> {
  const target = await resolveTarget(root, chunk.path);
  if ('refusal' in target) return target.refusal;
  const { full, size } = target;
  const { offset, bytes } = chunk;

  if (size === null) {
    if (offset !== 0) return refuse('gap', `${chunk.path}: nothing here yet, chunk starts at ${offset}`);
    if (chunk.prefixSha256 !== EMPTY_SHA256) return refuse('changed prefix', `${chunk.path}: a new file has no earlier bytes`);
    if ((await createFile(full, bytes)) === 'created') return { status: 'accepted', size: bytes.length };
    return accept(root, chunk); // it appeared since: judge it as it is now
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
  await appendAt(full, size, bytes.subarray(overlap));
  return { status: 'accepted', size: offset + bytes.length };
}

export async function acceptChunk(root: string, chunk: UploadChunk, opts: AcceptOptions = {}): Promise<ChunkResult> {
  if (typeof chunk?.path !== 'string' || !isSafeRelativePath(chunk.path) || (opts.allow && !opts.allow(chunk.path))) {
    return refuse('bad path', typeof chunk?.path === 'string' ? chunk.path : undefined);
  }
  if (!Number.isSafeInteger(chunk.offset) || chunk.offset < 0 || !(chunk.bytes instanceof Uint8Array) || !/^[0-9a-f]{64}$/.test(String(chunk.prefixSha256))) {
    return refuse('bad chunk');
  }
  if (chunk.bytes.length > MAX_CHUNK_BYTES) return refuse('too large');
  return serialized(join(root, chunk.path), () => accept(root, chunk));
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
