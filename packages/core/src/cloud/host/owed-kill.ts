import { randomUUID } from 'node:crypto';
import type { CloudHost } from './cloud-host.js';
import type { WorkspaceRow } from './machine-registry.js';
import type { ControlConnection } from './router.js';

/**
 * The kill a revoke or Lock owes a machine (docs/system/self-hosted-cloud.md §6.3).
 * It is recorded on the machine's row before it is sent and kept until the
 * workspace says it ran it, so a machine that is away gets it at its next hello.
 */

/** Records the kill, and sends it now when the machine is connected: true if it was sent. */
export function oweKill(host: CloudHost, row: WorkspaceRow, reason: string): boolean {
  const owed = { id: randomUUID(), reason };
  host.machines.update(row.workspaceId, { killOwed: owed });
  const conn = row.machineId ? host.router.control(row.machineId) : null;
  conn?.send({ type: 'kill-launches', ...owed });
  return conn != null;
}

export function sendOwedKill(host: CloudHost, conn: ControlConnection): void {
  const owed = host.machines.byWorkspace(conn.machine.workspaceId)?.killOwed;
  if (owed) conn.send({ type: 'kill-launches', ...owed });
}

/** Only the latest kill counts: an answer to an earlier one leaves a later one owed. */
export function killRan(host: CloudHost, workspaceId: string, id: unknown): void {
  if (host.machines.byWorkspace(workspaceId)?.killOwed?.id === id) host.machines.update(workspaceId, { killOwed: null });
}
