/** How long the watch of an automation waits before it says something (docs/system/cloud-automations-alerts.md). */
import { computeNextRunAt, parseDurationMs, type ScheduleWhen } from '../../store/schedule-when.js';

export type AlertTimes = {
  /** How often the watch looks. */
  checkMs: number;
  /** A set that has not arrived for this long is behind, not just on its way. */
  behindAfterMs: number;
  /** A stopped or behind alert is raised again this often while it lasts. */
  repeatMs: number;
  /** No watch is stopped sooner than this after it last counted. */
  stoppedMinMs: number;
  /** A gap this long between two looks of one process is time the host did not run. */
  gapMs: number;
  /** The relay is told to expect the next check-in within this. */
  deadlineMs: number;
};

export const ALERT_TIMES: AlertTimes = {
  checkMs: 60_000,
  behindAfterMs: 5 * 60_000,
  repeatMs: 24 * 3_600_000,
  stoppedMinMs: 15 * 60_000,
  gapMs: 5 * 60_000,
  deadlineMs: 15 * 60_000,
};

/**
 * When a watch counts as stopped: three intervals after `since`, and 15 minutes
 * at least. A one-time job, 15 minutes past due. Null: never.
 */
export function stoppedAt(when: ScheduleWhen, since: number, counted: boolean, minMs = ALERT_TIMES.stoppedMinMs): number | null {
  if (when.kind === 'once') return counted ? null : Math.max(new Date(when.at).getTime(), since) + minMs;
  if (when.kind === 'every') {
    const every = parseDurationMs(when.every);
    return every ? since + Math.max(3 * every, minMs) : null;
  }
  if (when.kind === 'ticket-assigned') return null;
  try {
    let at = since;
    for (let i = 0; i < 3; i++) at = computeNextRunAt(when, new Date(at)).getTime();
    return Math.max(at, since + minMs);
  } catch {
    return null;
  }
}
