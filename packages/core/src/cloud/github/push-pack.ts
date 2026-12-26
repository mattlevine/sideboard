import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';

/**
 * The commits in a push's pack, and whether an update only moves a branch
 * forward (docs/system/self-hosted-cloud.md §25.3). A receive-pack command says
 * only the old and new ids, and GitHub takes a non-fast-forward whose old id
 * matches, so a taken-over workspace's update is proved here: parents are
 * followed from the new commit until the old one.
 *
 * Every id is computed from the object's own bytes, so what a commit says its
 * parents are cannot be faked. Whatever cannot be read is left out, which only
 * ever ends in a refusal.
 */

export type PackLimits = { objects: number; objectBytes: number; inflatedBytes: number; commitBytes: number; commitTotalBytes: number };

export const PACK_LIMITS: PackLimits = {
  /** Objects in one pack. */
  objects: 100_000,
  /** One object, inflated. */
  objectBytes: 64 * 1024 * 1024,
  /** All of them: a small pack can inflate to far more than its own size. */
  inflatedBytes: 256 * 1024 * 1024,
  /** One commit: a larger one is not read. */
  commitBytes: 1024 * 1024,
  /** All commits kept to resolve deltas against; also the most held of deltas still waiting for a base. */
  commitTotalBytes: 32 * 1024 * 1024,
};

const COMMIT = 1;
const OFS_DELTA = 6;
const REF_DELTA = 7;

const bad = (why: string) => new Error(why);

/** `<size><instructions>` applied to `base` (gitformat-pack, "deltified representation"), or null when it is too large to be a commit. */
function applyDelta(base: Buffer, delta: Buffer, max: number): Buffer | null {
  let at = 0;
  const byte = () => {
    if (at >= delta.length) throw bad('a delta ends early');
    return delta[at++]!;
  };
  const size = () => {
    let n = 0;
    let scale = 1;
    for (;;) {
      const c = byte();
      n += (c & 0x7f) * scale;
      if (!(c & 0x80)) return n;
      scale *= 128;
      if (scale > 2 ** 42) throw bad('a delta size is too large');
    }
  };
  if (size() !== base.length) throw bad('a delta does not fit its base');
  const length = size();
  if (length > max) return null;
  const out = Buffer.alloc(length);
  let to = 0;
  while (at < delta.length) {
    const cmd = byte();
    if (cmd & 0x80) {
      let from = 0;
      let n = 0;
      for (let i = 0; i < 4; i++) if (cmd & (1 << i)) from += byte() * 2 ** (8 * i);
      for (let i = 0; i < 3; i++) if (cmd & (1 << (4 + i))) n += byte() * 2 ** (8 * i);
      n ||= 0x10000;
      if (from + n > base.length || to + n > length) throw bad('a delta copies outside its base');
      base.copy(out, to, from, from + n);
      to += n;
    } else {
      if (cmd === 0 || at + cmd > delta.length || to + cmd > length) throw bad('a delta inserts outside itself');
      delta.copy(out, to, at, at + cmd);
      at += cmd;
      to += cmd;
    }
  }
  if (to !== length) throw bad('a delta ends early');
  return out;
}

/** A commit's parents as git reads them: the `parent` lines straight after `tree`, and no others. */
function parentsOf(content: Buffer, hex: number): string[] | null {
  const text = content.toString('latin1');
  const tree = new RegExp(`^tree [0-9a-f]{${hex}}\n`).exec(text);
  if (!tree) return null;
  const parent = new RegExp(`parent ([0-9a-f]{${hex}})\n`, 'y');
  parent.lastIndex = tree[0].length;
  const out: string[] = [];
  for (let m = parent.exec(text); m; m = parent.exec(text)) out.push(m[1]!);
  return out;
}

/**
 * Each commit in a version 2 pack, by id, with its parents. `hex` is the
 * repository's id length (40, or 64 for SHA-256). Throws for a pack that
 * cannot be read or is past a limit.
 */
export async function packCommits(pack: Buffer, hex: number, limits: PackLimits = PACK_LIMITS): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (pack.length === 0) return out;
  const raw = hex / 2;
  const algorithm = hex === 64 ? 'sha256' : 'sha1';
  if (pack.length < 12 + raw || pack.toString('latin1', 0, 4) !== 'PACK' || ![2, 3].includes(pack.readUInt32BE(4))) throw bad('it is not a pack');
  const count = pack.readUInt32BE(8);
  if (count > limits.objects) throw bad('it has too many objects');
  const end = pack.length - raw;

  const byOffset = new Map<number, Buffer>();
  const byId = new Map<string, Buffer>();
  /** Deltas whose base is not yet known to be a commit, by the base's offset (`@n`) or id. */
  const waiting = new Map<string, { offset: number; delta: Buffer }[]>();
  let inflated = 0;
  let kept = 0;
  let held = 0;

  const settle = (first: number, content: Buffer) => {
    const queue = [{ offset: first, content }];
    for (let next = queue.pop(); next; next = queue.pop()) {
      kept += next.content.length;
      if (kept > limits.commitTotalBytes) throw bad('its commits are too large');
      const id = createHash(algorithm).update(`commit ${next.content.length}\0`).update(next.content).digest('hex');
      byOffset.set(next.offset, next.content);
      byId.set(id, next.content);
      const parents = parentsOf(next.content, hex);
      if (parents) out.set(id, parents);
      for (const key of [`@${next.offset}`, id]) {
        for (const d of waiting.get(key) ?? []) {
          const made = applyDelta(next.content, d.delta, limits.commitBytes);
          if (made) queue.push({ offset: d.offset, content: made });
        }
        waiting.delete(key);
      }
    }
  };

  let at = 12;
  const byte = () => {
    if (at >= end) throw bad('it ends early');
    return pack[at++]!;
  };
  for (let i = 0; i < count; i++) {
    // Inflating is synchronous: let the host serve others in between.
    if (i % 200 === 199) await new Promise((r) => setImmediate(r));
    const offset = at;
    let c = byte();
    const type = (c >> 4) & 7;
    let size = c & 0x0f;
    for (let scale = 16; c & 0x80; scale *= 128) {
      c = byte();
      size += (c & 0x7f) * scale;
      if (size > limits.objectBytes) throw bad('an object is too large');
    }
    let base: string | null = null;
    if (type === OFS_DELTA) {
      c = byte();
      let back = c & 0x7f;
      while (c & 0x80) {
        c = byte();
        back = (back + 1) * 128 + (c & 0x7f);
        if (back > pack.length) throw bad('a delta points outside the pack');
      }
      if (back === 0 || offset - back < 12) throw bad('a delta points outside the pack');
      base = `@${offset - back}`;
    } else if (type === REF_DELTA) {
      if (at + raw > end) throw bad('it ends early');
      base = pack.toString('hex', at, at + raw);
      at += raw;
    } else if (type < 1 || type > 4) throw bad('an object has no known type');
    inflated += size;
    if (inflated > limits.inflatedBytes) throw bad('it inflates to too much');
    // The declared size bounds the output; `bytesWritten` is how much of the pack the stream took.
    const read = inflateSync(pack.subarray(at, end), { info: true, maxOutputLength: Math.max(size, 1) }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    if (read.buffer.length !== size) throw bad('an object is not the size it says');
    at += read.engine.bytesWritten;

    if (type === COMMIT) {
      if (size <= limits.commitBytes) settle(offset, read.buffer);
    } else if (base !== null) {
      const known = base.startsWith('@') ? byOffset.get(Number(base.slice(1))) : byId.get(base);
      if (known) {
        const made = applyDelta(known, read.buffer, limits.commitBytes);
        if (made) settle(offset, made);
      } else if (size <= 2 * limits.commitBytes && held + size <= limits.commitTotalBytes) {
        // Most are deltas of files and trees, whose base never turns out to be a commit.
        held += size;
        const list = waiting.get(base) ?? [];
        list.push({ offset, delta: read.buffer });
        waiting.set(base, list);
      }
    }
  }
  if (at !== end) throw bad('bytes are left over');
  return out;
}

/** How far a walk goes, and how often it may ask GitHub. One budget for a whole push. */
export type WalkBudget = { commits: number; asks: number };
export const walkBudget = (): WalkBudget => ({ commits: 10_000, asks: 20 });

/**
 * Is `old` an ancestor of `tip` (or `tip` itself)? Follows the pack's commits;
 * where a parent is not in the pack GitHub already has it, and `onGithub` says
 * whether `old` is behind it. False for anything that cannot be established.
 */
export async function fastForwards(old: string, tip: string, commits: Map<string, string[]>, onGithub: (base: string, head: string) => Promise<boolean>, budget: WalkBudget = walkBudget()): Promise<boolean> {
  const queue = [tip];
  const seen = new Set(queue);
  const outside: string[] = [];
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i]!;
    if (id === old) return true;
    if (budget.commits-- <= 0) return false;
    const parents = commits.get(id);
    if (!parents) {
      outside.push(id);
      continue;
    }
    for (const p of parents) {
      if (seen.has(p)) continue;
      seen.add(p);
      queue.push(p);
    }
  }
  for (const id of outside) {
    if (budget.asks-- <= 0) return false;
    if (await onGithub(old, id)) return true;
  }
  return false;
}
