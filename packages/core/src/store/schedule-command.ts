/**
 * The prompt-automation side of changing one into a command automation and
 * back: the same id lives in one file or the other.
 */
import { syncTicketAssignSwitch } from './ticket-assign-schedule.js';
import { readAll, writeAll, type ScheduledTask } from './schedules.js';

/** By full id only: a prefix must not convert the wrong automation. */
export function promptAutomation(id: string): ScheduledTask | null {
  return readAll().find((row) => row.id === id) ?? null;
}

export function removePromptAutomation(id: string): void {
  const next = readAll().filter((row) => row.id !== id);
  writeAll(next);
  syncTicketAssignSwitch(next);
}

export function putPromptAutomation(task: ScheduledTask): void {
  const next = [...readAll().filter((row) => row.id !== task.id), task];
  writeAll(next);
  syncTicketAssignSwitch(next);
}
