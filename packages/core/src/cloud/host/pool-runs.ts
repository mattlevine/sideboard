/**
 * Prompt automations' machines in the workspace pool
 * (docs/system/cloud-automations-prompts.md). A workspace a firing runs in is
 * the automations': it is paid from their monthly budget, and neither counts
 * against the workspaces' limits nor is stopped by their budgets. Lock and
 * delete reach it like any other.
 */
import { automationsOf } from './host-automation-run.js';
import type { WorkspacePoolManager } from './host-pool.js';
import type { WorkspaceRow } from './machine-registry.js';

export const isRunRow = (row: WorkspaceRow | null | undefined): boolean => Boolean(row?.promptAutomation);

export const isRunMachine = (pool: WorkspacePoolManager, machineId: string): boolean => isRunRow(pool.host.machines.byMachine(machineId));

/** What counts against the workspaces' `max_running`. */
export function placesTaken(pool: WorkspacePoolManager): Set<string> {
  const ids = pool.runningIds();
  for (const id of ids) if (pool.reservations.get(id)?.run || isRunMachine(pool, id)) ids.delete(id);
  return ids;
}

/** Why the automations' budget lets no prompt run's machine run now; null when it may. */
export function runRefusal(pool: WorkspacePoolManager, machineId: string | null): string | null {
  const runner = automationsOf(pool.host);
  if (!runner) return 'your cloud host does not run automations';
  return runner.budget.refusalNow(machineId ?? '')?.reason ?? null;
}
