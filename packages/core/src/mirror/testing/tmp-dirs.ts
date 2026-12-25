import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import { sha256, type UploadChunk } from '../append-only.js';

/** Scratch folders for a test file, removed after each test. */
export function useTmpDirs(): () => Promise<string> {
  const made: string[] = [];
  afterEach(async () => {
    await Promise.all(made.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });
  return async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'sb-mirror-')));
    made.push(dir);
    return dir;
  };
}

/** A chunk of `text` that follows `before`, as a sender holding `before + text` would cut it. */
export const chunkOf = (path: string, before: string, text: string): UploadChunk => ({
  path,
  offset: Buffer.byteLength(before),
  bytes: Buffer.from(text),
  prefixSha256: sha256(Buffer.from(before)),
});

/** Every file and folder under `dir`, as relative paths. */
export async function tree(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string, prefix: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      out.push(`${prefix}${e.name}${e.isDirectory() ? '/' : ''}`);
      if (e.isDirectory()) await walk(join(d, e.name), `${prefix}${e.name}/`);
    }
  };
  await walk(dir, '');
  return out.sort();
}
