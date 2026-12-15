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

type CloudBoardRow = { asks: Record<string, { resolvedBy: string | null }> };

/** Open questions from cloud workspaces: each one needs this person, so the board is not empty while one waits. */
export function openCloudQuestions(rows: readonly CloudBoardRow[]): number {
  return rows.reduce((n, r) => n + Object.values(r.asks).filter((a) => !a.resolvedBy).length, 0);
}

/** The board's "Nothing needs you": no chat, review, connector or sign-in waits, the cloud host needs nothing, and no cloud question is open. */
export function needsYouSettledEmpty(input: {
  reviewsReady: boolean;
  reviewsError: unknown;
  rows: number;
  reviews: number;
  connectorPending: number;
  mcpSignIns: number;
  cloud: MacCloudStatus | null;
  cloudRows: readonly CloudBoardRow[];
}): boolean {
  const { reviewsReady, reviewsError, rows, reviews, connectorPending, mcpSignIns, cloud, cloudRows } = input;
  return reviewsReady && !reviewsError && rows === 0 && reviews === 0 && connectorPending === 0 && mcpSignIns === 0 && !cloudNeedsYou(cloud) && openCloudQuestions(cloudRows) === 0;
}
