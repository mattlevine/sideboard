import {
  pickDesignatedOrchestratorId,
} from '../orchestrator/github-edge.js';
import {
  isCloudCoordinatorThread,
  listGlobalThreads,
} from '../store/global-workspace.js';
import { listThreads, readThread } from '../store/thread-store.js';
import { isRootOrchestratorThread } from '../orchestrator/org-tree.js';
import { resolveWakeTarget } from '../orchestrator/wake-parent.js';
import { sameWorkspacePath } from '../store/workspaces.js';

export interface ListenerWakeTarget {
  /** Existing orchestrator chat id, or null to open a new Global chat. */
  targetId: string | null;
}

/**
 * Prefer a live worktree chat's parent orchestrator for this repo.
 * Else the designated Global chat. Else open one new orchestration.
 */
export function routeListenerWake(repoPath: string): ListenerWakeTarget {
  const live = listThreads({ includeArchived: false }).filter((thread) => {
    if (thread.status === 'archived') return false;
    const path = thread.repoPath?.trim() || thread.worktreePath?.trim() || '';
    return path && sameWorkspacePath(path, repoPath);
  });
  for (const thread of live) {
    const target = resolveWakeTarget(thread, readThread);
    if (target.ok) return { targetId: target.orchestrator.id };
  }
  const designated = pickDesignatedOrchestratorId(
    listGlobalThreads().map((thread) => ({
      id: thread.id,
      status: thread.status,
      cloud: isCloudCoordinatorThread(thread),
      root: isRootOrchestratorThread(thread),
    })),
  );
  return { targetId: designated };
}
