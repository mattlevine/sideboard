import {
  pickDesignatedOrchestratorId,
} from '../orchestrator/github-edge.js';
import {
  isCloudCoordinatorThread,
  listGlobalThreads,
} from '../store/global-workspace.js';
import { listThreads, readThread } from '../store/thread-store.js';
import { connectedOrchestrator } from '../orchestrator/orchestrator-ancestor.js';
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
    const parent = connectedOrchestrator(thread, (id) => readThread(id));
    if (parent && parent.status !== 'archived') return { targetId: parent.id };
  }
  const designated = pickDesignatedOrchestratorId(
    listGlobalThreads().map((thread) => ({
      id: thread.id,
      status: thread.status,
      cloud: isCloudCoordinatorThread(thread),
    })),
  );
  return { targetId: designated };
}
