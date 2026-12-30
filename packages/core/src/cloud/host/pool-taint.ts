/**
 * The taint mark in a machine's metadata, and what it rules out
 * (docs/system/self-hosted-cloud.md §7).
 */
import { LABELS } from '../fly/fly-workspaces.js';
import type { WorkspacePoolManager } from './host-pool.js';
import type { WorkspaceRow } from './machine-registry.js';

export async function recordTaint(pool: WorkspacePoolManager, row: WorkspaceRow): Promise<boolean> {
  if (!row.machineId) return false;
  try {
    await pool.fly.setMetadata(pool.config.app, row.machineId, LABELS.tainted, '1');
    const meta = await pool.fly.getMetadata(pool.config.app, row.machineId);
    return meta[LABELS.tainted] === '1';
  } catch {
    return false;
  }
}

/**
 * At most one on-demand snapshot per idle stop, only from S4 and only for an
 * untainted volume (§7). In preview this never snapshots.
 */
export async function snapshotUntainted(pool: WorkspacePoolManager, row: WorkspaceRow): Promise<boolean> {
  if (pool.config.preview || !row.volumeId || !row.machineId) return false;
  const meta = await pool.fly.getMetadata(pool.config.app, row.machineId).catch(() => null);
  const tainted = meta === null ? null : meta[LABELS.tainted] === '1';
  if (!pool.workspaces.eligibleForSnapshot(row, tainted)) return false;
  await pool.fly.createSnapshot(pool.config.app, row.volumeId);
  pool.host.audit('snapshot-taken', { workspace: row.workspaceId, volume: row.volumeId });
  return true;
}
