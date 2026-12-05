import type { Thread } from '../types/thread.js';

/**
 * Pure orchestration predicates. No Node imports, so the desktop renderer can
 * alias this file (via `orchestrator/orchestrator-ancestor.ts`).
 */

/** Sentinel repoPath for the home-less global orchestration workspace. */
export const GLOBAL_WORKSPACE_ID = '__global__';

export function isGlobalThread(
  thread: Pick<Thread, 'repoPath'> | null | undefined,
): boolean {
  return Boolean(thread && thread.repoPath === GLOBAL_WORKSPACE_ID);
}

/** True for Global chats and legacy pinned-repo orchestration threads. */
export function isOrchestratorThread(
  thread: Pick<Thread, 'sourceType' | 'repoPath'> | null | undefined,
): boolean {
  return Boolean(
    thread &&
      (thread.sourceType === 'orchestration' || isGlobalThread(thread)),
  );
}
