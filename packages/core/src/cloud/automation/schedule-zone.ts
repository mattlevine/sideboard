/**
 * The time zone of a clock schedule (docs/system/cloud-automations-claims.md).
 * A cron or weekly time means the Mac's time, and a cloud host runs in its own
 * zone, so a grant names the zone and the host computes nothing without one.
 */
import type { ScheduleWhen } from '../../store/schedule-when.js';
import type { AutomationGrant } from './types.js';

/** This computer's IANA zone, e.g. `Europe/Paris`. */
export const macZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** `when` as a grant sends it: a clock schedule with no zone takes the Mac's. */
export function zonedWhen(when: ScheduleWhen, zone: string = macZone()): ScheduleWhen {
  if ((when.kind !== 'cron' && when.kind !== 'weekly') || when.tz?.trim()) return when;
  return { ...when, tz: zone };
}

/** What the person approves and the host is sent. Apply before the grant is hashed. */
export function zonedGrant(grant: AutomationGrant, zone?: string): AutomationGrant {
  return { ...grant, when: zonedWhen(grant.when, zone) };
}

/** Whether the next time can be worked out on any computer. */
export function hasZone(when: ScheduleWhen): boolean {
  if (when.kind !== 'cron' && when.kind !== 'weekly') return true;
  const zone = when.tz?.trim();
  if (!zone) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}
