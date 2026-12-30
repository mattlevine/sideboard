import { editScheduleRow, type ScheduledTask } from './schedules.js';
import { computeNextRunAt } from './schedule-when.js';

/**
 * Claim the due occurrence before any slow work: advance `nextRunAt` (a one-shot
 * turns off) and stamp `pendingRun`. `recordScheduleRun` keeps that next run
 * and clears the claim.
 *
 * `dueAt` is the occurrence a due timer is firing. The timer may fire up to a
 * second before it by the wall clock, so the next run is computed from the
 * later of the two: computed from `at` alone it would be this same occurrence,
 * and the re-arm would fire it again. Run now passes none: an early manual run
 * leaves the next occurrence in place.
 */
export function claimScheduleRun(
  id: string,
  at: Date = new Date(),
  pid: number = process.pid,
  dueAt: Date | null = null,
): ScheduledTask {
  const stamp = at.toISOString();
  const next = editScheduleRow(id, (prev) => ({
    ...prev,
    enabled: prev.when.kind === 'once' ? false : prev.enabled,
    nextRunAt: claimedNextRunAt(prev, at, dueAt),
    pendingRun: { at: stamp, pid, threadId: null },
    updatedAt: stamp,
  }));
  if (!next) throw new Error(`Automation not found: ${id}`);
  return next;
}

/**
 * Move past an occurrence the person's cloud ran (schedule-gate.ts): no run
 * here, so no run row. A one-shot turns off.
 */
export function skipScheduleRun(id: string, at: Date = new Date(), dueAt: Date | null = null): void {
  editScheduleRow(id, (prev) => ({
    ...prev,
    enabled: prev.when.kind === 'once' ? false : prev.enabled,
    nextRunAt: claimedNextRunAt(prev, at, dueAt),
    updatedAt: at.toISOString(),
  }));
}

/**
 * The next run a claim writes. A clock job (cron, weekly) never moves back
 * before its stored next run: when an early due fire already moved past today's
 * occurrence, a Run now a moment later must not bring it back to fire again.
 * When the stored run is not later, this is the run computed from the fire, so
 * an early Run now still leaves the next due occurrence in place. An interval
 * job restarts its interval from the fire.
 */
function claimedNextRunAt(prev: ScheduledTask, at: Date, dueAt: Date | null): string {
  if (prev.when.kind === 'once') return prev.nextRunAt;
  const from = dueAt && dueAt.getTime() > at.getTime() ? dueAt : at;
  const next = computeNextRunAt(prev.when, from);
  const clock = prev.when.kind === 'cron' || prev.when.kind === 'weekly';
  const stored = new Date(prev.nextRunAt).getTime();
  return clock && stored > next.getTime() ? prev.nextRunAt : next.toISOString();
}

/** Remember the fresh chat a claimed fire opened, so a crash can clean it up. */
export function noteScheduleRunChat(id: string, threadId: string): void {
  editScheduleRow(id, (prev) =>
    prev.pendingRun ? { ...prev, pendingRun: { ...prev.pendingRun, threadId } } : null,
  );
}

/** Drop this process's claim when no result cleared it (the job was deleted, or a path wrote no run). */
export function releaseScheduleClaim(id: string, pid: number = process.pid): void {
  editScheduleRow(id, (prev) =>
    prev.pendingRun?.pid === pid ? { ...prev, pendingRun: null } : null,
  );
}
