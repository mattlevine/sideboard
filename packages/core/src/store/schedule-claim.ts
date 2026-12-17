import { editScheduleRow, type ScheduledTask } from './schedules.js';
import { computeNextRunAt } from './schedule-when.js';

/**
 * Claim the due occurrence before any slow work: advance `nextRunAt` (a one-shot
 * turns off) and stamp `pendingRun`. `recordScheduleRun` with the same
 * `firedAt` lands on the same next run and clears the claim.
 */
export function claimScheduleRun(
  id: string,
  at: Date = new Date(),
  pid: number = process.pid,
): ScheduledTask {
  const stamp = at.toISOString();
  const next = editScheduleRow(id, (prev) => ({
    ...prev,
    enabled: prev.when.kind === 'once' ? false : prev.enabled,
    nextRunAt:
      prev.when.kind === 'once' ? prev.nextRunAt : computeNextRunAt(prev.when, at).toISOString(),
    pendingRun: { at: stamp, pid, threadId: null },
    updatedAt: stamp,
  }));
  if (!next) throw new Error(`Automation not found: ${id}`);
  return next;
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
