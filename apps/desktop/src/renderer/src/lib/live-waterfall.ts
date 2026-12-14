import type { Thread } from '@sideboard-ai/core';
import { ownerPlanBoard } from '@sideboard/plan-file';
import {
  coerceOrderBoard,
  formatWaterfallHtml,
  orderSnapshotFromThread,
  type OrderBoard,
  type OrderPlanBoard,
} from '@sideboard/order-view';
import { GLOBAL_WORKSPACE_ID } from './global-workspace';
import { PLAN_PANE_ID, type ChatArtifact } from './right-pane';

type PlanChat = Pick<Thread, 'id' | 'sourceType' | 'repoPath' | 'parentThreadId'>;

function isOrchestration(thread: PlanChat): boolean {
  return thread.sourceType === 'orchestration' || thread.repoPath === GLOBAL_WORKSPACE_ID;
}

/**
 * Plan a chat should keep open: the first plan owned along its parent chain. An
 * orchestration chat stops at itself (it never borrows another orchestrator's
 * plan); a chat with no owner falls back to the only plan on the board.
 */
export async function planForChat(
  board: OrderBoard,
  threadId: string | undefined,
  getThread: (id: string) => Promise<PlanChat | null>,
): Promise<OrderPlanBoard | null> {
  if (board.plans.length === 0) return null;
  const onlyPlan = board.plans.length === 1 ? board.plans[0]! : null;
  if (!threadId) return onlyPlan;
  let current = await getThread(threadId);
  const seen = new Set<string>();
  for (let hop = 0; hop < 6 && current && !seen.has(current.id); hop++) {
    seen.add(current.id);
    const owned = ownerPlanBoard(board, current.id);
    if (owned) return owned;
    if (isOrchestration(current)) return null;
    const parentId = current.parentThreadId?.trim();
    if (!parentId) break;
    current = await getThread(parentId);
  }
  return onlyPlan;
}

function planHtml(item: OrderPlanBoard, thread: Thread | null): string {
  return formatWaterfallHtml(item.chains, {
    plan: item.plan,
    you: thread ? orderSnapshotFromThread(thread) : null,
  });
}

/**
 * The plan tab an orchestration chat opens with: the plan it owns, as the same
 * `tool-plan` document `show_plan` opens (so the two share one tab and
 * ArtifactPane keeps it live). Null when the chat owns no plan.
 */
export function ownedPlanPane(board: OrderBoard, thread: Thread): ChatArtifact | null {
  const item = ownerPlanBoard(board, thread.id);
  if (!item) return null;
  return {
    id: PLAN_PANE_ID,
    title: item.plan.title?.trim() || 'Plan',
    kind: 'html',
    language: 'html',
    content: planHtml(item, thread),
    source: 'tool',
  };
}

/**
 * Fresh planner HTML. Gates and the Working mark come from the live board,
 * so the side column can replace the snapshot `show_plan` first returned.
 */
export async function refreshLiveWaterfall(threadId: string | undefined): Promise<string | null> {
  const board = coerceOrderBoard(await window.sideboard.listOrder());
  const getThread = (id: string) => window.sideboard.getThread(id);
  const item = await planForChat(board, threadId, getThread);
  if (!item) {
    return board.plans.length === 0 ? formatWaterfallHtml([]) : null;
  }
  return planHtml(item, threadId ? await getThread(threadId) : null);
}
