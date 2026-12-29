import type { ScheduleWhen } from '@sideboard-ai/core';

export function formatWhen(when: ScheduleWhen): string {
  if (when.kind === 'once') {
    const d = new Date(when.at);
    return Number.isNaN(d.getTime()) ? `once ${when.at}` : `once ${d.toLocaleString()}`;
  }
  if (when.kind === 'every') return `every ${when.every}`;
  if (when.kind === 'ticket-assigned') return 'when a ticket is assigned to me';
  if (when.kind === 'weekly') {
    const key = [...when.days].sort((a, b) => a - b).join(',');
    const days =
      key === '0,1,2,3,4,5,6'
        ? 'daily'
        : key === '1,2,3,4,5'
          ? 'weekdays'
          : key === '0,6'
            ? 'weekends'
            : [...when.days]
                .sort((a, b) => a - b)
                .map((day) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][day] ?? String(day))
                .join(', ');
    const tz = when.tz ? ` (${when.tz})` : '';
    return `${days} at ${when.time}${tz}`;
  }
  return when.tz ? `cron ${when.expr} (${when.tz})` : `cron ${when.expr}`;
}

export function formatNext(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}
