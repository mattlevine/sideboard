import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { acceptChunk, receiverState, type AcceptOptions } from './accept-chunk.js';
import type { RefusalReason, SessionFile } from './append-only.js';
import { planUpload } from './upload-plan.js';
import { createReadStream } from 'node:fs';

/**
 * One session on one machine: the directory its files are under, and which.
 * The counterpart of `listSessionFiles`, with the root `sessionRoot` gives.
 */
export interface SessionSide {
  root: string;
  files: SessionFile[];
}

export type SessionOrder = 'same' | 'a-ahead' | 'b-ahead' | 'diverged';

/** How many leading bytes two files share. */
export async function commonPrefixLength(a: string, b: string): Promise<number> {
  const ia = createReadStream(a)[Symbol.asyncIterator]();
  const ib = createReadStream(b)[Symbol.asyncIterator]();
  let bufA: Buffer = Buffer.alloc(0);
  let bufB: Buffer = Buffer.alloc(0);
  let shared = 0;
  try {
    for (;;) {
      if (bufA.length === 0) bufA = ((await ia.next()).value as Buffer | undefined) ?? Buffer.alloc(0);
      if (bufB.length === 0) bufB = ((await ib.next()).value as Buffer | undefined) ?? Buffer.alloc(0);
      const n = Math.min(bufA.length, bufB.length);
      if (n === 0) return shared;
      for (let i = 0; i < n; i++) if (bufA[i] !== bufB[i]) return shared + i;
      shared += n;
      bufA = bufA.subarray(n);
      bufB = bufB.subarray(n);
    }
  } finally {
    await ia.return?.();
    await ib.return?.();
  }
}

/**
 * Which of two copies of a session is further on. A file one side lacks makes
 * that side ahead; a file where each holds bytes the other does not, or one
 * side is ahead in one file and the other in another, is `diverged`: both
 * sides ran turns from the same point.
 */
export async function compareSessions(a: SessionSide, b: SessionSide): Promise<SessionOrder> {
  const sizeA = new Map(a.files.map((f) => [f.path, f.size]));
  const sizeB = new Map(b.files.map((f) => [f.path, f.size]));
  let aAhead = false;
  let bAhead = false;
  for (const path of new Set([...sizeA.keys(), ...sizeB.keys()])) {
    const la = sizeA.get(path);
    const lb = sizeB.get(path);
    if (la === undefined) bAhead = true;
    else if (lb === undefined) aAhead = true;
    else {
      const shared = await commonPrefixLength(join(a.root, path), join(b.root, path));
      // Sizes come from the listing; the bytes decide where they meet.
      if (shared < Math.min(la, lb)) return 'diverged';
      if (la > lb) aAhead = true;
      else if (lb > la) bAhead = true;
    }
  }
  if (aAhead && bAhead) return 'diverged';
  return aAhead ? 'a-ahead' : bAhead ? 'b-ahead' : 'same';
}

export interface PushResult {
  accepted: number;
  duplicate: number;
  /** Paths a chunk was written to (the receiver's file is new or longer). */
  written: string[];
  refused: Array<{ path: string; reason: RefusalReason; detail?: string; recordType?: string }>;
  /**
   * Chunks whose bytes were written while the receiver's own CLI was writing to the same file (`conflict` in
   * `accept-chunk.ts`). Not refusals: the file holds both and nothing was undone. The push stops at the first.
   */
  conflicts: Array<{ path: string; detail: string }>;
}

/**
 * Send what `from` has beyond what `to` holds, through the same chunks a
 * relay would carry, and check each at the receiver. For two directories on
 * one machine (a test, a kept-aside copy) and as the model of the real
 * transport, which sends the same chunks one at a time.
 */
export async function pushSession(from: SessionSide, toRoot: string, opts: AcceptOptions): Promise<PushResult> {
  const result: PushResult = { accepted: 0, duplicate: 0, written: [], refused: [], conflicts: [] };
  const state = await receiverState(toRoot, from.files.map((f) => f.path));
  const plan = await planUpload(from.root, state, from.files);
  for (const path of plan.shrunk) result.refused.push({ path, reason: 'changed prefix', detail: 'shorter than the receiver\'s copy' });
  for (const chunk of plan.chunks) {
    const r = await acceptChunk(toRoot, chunk, opts);
    if (r.status === 'conflict') {
      // Bytes are in the file, after or before the CLI's line. Nothing more is sent: the session is no longer one to add to.
      result.written.push(chunk.path);
      result.conflicts.push({ path: chunk.path, detail: r.detail });
      break;
    }
    if (r.status === 'refused') result.refused.push({ path: chunk.path, reason: r.reason, ...(r.detail ? { detail: r.detail } : {}), ...(r.recordType ? { recordType: r.recordType } : {}) });
    else {
      result[r.status] += 1;
      if (r.status === 'accepted' && !result.written.includes(chunk.path)) result.written.push(chunk.path);
    }
  }
  return result;
}

export type AdoptOutcome =
  /** The receiver had none: now it has this one. */
  | 'installed'
  /** The receiver's copy was a start of this one: it now has the rest. */
  | 'fast-forwarded'
  /** Both sides ran turns from the same point and the receiver's copy stays: this one is kept apart, never installed. */
  | 'kept-aside'
  /** Nothing to do: the copies are the same, or the receiver is the one further on. */
  | 'unchanged'
  /**
   * The receiver refused part of the incoming session (`refused` names which and why). The session is not
   * installed: a fresh install or a replacement is undone, and a fast-forward stops where it was refused.
   * The chat keeps the session it had, and the other side's turns go into the next prompt as text.
   * `refused[].recordType` names the record type of an `unsafe record` refusal, for the host to log.
   */
  | 'refused'
  /**
   * The receiver's own CLI wrote to a session file while the incoming bytes were being appended to it, so the file
   * holds both, in an order neither machine ran (`conflicts` says where). Nothing is undone: taking the incoming
   * bytes back could take the CLI's line with them. The session has diverged: the caller must not resume it, and
   * the chat goes on from text, as for `refused`.
   */
  | 'conflict';

export interface AdoptResult {
  outcome: AdoptOutcome;
  /** Why `unchanged`: `same`, or `local-ahead`. Set when the order was compared. */
  order?: SessionOrder;
  /** Where the copy that lost a divergence is kept. The chat's turns from it go into the next prompt as text. */
  asideDir?: string;
  /** Anything the receiver refused. A refusal leaves that file as it was. */
  refused: PushResult['refused'];
  /** Set only with outcome `conflict`. */
  conflicts?: PushResult['conflicts'];
}

/**
 * Take another machine's copy of a session into this one's, by the rule in
 * §25.2. It never merges two files:
 *
 * - none here: installed; a start of the incoming one: fast-forwarded;
 * - the same, or ahead of the incoming one: unchanged;
 * - **diverged**: one side's session is kept and the other's is kept aside,
 *   in `asideDir`, never installed over. The leader's wins, which is the
 *   Mac's (`incomingLeads` says whether that is the incoming one). When it
 *   is, this side's files are moved into `asideDir` and the incoming ones
 *   installed in their place.
 * - **anything refused** (`accept` judges each chunk): `refused`, and an
 *   install that was begun is undone, so the receiver holds the session it
 *   had or none, never half of another.
 */
export async function adoptSession(o: {
  incoming: SessionSide;
  local: SessionSide;
  incomingLeads: boolean;
  /** A folder of this divergence's own, outside `local.root`. */
  asideDir: string;
  accept: AcceptOptions;
}): Promise<AdoptResult> {
  const undo = async (written: string[]) => {
    for (const path of written) await rm(join(o.local.root, path), { force: true });
  };
  const conflicted = (r: PushResult, order?: SessionOrder): AdoptResult => ({ outcome: 'conflict', ...(order ? { order } : {}), refused: r.refused, conflicts: r.conflicts });
  if (o.local.files.length === 0) {
    const r = await pushSession(o.incoming, o.local.root, o.accept);
    if (r.conflicts.length > 0) return conflicted(r);
    if (r.refused.length > 0) {
      await undo(r.written);
      return { outcome: 'refused', refused: r.refused };
    }
    return { outcome: 'installed', refused: [] };
  }
  const order = await compareSessions(o.incoming, o.local);
  if (order === 'same' || order === 'b-ahead') return { outcome: 'unchanged', order: order === 'same' ? 'same' : 'b-ahead', refused: [] };
  if (order === 'a-ahead') {
    const r = await pushSession(o.incoming, o.local.root, o.accept);
    if (r.conflicts.length > 0) return conflicted(r, order);
    return { outcome: r.refused.length > 0 ? 'refused' : 'fast-forwarded', order, refused: r.refused };
  }
  if (!o.incomingLeads) {
    const r = await pushSession(o.incoming, o.asideDir, o.accept);
    if (r.conflicts.length > 0) return conflicted(r, order);
    return { outcome: r.refused.length > 0 ? 'refused' : 'kept-aside', order, asideDir: o.asideDir, refused: r.refused };
  }
  const moved: string[] = [];
  for (const file of o.local.files) {
    const to = join(o.asideDir, file.path);
    await mkdir(dirname(to), { recursive: true });
    await rename(join(o.local.root, file.path), to);
    moved.push(file.path);
  }
  const r = await pushSession(o.incoming, o.local.root, o.accept);
  if (r.conflicts.length > 0) return conflicted(r, order); // not undone: the CLI's line is in the file
  if (r.refused.length > 0) {
    // Put this side's own session back where it was.
    await undo(r.written);
    for (const path of moved) await rename(join(o.asideDir, path), join(o.local.root, path));
    return { outcome: 'refused', order, refused: r.refused };
  }
  return { outcome: 'installed', order, asideDir: o.asideDir, refused: [] };
}
