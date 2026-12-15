import type { MacCloudStatus } from '@sideboard-ai/core';
import { ipcSnapshotStore } from './ipc-snapshot-store';

/**
 * This Mac's client role for its self-hosted cloud host: the approval view for
 * Needs you and the last Lock my cloud results. Null when no cloud host was
 * deployed from this Mac.
 */
const store = ipcSnapshotStore<MacCloudStatus | null>(
  null,
  () => window.sideboard.getCloudStatus?.(),
  (apply) => window.sideboard.onCloudChanged?.(apply),
);

export function useCloudStatus(): MacCloudStatus | null {
  return store.use();
}

/** True when the cloud host needs this person (an Approve, a key mismatch to look at, or an `mcp-write` ask). */
export function cloudNeedsYou(status: MacCloudStatus | null): boolean {
  return status?.view.kind === 'approve' || status?.view.kind === 'mismatch' || (status?.asks?.length ?? 0) > 0;
}
