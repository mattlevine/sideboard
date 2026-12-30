import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ledgerFind, type Ledger } from '../host-ledger.js';
import type { FlyMachineState } from '../fly/fly-api.js';
import type { MachineEvent } from '../fly/fly-workspaces.js';

/**
 * The pool's durable accounting (docs/system/self-hosted-cloud.md §2.4, §2.7).
 *
 * **Usage checkpoints live in the host ledger**, which is signed, chained and
 * copied to the relay, so a restore cannot quietly forget used time. To keep
 * that copy small (the relay holds 2 MiB per host), the host appends one
 * checkpoint per **finished run** of a machine (`{m, at, ms, month}`: its last
 * stop event and its started time this month up to it) and one roll-up per
 * month. Nothing is appended while nothing changes, or while a machine runs:
 * running time is recomputed from Fly's events on every pass.
 *
 * **Continuity:** a machine's events must reach back to its latest
 * checkpoint (or to its creation when it has none). A history that does not,
 * or that Fly will not serve, is a gap: no lease is renewed until it closes.
 *
 * **Fly serves only the newest 50 events** (`FLY_EVENTS_LIMIT`; no cursor),
 * so a month's time is the latest checkpoint's (when it is this month's)
 * plus the started time Fly's events show after it (`meteredMs`), never a
 * sum over whatever history is still visible. Each pass checkpoints the
 * finished run, so the events after a checkpoint are one run's: far fewer
 * than 50. A machine that makes more than that between passes has a gap.
 *
 * **Restart state** (`pool-state.json` on the host volume): reservations,
 * the budget stop and the 80% notice. After a restart the pool admits
 * nothing and renews no lease until a fresh Fly read and a metering pass
 * have reconciled it, so a stale or missing file can only make it stricter.
 */

const validTime = (e: MachineEvent) => Number.isFinite(e.timestamp) && e.timestamp > 0;
const isStart = (e: MachineEvent) => e.status === 'started';

/** The index of the last event that matches, or -1. */
export function lastIndex(events: MachineEvent[], match: (e: MachineEvent) => boolean): number {
  for (let i = events.length - 1; i >= 0; i--) if (match(events[i]!)) return i;
  return -1;
}

/**
 * Fly's events, oldest first. Fly lists them newest first, and a list cut at 50
 * can hold several events in one millisecond (a stop and a restart). Only the
 * state after such a millisecond matters, and it must never be undercounted,
 * since the budget cap rests on it. A millisecond holding both a start and a
 * stop ends running when any of these says so:
 * - Fly's list order;
 * - the events' ids (ULIDs);
 * - the machine was running before it, or that state is not in the window (a
 *   running machine is stopped before it starts again; a `created` event
 *   means it was not running).
 * Otherwise it ends stopped. Its starts go last or first to match.
 */
export function orderEvents(newestFirst: MachineEvent[]): MachineEvent[] {
  const pos = new Map(newestFirst.map((e, i) => [e, i] as const));
  const sorted = [...newestFirst].sort((a, b) => a.timestamp - b.timestamp || pos.get(b)! - pos.get(a)!);
  const endsRunning = (g: MachineEvent[]) => g.filter((e) => isStart(e) || isStopEvent(e)).at(-1)?.status === 'started';
  const out: MachineEvent[] = [];
  let running: boolean | null = null;
  for (let i = 0; i < sorted.length; ) {
    let j = i + 1;
    while (j < sorted.length && sorted[j]!.timestamp === sorted[i]!.timestamp) j++;
    const group = sorted.slice(i, j);
    const starts = group.filter(isStart);
    const stops = group.filter(isStopEvent);
    // A machine is not running before it is created.
    if (group.some((e) => e.status === 'created')) running = false;
    if (starts.length > 0 && stops.length > 0) {
      const byId = group.every((e) => e.id) ? [...group].sort((a, b) => (a.id! < b.id! ? -1 : a.id! > b.id! ? 1 : 0)) : group;
      const up: boolean = endsRunning(group) || endsRunning(byId) || running !== false;
      const others = group.filter((e) => !isStart(e) && !isStopEvent(e));
      out.push(...others, ...(up ? [...stops, ...starts] : [...starts, ...stops]));
      running = up;
    } else {
      out.push(...group);
      if (starts.length > 0) running = true;
      else if (stops.length > 0) running = false;
    }
    i = j;
  }
  return out;
}

/** The sum of `started` intervals from `since` to `now`, over events already in order (`orderEvents`). */
function startedOrdered(ordered: MachineEvent[], since: number, now: number): number {
  let total = 0;
  let runningSince: number | null = null;
  for (const e of ordered) {
    if (isStart(e)) {
      if (runningSince === null) runningSince = e.timestamp;
    } else if (isStopEvent(e)) {
      if (runningSince !== null) total += Math.max(0, e.timestamp - Math.max(runningSince, since));
      runningSince = null;
    }
  }
  if (runningSince !== null) total += Math.max(0, now - Math.max(runningSince, since));
  return total;
}

/** The sum of `started` intervals from `since` to `now`, from Fly's events (newest first, as Fly lists them, or any order without ties). Null when the history cannot be trusted. */
export function startedMs(events: MachineEvent[], since: number, now: number): number | null {
  if (!events.every(validTime)) return null;
  return startedOrdered(orderEvents(events), since, now);
}

export type UsageCheckpoint = { machine: string; at: number; ms: number; month: number };

/**
 * The month's started time up to `now`: the checkpoint's time when it is in
 * this month, plus the started intervals after it. Null when the events do
 * not reach back to the checkpoint (or to creation), or cannot be trusted.
 */
export function meteredMs(events: MachineEvent[], cp: UsageCheckpoint | undefined, since: number, now: number): number | null {
  if (!events.every(validTime)) return null;
  if (!historyContinuous(events, cp)) return null;
  const ordered = orderEvents(events).filter((e) => e.timestamp <= now);
  if (!cp) return startedOrdered(ordered, since, now);
  // A checkpoint is the last stop in its millisecond, in this order: only what follows it adds time.
  const stop = lastIndex(ordered, (e) => e.timestamp === cp.at && isStopEvent(e));
  const after = stop >= 0 ? ordered.slice(stop + 1) : ordered.filter((e) => e.timestamp > cp.at || (e.timestamp === cp.at && isStart(e)));
  return (cp.month === since ? cp.ms : 0) + startedOrdered(after, Math.max(since, cp.at), now);
}

const STOPS = ['stopped', 'suspended', 'destroyed', 'exited', 'failed'];

export function isStopEvent(e: MachineEvent): boolean {
  return STOPS.includes(e.status);
}

/** The latest checkpoint per machine, from the ledger's `usage` entries. */
export function usageCheckpoints(ledger: Ledger): Map<string, UsageCheckpoint> {
  const out = new Map<string, UsageCheckpoint>();
  for (const e of ledgerFind(ledger, 'usage')) {
    const m = e.data.m;
    if (typeof m !== 'string') continue;
    out.set(m, { machine: m, at: Number(e.data.at), ms: Number(e.data.ms), month: Number(e.data.month) });
  }
  return out;
}

/** Months already rolled up (`{rollup: month, ms}`). */
export function rolledUpMonths(ledger: Ledger): Set<number> {
  return new Set(ledgerFind(ledger, 'usage').filter((e) => typeof e.data.rollup === 'number').map((e) => Number(e.data.rollup)));
}

/**
 * Do these events reach back to the checkpoint (or to the machine's creation)? They must hold the
 * checkpoint's stop, or something older: a window cut in the checkpoint's own millisecond may have
 * lost events of that millisecond, so it is a gap.
 */
export function historyContinuous(events: MachineEvent[], cp: UsageCheckpoint | undefined): boolean {
  if (events.length === 0) return false;
  if (cp) return events.some((e) => e.timestamp === cp.at && isStopEvent(e)) || Math.min(...events.map((e) => e.timestamp)) < cp.at;
  return events.some((e) => e.status === 'created');
}

export type PersistedReservation = { key: string; machineId: string | null; workspaceId: string; opId: string | null; at: number; unknown: boolean; /** A prompt run's machine (pool-runs.ts). */ run?: boolean };

export type PoolState = { v: 1; reservations: PersistedReservation[]; budgetStopped: number | null; warned80: number | null };

export class PoolStateFile {
  constructor(private readonly dir: string) {}

  private get path(): string {
    return join(this.dir, 'pool-state.json');
  }

  read(): PoolState {
    try {
      if (existsSync(this.path)) {
        const s = JSON.parse(readFileSync(this.path, 'utf8')) as PoolState;
        if (s.v === 1 && Array.isArray(s.reservations)) return s;
      }
    } catch {
      // unreadable: start strict, from Fly
    }
    return { v: 1, reservations: [], budgetStopped: null, warned80: null };
  }

  /** Set when the pool closes: a stopped host writes nothing. */
  closed = false;

  write(state: PoolState): void {
    if (this.closed) return;
    const tmp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

/**
 * The pool's view of each machine's state, which `max_running` counts. A
 * machine the pool destroyed stays out for good: a Fly answer that was in
 * flight when it was destroyed (an events read, a list, a get) cannot bring
 * its slot back. Fly never reuses a machine id.
 */
export class MachineStates extends Map<string, FlyMachineState> {
  private readonly gone = new Set<string>();

  override set(machineId: string, state: FlyMachineState): this {
    if (!this.gone?.has(machineId)) super.set(machineId, state);
    return this;
  }

  destroyed(machineId: string): void {
    this.gone.add(machineId);
    this.delete(machineId);
  }
}
