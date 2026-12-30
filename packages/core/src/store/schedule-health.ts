/**
 * Failure streak and back-off for automations. Node-free: the runner and the
 * desktop's Needs you row (renderer alias `@sideboard/schedule-health`) share it.
 */

/** Failures in a row before Needs you shows the job, or automatic runs back off (only ones that never started). */
export const SCHEDULE_FAILURE_STREAK_LIMIT = 3;

const BACKOFF_BASE_MS = 15 * 60_000;
const BACKOFF_MAX_MS = 6 * 60 * 60_000;

interface RunLike {
  at: string;
  error?: string;
  /** Still going: it says nothing about how the job is doing. */
  running?: object;
  /** Its prompt went in: an error is the turn's, not a failure to send or start. */
  promptSent?: boolean;
}

/** Newest-first runs that failed, up to the first success. */
export function scheduleFailureStreak(task: { runs?: readonly RunLike[] }): number {
  let streak = 0;
  for (const run of task.runs ?? []) {
    if (run.running) continue;
    if (!run.error?.trim()) break;
    streak += 1;
  }
  return streak;
}

/**
 * Newest-first fires whose prompt could not be sent or started: what slows the
 * timer. A turn that failed does not, and one still running has started.
 */
export function scheduleStartFailureStreak(task: { runs?: readonly RunLike[] }): number {
  let streak = 0;
  for (const run of task.runs ?? []) {
    if (run.running || run.promptSent || !run.error?.trim()) break;
    streak += 1;
  }
  return streak;
}

/** True when the job keeps failing and needs the person: Needs you lists it. */
export function scheduleNeedsAttention(task: {
  enabled: boolean;
  runs?: readonly RunLike[];
}): boolean {
  return task.enabled && scheduleFailureStreak(task) >= SCHEDULE_FAILURE_STREAK_LIMIT;
}

/** Wait after the newest failure: 15 minutes at the limit, doubling, at most 6 hours. */
export function scheduleBackoffMs(streak: number): number {
  if (streak < SCHEDULE_FAILURE_STREAK_LIMIT) return 0;
  const steps = streak - SCHEDULE_FAILURE_STREAK_LIMIT;
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(steps, 10));
}

/**
 * When the timer may fire this job on its own: its next run, pushed back after
 * repeated failures to send or start so it never retries tightly. Run now
 * ignores it. Null when `nextRunAt` is not a date.
 */
export function scheduleAutoFireAt(task: {
  nextRunAt: string;
  runs?: readonly RunLike[];
}): number | null {
  const next = new Date(task.nextRunAt).getTime();
  if (Number.isNaN(next)) return null;
  const wait = scheduleBackoffMs(scheduleStartFailureStreak(task));
  const newest = task.runs?.[0] ? new Date(task.runs[0].at).getTime() : Number.NaN;
  if (!wait || Number.isNaN(newest)) return next;
  return Math.max(next, newest + wait);
}
