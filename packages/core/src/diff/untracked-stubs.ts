import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import type { DiffFile } from '../types/thread.js';

/**
 * Line counts for new (untracked) files in a Changes list loaded without
 * patches, so a new file shows `A +N` like an edited one shows `M +N`.
 *
 * This runs in Electron's main process on every Changes refresh, so it never
 * blocks: reads are async, one refresh reads at most `budgetBytes` of files it
 * has not counted yet, and a file whose mtime and size are unchanged is never
 * read again. A file past the limits (binary, too large, past the file cap, or
 * past this refresh's budget) shows a bare `A`; a later refresh may count it.
 *
 * Symlinks are counted as git counts them, one line (the link's own path), and
 * never followed. A file is read only when its directory resolves inside the
 * checkout, and opened with O_NOFOLLOW.
 */
export type UntrackedCountLimits = {
  /** Files counted per refresh, in list order. */
  maxFiles: number;
  /** A larger file is not read. */
  maxFileBytes: number;
  /** Bytes read per refresh, across files not already counted. */
  budgetBytes: number;
};

export const UNTRACKED_COUNT_LIMITS: UntrackedCountLimits = {
  maxFiles: 200,
  maxFileBytes: 512 * 1024,
  budgetBytes: 2 * 1024 * 1024,
};

const CACHE_MAX = 4000;
const cache = new Map<string, { mtimeMs: number; size: number; lines: number }>();

/** Reads so far (tests check that an unchanged file is not read twice). */
export const untrackedCountReads = { files: 0 };

function remember(key: string, entry: { mtimeMs: number; size: number; lines: number }): void {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
}

function countLines(buf: Buffer): number {
  if (buf.length === 0) return 0;
  // Git treats a NUL in the first 8000 bytes as binary: no line count.
  if (buf.subarray(0, 8000).includes(0)) return 0;
  let lines = 0;
  for (const byte of buf) if (byte === 10) lines += 1;
  return buf[buf.length - 1] === 10 ? lines : lines + 1;
}

async function inside(root: string, dir: string, dirs: Map<string, boolean>): Promise<boolean> {
  const known = dirs.get(dir);
  if (known !== undefined) return known;
  let ok = false;
  try {
    const real = await realpath(dir);
    ok = real === root || real.startsWith(root + sep);
  } catch {
    ok = false;
  }
  dirs.set(dir, ok);
  return ok;
}

async function readNoFollow(abs: string, size: number): Promise<Buffer | null> {
  const handle = await open(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const buf = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buf, 0, size, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** Untracked files for a list loaded without patches: path, `A`, and the line count. */
export async function untrackedStubs(
  worktreePath: string,
  paths: string[],
  limits: UntrackedCountLimits = UNTRACKED_COUNT_LIMITS,
): Promise<DiffFile[]> {
  let root = worktreePath;
  try {
    root = await realpath(worktreePath);
  } catch {
    // Missing checkout: every count below fails closed to 0.
  }
  const dirs = new Map<string, boolean>();
  let budget = limits.budgetBytes;
  const out: DiffFile[] = [];
  for (const [index, path] of paths.entries()) {
    let additions = 0;
    if (index < limits.maxFiles) {
      const abs = join(worktreePath, path);
      try {
        const st = await lstat(abs);
        if (st.isSymbolicLink()) {
          additions = 1;
        } else if (st.isFile() && st.size > 0 && st.size <= limits.maxFileBytes) {
          const hit = cache.get(abs);
          if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
            additions = hit.lines;
          } else if (st.size <= budget && (await inside(root, dirname(abs), dirs))) {
            budget -= st.size;
            const buf = await readNoFollow(abs, st.size);
            untrackedCountReads.files += 1;
            additions = buf ? countLines(buf) : 0;
            remember(abs, { mtimeMs: st.mtimeMs, size: st.size, lines: additions });
          }
        }
      } catch {
        additions = 0;
      }
    }
    out.push({ path, status: 'A', patch: '', additions, deletions: 0 });
  }
  return out;
}
