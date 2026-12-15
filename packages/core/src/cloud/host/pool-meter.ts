import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ledgerFind, type Ledger } from '../host-ledger.js';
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

/** The sum of `started` intervals from `since` to `now`, from Fly's events (any order). Null when the history cannot be trusted. */
export function startedMs(events: MachineEvent[], since: number, now: number): number | null {
  const sorted = [...events].sort((a, b) => a.timestamp - b.timestamp);
  let total = 0;
  let runningSince: number | null = null;
  for (const e of sorted) {
    if (!Number.isFinite(e.timestamp) || e.timestamp <= 0) return null;
    if (e.status === 'started') {
      if (runningSince === null) runningSince = e.timestamp;
    } else if (['stopped', 'suspended', 'destroyed', 'exited', 'failed'].includes(e.status)) {
      if (runningSince !== null) total += Math.max(0, e.timestamp - Math.max(runningSince, since));
      runningSince = null;
    }
  }
  if (runningSince !== null) total += Math.max(0, now - Math.max(runningSince, since));
  return total;
}

export type UsageCheckpoint = { machine: string; at: number; ms: number; month: number };

/**
 * The month's started time up to `now`: the checkpoint's time when it is in
 * this month, plus the started intervals after it. Null when the events do
 * not reach back to the checkpoint (or to creation), or cannot be trusted.
 */
export function meteredMs(events: MachineEvent[], cp: UsageCheckpoint | undefined, since: number, now: number): number | null {
  if (events.some((e) => !Number.isFinite(e.timestamp) || e.timestamp <= 0)) return null;
  if (!historyContinuous(events, cp)) return null;
  const upToNow = events.filter((e) => e.timestamp <= now);
  if (!cp) return startedMs(upToNow, since, now);
  // A checkpoint is a stop: the machine was stopped at `cp.at`, so only later events add time. An event in the
  // same millisecond is later when Fly lists it before that stop (Fly lists newest first).
  const stop = upToNow.findIndex((e) => e.timestamp === cp.at && isStopEvent(e));
  const after = startedMs(upToNow.filter((e, i) => e.timestamp > cp.at || (e.timestamp === cp.at && i < stop)), Math.max(since, cp.at), now);
  if (after === null) return null;
  return (cp.month === since ? cp.ms : 0) + after;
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

export type PersistedReservation = { key: string; machineId: string | null; workspaceId: string; opId: string | null; at: number; unknown: boolean };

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
