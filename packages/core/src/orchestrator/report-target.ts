import { isOrchestratorThread } from '../store/orchestrator-thread.js';
import type { Thread } from '../types/thread.js';
import { liveContinuationTip, resolveOrchestratorAncestor } from './orchestrator-ancestor.js';

/**
 * Who hears about a chat's turn outcomes: halt notices, turn-end wakes, the
 * person's messages in it, and the "since your last turn" digest. A Review
 * chat `request_review` opened for an orchestrator reports to that requester
 * (its live quota continuation, if it has one). Everything else reports to
 * the owner, `resolveOrchestratorAncestor`.
 *
 * Reporting is not ownership: the fleet, `list_org`, Needs you, `ask_user`,
 * and the worktree reminder keep the owner, so a checkout is never counted
 * under two orchestrators.
 */
export function reportTargetOf(
  chat: Thread,
  find: (id: string) => Thread | null | undefined,
): { orchestrator: Thread; via: Thread | null } | null {
  const by = chat.reviewRequestedBy?.trim();
  const requester = by ? find(by) : null;
  if (requester && requester.id !== chat.id && isOrchestratorThread(requester)) {
    const live = liveContinuationTip(requester, find) ?? requester;
    if (live.status !== 'archived') return { orchestrator: live, via: null };
  }
  const owner = resolveOrchestratorAncestor(chat, find);
  return owner.ok ? { orchestrator: owner.orchestrator, via: owner.via } : null;
}
