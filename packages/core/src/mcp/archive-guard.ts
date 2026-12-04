import { isCloudCoordinatorThread } from '../store/global-workspace.js';
import { isChiefOfStaffThread } from '../orchestrator/org-tree.js';
import { applyTopChatLabel } from '../orchestrator/top-chat-label.js';
import type { Thread } from '../types/thread.js';

/** Non-null when MCP must refuse archive_chat for this thread. */
export function mcpArchiveBlockedReason(
  thread: Pick<Thread, 'sourceType' | 'sourceRef' | 'title' | 'repoPath'> & { chiefOfStaff?: boolean },
): string | null {
  if (isChiefOfStaffThread(thread)) {
    return applyTopChatLabel('Refusing to archive the Chief of Staff via MCP. It sits at the top of the org chart; the user can archive it from the Sideboard UI.');
  }
  if (isCloudCoordinatorThread(thread)) {
    return 'Refusing to archive the cloud coordinator via MCP. Archive it from the Sideboard UI if needed.';
  }
  return null;
}
