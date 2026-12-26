import { mgit, mgitBytes, type GitCtx } from './git.js';
import type { TreeChange } from './tree-ops.js';

const POINTER = 'version https://git-lfs.github.com/spec/v1\n';
/** A pointer file is smaller than this, by the LFS spec. */
const POINTER_MAX = 1024;

/** The paths among `changes` whose incoming version is a Git LFS pointer. Read from the objects: nothing runs. */
export async function lfsAmong(store: GitCtx, changes: TreeChange[]): Promise<string[]> {
  const files = changes.flatMap((c) => (c.b?.mode.startsWith('100') ? [{ path: c.path, sha: c.b.sha }] : []));
  if (!files.length) return [];
  const sizes = await mgit(store, ['cat-file', '--batch-check'], { input: `${files.map((f) => f.sha).join('\n')}\n` });
  const answers = sizes.stdout.split('\n');
  const small = files.filter((_, i) => Number(answers[i]?.split(' ')[2]) < POINTER_MAX);
  if (!small.length) return [];
  const batch = await mgitBytes(store, ['cat-file', '--batch'], { input: `${small.map((f) => f.sha).join('\n')}\n` });
  const out: string[] = [];
  // Each answer is "<sha> blob <size>\n<content>\n"; sizes are in bytes.
  let at = 0;
  for (const file of small) {
    const eol = batch.indexOf(0x0a, at);
    const size = Number(batch.subarray(at, eol).toString().split(' ')[2]);
    if (batch.subarray(eol + 1, eol + 1 + size).toString('utf8').startsWith(POINTER)) out.push(file.path);
    at = eol + 1 + size + 1;
  }
  return out;
}
