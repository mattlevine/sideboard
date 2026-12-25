import { createHash } from 'node:crypto';
import { open, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_CHUNK_BYTES, hashPrefix, MAX_CHUNK_BYTES, type SessionFile, type UploadChunk, type UploadState } from './append-only.js';

/**
 * The leading side's half of the append-only mirror (docs/system/self-hosted-cloud.md §25.2):
 * the bytes a file has grown by since the receiver last confirmed it, as
 * chunks the receiver can check against what it already holds.
 */

export interface UploadPlan {
  chunks: UploadChunk[];
  /**
   * Files shorter here than the receiver's copy, or that shrank while they were read (truncated or
   * rewritten under the plan). Nothing is sent for them: they are no longer an append.
   */
  shrunk: string[];
}

/** For a test to act at the moment a file could change under the plan. Not for callers. */
export interface PlanTestHooks {
  /** After a file was measured, before it is read. */
  beforeRead?: (path: string) => Promise<void>;
}

/**
 * A JSON-lines file grows by whole lines, and a chunk stops at a line end: a
 * reader that resumes from what has arrived never sees half a record. A line
 * still being written waits for the next plan. Other files go whole.
 */
const isLines = (path: string) => path.endsWith('.jsonl');

async function readAt(fh: Awaited<ReturnType<typeof open>>, offset: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const { bytesRead } = await fh.read(buf, got, length - got, offset + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return buf.subarray(0, got);
}

/**
 * Chunks for every file in `files` that has bytes beyond what `state` says
 * the receiver has (an empty file the receiver lacks gets an empty chunk, so
 * it exists there too). `root` is where the sender's `files` live.
 */
export async function planUpload(
  root: string,
  state: UploadState,
  files: SessionFile[],
  opts: { chunkBytes?: number; hooks?: PlanTestHooks } = {},
): Promise<UploadPlan> {
  const chunkBytes = Math.min(opts.chunkBytes ?? DEFAULT_CHUNK_BYTES, MAX_CHUNK_BYTES);
  const plan: UploadPlan = { chunks: [], shrunk: [] };
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const full = join(root, file.path);
    const known = state[file.path];
    const stat = await lstat(full).catch(() => null);
    if (!stat?.isFile()) continue;
    const limit = Math.min(file.size, stat.size);
    if (known !== undefined && known > limit) {
      plan.shrunk.push(file.path);
      continue;
    }
    let offset = known ?? 0;
    if (limit === 0 && known === undefined) {
      plan.chunks.push({ path: file.path, offset: 0, bytes: new Uint8Array(), prefixSha256: createHash('sha256').digest('hex') });
      continue;
    }
    if (offset >= limit) continue;
    await opts.hooks?.beforeRead?.(file.path);
    const prefix = await hashPrefix(full, offset);
    const fh = await open(full, 'r');
    const planned = plan.chunks.length;
    let shrank = false;
    // A read that returns less than was asked for, before the length measured a moment ago, found the file cut short.
    const read = async (at: number, want: number) => {
      const got = await readAt(fh, at, want);
      if (got.length < want) shrank = true;
      return got;
    };
    try {
      while (offset < limit && !shrank) {
        let bytes = await read(offset, Math.min(chunkBytes, limit - offset));
        if (isLines(file.path) && !shrank) {
          let end = bytes.lastIndexOf(0x0a);
          // One line longer than a chunk: read on to its end, as far as the receiver takes.
          while (end < 0 && !shrank && offset + bytes.length < limit && bytes.length < MAX_CHUNK_BYTES) {
            bytes = await read(offset, Math.min(MAX_CHUNK_BYTES, bytes.length * 2, limit - offset));
            end = bytes.lastIndexOf(0x0a);
          }
          if (end < 0 && offset + bytes.length >= limit) break; // a line still being written
          if (end >= 0) bytes = bytes.subarray(0, end + 1);
        }
        if (shrank || bytes.length === 0) break;
        plan.chunks.push({ path: file.path, offset, bytes, prefixSha256: prefix.copy().digest('hex') });
        prefix.update(bytes);
        offset += bytes.length;
      }
      if (shrank) {
        // Truncated under the plan: what was read of it may no longer be what is there, so none of it is sent.
        plan.chunks.length = planned;
        plan.shrunk.push(file.path);
      }
    } finally {
      await fh.close();
    }
  }
  return plan;
}
