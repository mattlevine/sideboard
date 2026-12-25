import type { WorkspaceStore } from './workspace-store.js';

/**
 * Archive's workspace half (docs/system/self-hosted-cloud.md §18.5, T12j).
 *
 * `freeze`: from now on every operation is refused ("archiving") and no
 * queued send starts; running turns are stopped and **settled** (their end is
 * committed and their messages written); then one copy of every
 * chat's record is written to the volume. That copy is what a device keeps,
 * page by page (`archive-page`), and what its acknowledgement's hash names.
 * Nothing can be added to the workspace after it, so deleting the volume on
 * that acknowledgement loses nothing.
 */

export type ArchiveHooks = {
  store: WorkspaceStore;
  /** Refuse operations and start no more turns, then stop every chat's. */
  startArchiving(): void;
  runningTurns(): number;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function archiveRead(h: ArchiveHooks, msg: { what: string; offset?: number }, settleMs = 20_000): Promise<Record<string, unknown>> {
  if (msg.what === 'archive-page') return (h.store.frozenPage(msg.offset ?? 0) as Record<string, unknown> | null) ?? { error: 'not frozen' };
  h.startArchiving();
  const deadline = Date.now() + settleMs;
  // A turn counts until its end is committed, and its messages are written before that.
  while (h.runningTurns() > 0) {
    if (Date.now() > deadline) return { error: 'a turn did not stop' };
    await sleep(50);
  }
  return h.store.freeze() as unknown as Record<string, unknown>;
}
