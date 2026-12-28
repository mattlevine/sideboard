import { askBlockStillWaiting } from '../plan/ask-user.js';
import type { AgentBlock, AgentBlockSource } from '../types/agent-block.js';
import type { Thread } from '../types/thread.js';
import { isClosedPrState, isMergedPrState } from './pr-state.js';

type AgentBlockThread = Pick<
  Thread,
  'status' | 'agentBlock' | 'dismissedQuestionSignature'
> & Partial<Pick<Thread, 'prUrl' | 'prState'>> & {
  messages?: Array<{ role: string; ts?: string; origin?: string }>;
};

/** Activity dot for a worktree: running / queued beat idle sibling tabs. */
export function worktreeBoardStatus(group: Array<Pick<Thread, 'status'>>): Thread['status'] {
  const order: Thread['status'][] = ['running', 'queued', 'error', 'broken'];
  for (const status of order) {
    if (group.some((t) => t.status === status)) return status;
  }
  return group[0]?.status ?? 'idle';
}

/**
 * True when a person must act in that chat (Needs you / left sidebar).
 * `reported` is a notify_orchestrator wake for the parent coordinator —
 * not a request to the user — so it stays off those surfaces.
 */
export function isPersonNeedsYouSource(source: AgentBlockSource | null | undefined): boolean {
  return Boolean(source) && source !== 'reported';
}

/**
 * True when this ask_user highlight belongs to a question the user already
 * skipped in that chat. A block with no signature is the same generation
 * (stamped before signatures existed, or a notify with no question set).
 */
export function isDismissedAskUserBlock(
  block: AgentBlock | null | undefined,
  dismissedQuestionSignature: string | null | undefined,
): boolean {
  if (!block || block.source !== 'ask_user') return false;
  const dismissed = dismissedQuestionSignature?.trim();
  if (!dismissed) return false;
  if (!block.questionSignature) return true;
  return block.questionSignature === dismissed;
}

/**
 * The stored block, minus a report its pull request settled: once the PR merged
 * or closed, a reported block that was never declared `blocked` (one stamped
 * when every report was) waits on nothing. Whatever names a block to an
 * orchestrator reads this, not `agentBlock`.
 */
export function unsettledAgentBlock(
  thread: Partial<Pick<Thread, 'agentBlock' | 'prUrl' | 'prState'>>,
): AgentBlock | null {
  const block = thread.agentBlock ?? null;
  if (block?.source !== 'reported' || block.explicit) return block;
  const ended =
    isMergedPrState(thread.prUrl, thread.prState) || isClosedPrState(thread.prUrl, thread.prState);
  return ended ? null : block;
}

/**
 * Blocked highlight. Errors and archived chats keep their own status.
 * An ask_user stamp lands when the tool is called — before the picker is on
 * screen — so hide it while the turn is in flight unless `onScreen` (the
 * ask is in the live stream). Drop it once the user answers or skips.
 * Includes `reported` (notify_orchestrator) for orchestrator APIs and roster.
 */
export function visibleAgentBlock(thread: AgentBlockThread): AgentBlock | null {
  if (
    thread.status === 'archived' ||
    thread.status === 'error' ||
    thread.status === 'broken'
  ) {
    return null;
  }
  const block = unsettledAgentBlock(thread);
  if (!block?.reason?.trim()) return null;
  if (isDismissedAskUserBlock(block, thread.dismissedQuestionSignature)) return null;
  if (block.source === 'ask_user') {
    const inFlight = thread.status === 'running' || thread.status === 'queued';
    if (inFlight && !block.onScreen) return null;
    if (!askBlockStillWaiting(block, thread.messages)) return null;
  }
  return block;
}

/**
 * Person-facing attention only. Drops `reported` so a child→orchestrator
 * notify does not look like a request to the user in Needs you / sidebar.
 */
export function personNeedsYouBlock(thread: AgentBlockThread): AgentBlock | null {
  const block = visibleAgentBlock(thread);
  if (!block || !isPersonNeedsYouSource(block.source)) return null;
  return block;
}

/**
 * Worktree rollup. A blocked agent outranks a working sibling — same priority
 * Herdr uses so the row that needs a decision is the one you see.
 * Includes reported blocks (orchestrator / board card).
 */
export function worktreeAgentBlock(
  group: AgentBlockThread[],
): AgentBlock | null {
  let best: AgentBlock | null = null;
  for (const thread of group) {
    const block = visibleAgentBlock(thread);
    if (!block) continue;
    if (!best || block.at > best.at) best = block;
  }
  return best;
}

/** Worktree rollup for human Needs you / left sidebar (no reported). */
export function personWorktreeAgentBlock(
  group: AgentBlockThread[],
): AgentBlock | null {
  let best: AgentBlock | null = null;
  for (const thread of group) {
    const block = personNeedsYouBlock(thread);
    if (!block) continue;
    if (!best || block.at > best.at) best = block;
  }
  return best;
}

/**
 * Reason on the worktree parent row. While one of its chats is open, the
 * row matches that chat — a sibling's question must not sit in the sidebar
 * after you have switched agents. Closed rows still roll up the group.
 * Skips reported (orchestrator notify), which is not a user ask.
 */
export function sidebarRowAgentBlock(
  group: Array<AgentBlockThread & Pick<Thread, 'id'>>,
  opts: { active: boolean; selectedId: string | null },
): AgentBlock | null {
  if (opts.active) {
    const open = group.find((thread) => thread.id === opts.selectedId);
    if (open) return personNeedsYouBlock(open);
  }
  return personWorktreeAgentBlock(group);
}

/**
 * Closed worktree rows open the chat that asked. An already-open row keeps
 * the selected chat — the parent is no longer showing a sibling's question.
 */
export function sidebarParentSelectId(
  group: Array<AgentBlockThread & Pick<Thread, 'id'>>,
  primaryId: string,
  opts: { active: boolean },
): string {
  if (opts.active) return primaryId;
  return sidebarQuestionThreadId(group, primaryId);
}

export function sidebarQuestionThreadId(
  group: Array<AgentBlockThread & Pick<Thread, 'id'>>,
  primaryId: string,
): string {
  const block = personWorktreeAgentBlock(group);
  if (!block) return primaryId;
  const owner = group.find((thread) => personNeedsYouBlock(thread) === block);
  return owner?.id ?? primaryId;
}

export function threadCardBlockFields(
  group: AgentBlockThread[],
): { blockedReason: string; blockedSource: AgentBlock['source'] } | null {
  const block = worktreeAgentBlock(group);
  return block ? { blockedReason: block.reason, blockedSource: block.source } : null;
}
