import type { WorkspaceRow } from './machine-registry.js';

/**
 * Whether the cloud host forwards an operation to a workspace
 * (docs/system/self-hosted-cloud.md §2.4, §18.4, §18.5). Null: forward it.
 *
 * - A workspace that is gone or quarantined takes nothing.
 * - While the pool is held (reconciling with Fly, or `deploy --recover`'s
 *   adoption still pending), a machine that connected early takes no new work.
 * - While a workspace is archiving, it takes no new work either.
 * - Nor after its work went back to the person's Mac (F11): it would fork from a copy nobody brings back.
 * - **Stop always goes through** to a workspace that exists: running work can
 *   always be stopped, held or archiving (S2d review 3, 8).
 */
export function forwardRefusal(row: WorkspaceRow | null, kind: string, admitting: boolean): { state: 'refused'; outcome: { reason: string } } | null {
  if (!row || !row.machineId || row.state === 'archived' || row.state === 'quarantined') return { state: 'refused', outcome: { reason: 'no such workspace' } };
  if (kind === 'stop') return null;
  if (!admitting) return { state: 'refused', outcome: { reason: 'your cloud host is reconciling with Fly; try again in a moment' } };
  if (row.archiving) return { state: 'refused', outcome: { reason: 'archiving' } };
  if (row.returned) return { state: 'refused', outcome: { reason: 'this work moved back to your Mac: send it there' } };
  return null;
}
