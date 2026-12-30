import { computeNextRunAt, parseDurationMs, type ScheduleWhen } from '../../store/schedule-when.js';
import type { AutomationTimes } from '../automation/wire.js';

/** The due times the claim layer keeps (host-automation-lead.ts). */

/** A one-time job first seen this long past its time was the Mac's to run. */
const ONCE_GRACE_MS = 2 * 60_000;

/** How early a run may have been and still be the occurrence: the Mac's own reckoning is not the host's. */
export function slack(times: AutomationTimes, when: ScheduleWhen): number {
  const every = when.kind === 'every' ? parseDurationMs(when.every) : null;
  return Math.min(times.missedAfterMs, every ? Math.max(every, times.minIntervalMs) / 2 : Infinity);
}

/** Move the schedule past the occurrence a claim took; `due` null is Run now. */
export function advance(times: AutomationTimes, tracked: { due: number | null }, when: ScheduleWhen, due: number | null, at: number): void {
  if (when.kind === 'once') {
    tracked.due = null;
    return;
  }
  // Run now restarts an interval, and leaves a clock job's next time where it is.
  if (due === null && when.kind !== 'every') return;
  tracked.due = after(times, when, Math.max(at, due ?? at), due ?? at);
}

/** The first time after `from` that is not within the minimum interval of `last`. */
function after(times: AutomationTimes, when: ScheduleWhen, from: number, last: number): number | null {
  if (when.kind === 'ticket-assigned' || when.kind === 'once') return null;
  const min = times.minIntervalMs;
  try {
    if (when.kind === 'every') {
      const every = parseDurationMs(when.every);
      return every ? from + Math.max(every, min) : null;
    }
    return computeNextRunAt(when, new Date(Math.max(from, last + min - 1000))).getTime();
  } catch {
    return null;
  }
}

export function firstDue(times: AutomationTimes, when: ScheduleWhen, now: number): number | null {
  if (when.kind === 'once') {
    const at = new Date(when.at).getTime();
    return at > now - ONCE_GRACE_MS ? at : null;
  }
  // No minimum on the first: it has not fired here yet.
  if (when.kind === 'every') return after(times, when, now, now);
  return after(times, when, now, now - times.minIntervalMs);
}
