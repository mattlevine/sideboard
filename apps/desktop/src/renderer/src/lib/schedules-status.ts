import { useMemo } from 'react';
import type { CommandAutomationView, ScheduledTask } from '@sideboard-ai/core';
import { scheduleNeedsAttention } from '@sideboard/schedule-health';
import { useCommandAutomations } from './command-automations-status';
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

export type FailingAutomation =
  | { kind: 'prompt'; row: ScheduledTask }
  | { kind: 'command'; row: CommandAutomationView };

/**
 * What Needs you lists: enabled automations that failed too many runs in a row,
 * command automations that cannot run or have no chat, and command output that
 * reached no chat.
 */
export function useFailingAutomations(): FailingAutomation[] {
  const rows = store.use();
  const commands = useCommandAutomations();
  return useMemo(
    () => [
      ...rows.filter((row) => scheduleNeedsAttention(row)).map((row) => ({ kind: 'prompt' as const, row })),
      ...commands
        .filter(
          (row) => row.waiting.count > 0 || (row.enabled && (row.blocked || row.chatGone || scheduleNeedsAttention(row))),
        )
        .map((row) => ({ kind: 'command' as const, row })),
    ],
    [rows, commands],
  );
}
