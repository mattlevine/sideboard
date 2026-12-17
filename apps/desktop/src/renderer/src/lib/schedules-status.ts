import { useMemo } from 'react';
import type { ScheduledTask } from '@sideboard-ai/core';
import { scheduleNeedsAttention } from '@sideboard/schedule-health';
import { ipcSnapshotStore } from './ipc-snapshot-store';

/** Automations as `schedules.json` holds them. Main pushes `schedules:changed` on every write. */
const store = ipcSnapshotStore<ScheduledTask[]>(
  [],
  () => window.sideboard.listSchedules?.(),
  (apply) =>
    window.sideboard.onSchedulesChanged?.(() => {
      void window.sideboard.listSchedules?.().then(apply).catch(() => undefined);
    }),
);

export const applySchedules = store.apply;

/** Enabled automations that failed too many runs in a row: Needs you lists them. */
export function useFailingAutomations(): ScheduledTask[] {
  const rows = store.use();
  return useMemo(() => rows.filter((row) => scheduleNeedsAttention(row)), [rows]);
}
