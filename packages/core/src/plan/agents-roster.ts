/**
 * Agents roster enrichment for the main orchestration session (Orca-shaped).
 * Pure helpers — safe for the desktop renderer via `@sideboard/plan-file`.
 *
 * Each child chip shows status + last activity + needs-you + plan-step label
 * so a person can follow a multi-child plan without opening every session.
 */
import { isInternalAgentStatusText } from '../agents/message-parts.js';
import { compactPreview, latestVisibleMessageText } from '../board/home-board.js';
import type { MessagePart, ThreadMessage } from '../types/thread.js';
import {
  orderSnapshotFromThread,
  orderTargetMatches,
  type OrderTarget,
  type OrderThreadSnapshot,
  type WaterfallChain,
  type WaterfallNode,
} from '../order/order-model.js';
import { waterfallNodeState, type OrderBoard, type OrderPlanBoard } from '../order/order-board.js';

/** Short enough for a roster chip; full text stays in the title tooltip. */
export const AGENTS_ROSTER_PREVIEW_MAX = 72;

export type AgentsRosterPlanStep = {
  label: string;
  state: string;
  depth: number;
};

export type AgentsRosterThreadLike = {
  id: string;
  title: string;
  sourceType: string;
  sourceRef: string;
  repoPath: string;
  worktreePath: string;
  prUrl?: string | null;
  prState?: string | null;
  prTitle?: string | null;
  status: string;
  parentThreadId?: string | null;
  agent?: string | null;
  acpHarness?: string | null;
  messages?: ThreadMessage[];
  lastError?: string | null;
  agentBlock?: { reason?: string | null } | null;
};

function nodeAsTarget(node: WaterfallNode): OrderTarget {
  return {
    kind: node.kind,
    ref: node.ref,
    ...(node.repoPath ? { repoPath: node.repoPath } : {}),
    ...(node.label ? { label: node.label } : {}),
  };
}

/** Plan owned by this orchestration chat, when one exists. */
export function ownerPlanBoard(
  board: OrderBoard | null | undefined,
  ownerThreadId: string | null | undefined,
): OrderPlanBoard | null {
  const id = ownerThreadId?.trim();
  if (!board?.plans.length || !id) return null;
  return board.plans.find((item) => item.plan.ownerThreadId === id) ?? null;
}

function nodeMatchesChild(node: WaterfallNode, snapshot: OrderThreadSnapshot): boolean {
  if (node.chatId && node.chatId === snapshot.id) return true;
  return orderTargetMatches(nodeAsTarget(node), snapshot);
}

/**
 * Plan-step label for a child on the owner plan. Prefer the node label, then
 * waterfall state so the roster reads without opening the diagram.
 */
export function agentsRosterPlanStep(
  chains: WaterfallChain[] | null | undefined,
  child: AgentsRosterThreadLike,
): AgentsRosterPlanStep | null {
  if (!chains?.length) return null;
  const snapshot = orderSnapshotFromThread(child);
  let best: { node: WaterfallNode; chains: WaterfallChain[] } | null = null;
  for (const chain of chains) {
    for (const node of chain.nodes) {
      if (!nodeMatchesChild(node, snapshot)) continue;
      if (!best || node.depth < best.node.depth) {
        best = { node, chains };
      }
    }
  }
  if (!best) return null;
  const label = best.node.label.trim() || child.title.trim() || 'Step';
  const state = waterfallNodeState(best.node, best.chains);
  return { label, state, depth: best.node.depth };
}

/**
 * Last-reply / activity line from slim thread messages (or live parts while
 * running). Hides routine empty states; prefers lastError when settled.
 */
export function agentsRosterActivityPreview(
  child: AgentsRosterThreadLike,
  liveParts?: MessagePart[],
  max = AGENTS_ROSTER_PREVIEW_MAX,
): string {
  const status = child.status;
  const running = status === 'running' || status === 'queued';
  const err = child.lastError?.trim();
  if (err && !running) {
    return compactPreview(err, max);
  }
  const text = latestVisibleMessageText(child.messages, liveParts).trim();
  if (text && !isInternalAgentStatusText(text)) {
    return compactPreview(text, max);
  }
  return '';
}

/**
 * Roster kicker for a visible agent block. Person asks stay "Needs you";
 * a reported notify_orchestrator wake is "Blocked" (coordinator attention,
 * not a request to the user in that chat).
 */
export function agentsRosterNeedsYouLine(
  reason: string | null | undefined,
  max = AGENTS_ROSTER_PREVIEW_MAX,
  source?: string | null,
): string | null {
  const why = reason?.trim();
  if (!why) return null;
  const short = compactPreview(why, Math.max(24, max - 12));
  const label = source === 'reported' ? 'Blocked' : 'Needs you';
  return short === why ? `${label} · ${why}` : `${label} · ${short}`;
}

/** Sort children by plan depth (then title) when steps are known. */
export function sortAgentsRosterChildren<T extends AgentsRosterThreadLike>(
  children: readonly T[],
  chains: WaterfallChain[] | null | undefined,
): T[] {
  if (!chains?.length || children.length < 2) return [...children];
  return [...children].sort((a, b) => {
    const stepA = agentsRosterPlanStep(chains, a);
    const stepB = agentsRosterPlanStep(chains, b);
    const depthA = stepA?.depth ?? Number.MAX_SAFE_INTEGER;
    const depthB = stepB?.depth ?? Number.MAX_SAFE_INTEGER;
    if (depthA !== depthB) return depthA - depthB;
    return a.title.localeCompare(b.title);
  });
}
