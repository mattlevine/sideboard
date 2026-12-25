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
  /** Files shorter here than the receiver's copy. Nothing is sent for them: they are no longer an append. */
  shrunk: string[];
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
  opts: { chunkBytes?: number } = {},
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
    const prefix = await hashPrefix(full, offset);
    const fh = await open(full, 'r');
    try {
      while (offset < limit) {
        let bytes = await readAt(fh, offset, Math.min(chunkBytes, limit - offset));
        if (isLines(file.path)) {
          let end = bytes.lastIndexOf(0x0a);
          // One line longer than a chunk: read on to its end, as far as the receiver takes.
          while (end < 0 && offset + bytes.length < limit && bytes.length < MAX_CHUNK_BYTES) {
            bytes = await readAt(fh, offset, Math.min(MAX_CHUNK_BYTES, bytes.length * 2, limit - offset));
            end = bytes.lastIndexOf(0x0a);
          }
          if (end < 0 && offset + bytes.length >= limit) break; // a line still being written
          if (end >= 0) bytes = bytes.subarray(0, end + 1);
        }
        if (bytes.length === 0) break;
        plan.chunks.push({ path: file.path, offset, bytes, prefixSha256: prefix.copy().digest('hex') });
        prefix.update(bytes);
        offset += bytes.length;
      }
    } finally {
      await fh.close();
    }
  }
  return plan;
}
