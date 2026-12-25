import { ledgerFind } from '../host-ledger.js';
import type { CloudHost } from './cloud-host.js';
import type { WorkspaceRow } from './machine-registry.js';

/** The host's own record that a volume held a raw credential (docs/system/self-hosted-cloud.md §7). */

export function ledgerTainted(host: CloudHost, row: WorkspaceRow): boolean {
  const volume = row.volumeId ?? row.workspaceId;
  return ledgerFind(host.ledger, 'taint').some((e) => e.data.volume === volume);
}

export function writeLedgerTaint(host: CloudHost, row: WorkspaceRow): boolean {
  const volume = row.volumeId ?? row.workspaceId;
  host.appendLedger('taint', { volume, workspace: row.workspaceId });
  return ledgerTainted(host, row);
}
