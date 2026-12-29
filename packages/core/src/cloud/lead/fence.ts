import { detachedJobRefs, kill, pause, resume, treeOf, type ProcessOps, type ProcRef } from './process-tree.js';

/**
 * The Mac's fence (docs/system/self-hosted-cloud.md §25.3, F11): the timer and
 * the pause, run by the watchdog process. It trusts one thing to move its
 * deadline: a beat the cloud host answered, dated by when the Mac sent it. An
 * app that crashed, hung or lost the network sends none, and every armed
 * workspace is paused before the host's own, longer, clock can run out.
 */

/** Wall and monotonic time together: see {@link elapsedSince}. */
export type Stamp = { wall: number; mono: number };

/**
 * Elapsed time, by whichever clock says more. The monotonic one does not count
 * a Mac's sleep and the wall clock can be set back: the larger of the two only
 * ever pauses early, never late.
 */
export const elapsedSince = (now: Stamp, then: Stamp): number => Math.max(now.wall - then.wall, now.mono - then.mono);

export type FenceWorkspace = {
  /** The checkout's path, as the fence file keys it. */
  key: string;
  /** The leader number the host confirmed. */
  epoch: number;
  path: string;
  /** The running turns' process roots. */
  roots: ProcRef[];
};

export type Paused = { epoch: number; path: string; since: number; why: 'silent' | 'asleep'; procs: ProcRef[] };

export type FenceOptions = {
  ops: ProcessOps;
  now: () => Stamp;
  pauseAfterMs: number;
  /** Never signalled: the app, the watchdog. */
  protect: () => ReadonlySet<number>;
  /** After anything about what is paused changed. */
  changed: (paused: Record<string, Paused>) => void;
  /** What could not be ended: recorded before it leaves what is paused. */
  unended?: (procs: ProcRef[]) => void;
};

/** How often the armed trees are looked at, to remember a process before its parent exits. */
const TRACK_EVERY_MS = 3000;

export class Fence {
  private armed = new Map<string, FenceWorkspace>();
  private readonly paused = new Map<string, Paused>();
  private readonly seen = new Map<string, ProcRef[]>();
  private ref: Stamp | null = null;
  /** A sleep notice: an answer to anything sent before it says nothing about now. */
  private sleptAt = 0;
  private tracked = 0;

  constructor(private readonly opts: FenceOptions) {}

  get pausedEntries(): Record<string, Paused> {
    return Object.fromEntries(this.paused);
  }

  /** Nothing left to fence: an orphaned watchdog can go. */
  get idle(): boolean {
    return [...this.armed.keys()].every((key) => this.paused.has(key));
  }

  /** The whole set each time. A paused workspace stays paused until {@link resume} or {@link release} says otherwise. */
  arm(workspaces: FenceWorkspace[]): void {
    // With nothing armed the host had nothing it could take, so an old answer is no reason to pause at once.
    if (this.armed.size === 0 && this.paused.size === 0) this.ref = null;
    this.armed = new Map(workspaces.map((w) => [w.key, w]));
    for (const key of this.seen.keys()) if (!this.armed.has(key) && !this.paused.has(key)) this.seen.delete(key);
    this.ref ??= this.opts.now();
    this.tick();
  }

  /** The host answered a beat sent at `sent`. An older one than the last says nothing new. */
  answered(sent: Stamp): void {
    if (sent.wall <= this.sleptAt) return;
    if (!this.ref || sent.wall > this.ref.wall || sent.mono > this.ref.mono) this.ref = sent;
  }

  private overdue(): boolean {
    return this.ref !== null && elapsedSince(this.opts.now(), this.ref) >= this.opts.pauseAfterMs;
  }

  private refs(w: { path: string; roots?: ProcRef[] }, key: string): ProcRef[] {
    const known = new Map<number, ProcRef>();
    for (const r of [...(this.seen.get(key) ?? []), ...(w.roots ?? []), ...detachedJobRefs(this.opts.ops, w.path)]) known.set(r.pid, r);
    return [...known.values()];
  }

  private pauseOne(key: string, why: Paused['why']): boolean {
    const w = this.armed.get(key);
    const before = this.paused.get(key);
    const at = w ?? before;
    if (!at) return false;
    const procs = pause(this.opts.ops, this.refs({ path: at.path, roots: w?.roots }, key), this.opts.protect(), before?.procs ?? []);
    this.paused.set(key, before ? { ...before, procs } : { epoch: at.epoch, path: at.path, since: this.opts.now().wall, why, procs });
    return !before || procs.length !== before.procs.length;
  }

  /** The sleep notice: pause at once, whatever the clock says. */
  sleep(): void {
    this.sleptAt = this.opts.now().wall;
    this.pauseAll('asleep');
  }

  private pauseAll(why: Paused['why']): void {
    let changed = false;
    for (const key of new Set([...this.armed.keys(), ...this.paused.keys()])) changed = this.pauseOne(key, why) || changed;
    if (changed) this.opts.changed(this.pausedEntries);
  }

  tick(): void {
    // Paused ones are looked at again: a process that slipped in stops too.
    if (this.overdue()) return this.pauseAll('silent');
    let changed = false;
    for (const key of this.paused.keys()) changed = this.pauseOne(key, 'silent') || changed;
    if (changed) this.opts.changed(this.pausedEntries);
    this.track();
  }

  private track(): void {
    const now = this.opts.now().mono;
    if (now - this.tracked < TRACK_EVERY_MS) return;
    this.tracked = now;
    const watched = [...this.armed].filter(([key]) => !this.paused.has(key));
    if (watched.length === 0) return;
    const table = this.opts.ops.list();
    for (const [key, w] of watched) {
      this.seen.set(key, treeOf(table, this.refs(w, key), this.opts.protect()).map((p) => ({ pid: p.pid, started: p.started })));
    }
  }

  /**
   * Continue a paused workspace. Only on the number it was paused under, and
   * only while the deadline is not already past: an old answer resumes nothing.
   */
  resume(key: string, epoch: number): boolean {
    const held = this.paused.get(key);
    if (!held) return true;
    if (held.epoch !== epoch || this.overdue()) return false;
    // Paused for sleep: only an answer to something sent since says the host still has this Mac leading.
    if (held.why === 'asleep' && !(this.ref && this.ref.wall > this.sleptAt)) return false;
    resume(this.opts.ops, held.procs);
    this.paused.delete(key);
    this.opts.changed(this.pausedEntries);
    return true;
  }

  /** The person chose to keep working here: continue, and stop fencing this workspace. */
  keep(key: string): void {
    const held = this.paused.get(key);
    this.armed.delete(key);
    this.paused.delete(key);
    if (held) resume(this.opts.ops, held.procs);
    this.opts.changed(this.pausedEntries);
  }

  /** The cloud leads now: end everything paused here. */
  release(key: string): void {
    const held = this.paused.get(key);
    const w = this.armed.get(key);
    const path = held?.path ?? w?.path;
    // First: if this throws, the pause stays, and so does its line in `paused.json`.
    if (path !== undefined) this.endTrees([...(held?.procs ?? []), ...this.refs({ path, roots: w?.roots }, key)]);
    this.armed.delete(key);
    this.paused.delete(key);
    this.seen.delete(key);
    this.opts.changed(this.pausedEntries);
  }

  private endTrees(refs: ProcRef[]): void {
    const left = kill(this.opts.ops, refs, this.opts.protect());
    if (left.length) this.opts.unended?.(left);
  }

  /** End particular trees, paused or not: a chat that was stopped while paused. */
  end(refs: ProcRef[]): void {
    this.endTrees(refs);
    const gone = new Set(refs.map((r) => r.pid));
    for (const [key, held] of this.paused) this.paused.set(key, { ...held, procs: held.procs.filter((p) => !gone.has(p.pid)) });
    for (const [key, w] of this.armed) this.armed.set(key, { ...w, roots: w.roots.filter((r) => !gone.has(r.pid)) });
    this.opts.changed(this.pausedEntries);
  }
}
