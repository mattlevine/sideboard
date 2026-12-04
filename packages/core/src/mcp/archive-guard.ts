import { isCloudCoordinatorThread } from '../store/global-workspace.js';
import { isChiefOrchestratorThread } from '../orchestrator/org-tree.js';
import { TOP_CHAT_LABEL } from '../orchestrator/top-chat-label.js';
import type { Thread } from '../types/thread.js';

/** Non-null when MCP must refuse archive_chat for this thread. */
export function mcpArchiveBlockedReason(
  thread: Pick<Thread, 'sourceType' | 'sourceRef' | 'title' | 'repoPath'> & { chiefOrchestrator?: boolean },
): string | null {
  if (isChiefOrchestratorThread(thread)) {
    return `Refusing to archive the ${TOP_CHAT_LABEL} via MCP. It sits at the top of the org chart; the user can archive it from the Sideboard UI.`;
  }
  if (isCloudCoordinatorThread(thread)) {
    return 'Refusing to archive the cloud coordinator via MCP. Archive it from the Sideboard UI if needed.';
  }
  return null;
}
