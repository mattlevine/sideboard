import type { Thread } from '@sideboard-ai/core';
import {
  buildOrgTree,
  findOrgNode,
  flattenOrgTree,
  isRootOrchestratorThread,
  isOrgOrchestratorThread,
  type OrgTreeNode,
  type OrgUrgency,
  TOP_CHAT_LABEL,
} from '@sideboard/org-tree';

export type { OrgTreeNode, OrgUrgency };
export { buildOrgTree, findOrgNode, isRootOrchestratorThread };

/**
 * Chats on an orchestrator's Agents roster: every live workspace chat it owns,
 * by the same resolver wakes use — so a fork or PR stack layer (parented to the
 * worktree chat it came from) is listed too, as is a chat parented to an earlier
 * member of its quota chain. Sub-orchestrators are not agents; the org chart shows them.
 */
export function orgRosterChildren(threads: readonly Thread[], selected: Thread): Thread[] {
  const node = isOrgOrchestratorThread(selected) ? findOrgNode(buildOrgTree(threads), selected.id) : null;
  if (!node) {
    return threads.filter((t) => t.status !== 'archived' && t.parentThreadId === selected.id && !isOrgOrchestratorThread(t));
  }
  const owned = new Set(node.workspaces.flatMap((ws) => ws.chatIds));
  return threads.filter((t) => owned.has(t.id));
}

export interface OrgRosterRow {
  thread: Thread;
  /** 0 = opened by the orchestrator; 1+ = a fork or stack layer under the row above it. */
  depth: number;
}

/**
 * Nest roster chats under the workspace chat they came from (fork / stack layer
 * `parentThreadId`). Keeps `ordered`'s order among siblings; a chat whose source
 * is not on the roster stays at the top level.
 */
export function nestOrgRoster(ordered: readonly Thread[]): OrgRosterRow[] {
  const onRoster = new Set(ordered.map((t) => t.id));
  const kids = new Map<string, Thread[]>();
  const top: Thread[] = [];
  for (const t of ordered) {
    const parent = t.parentThreadId && t.parentThreadId !== t.id && onRoster.has(t.parentThreadId) ? t.parentThreadId : null;
    if (parent) kids.set(parent, [...(kids.get(parent) ?? []), t]);
    else top.push(t);
  }
  const out: OrgRosterRow[] = [];
  const seen = new Set<string>();
  const walk = (t: Thread, depth: number) => {
    if (seen.has(t.id)) return;
    seen.add(t.id);
    out.push({ thread: t, depth });
    for (const k of kids.get(t.id) ?? []) walk(k, depth + 1);
  };
  for (const t of top) walk(t, 0);
  // A parent cycle among roster chats has no top-level entry; keep them visible.
  for (const t of ordered) walk(t, 0);
  return out;
}

/**
 * Earlier quota-chain members → their chain tip. The sidebar shows one row per
 * orchestrator (the tip), the same way the org panel collapses the chain.
 */
export function orgChainTipOf(roots: readonly OrgTreeNode[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const node of flattenOrgTree(roots)) {
    for (const id of node.chainIds) if (id !== node.id) out.set(id, node.id);
  }
  return out;
}

/** UI archive of the Chief of Staff needs an explicit yes. */
export function confirmRootOrchestratorArchive(
  ids: readonly string[],
  threads: readonly Thread[],
  confirm: (message: string) => boolean = (m) => window.confirm(m),
): boolean {
  const hit = threads.some((t) => ids.includes(t.id) && isRootOrchestratorThread(t));
  if (!hit) return true;
  return confirm(
    `Archive the ${TOP_CHAT_LABEL}? Orchestrators keep working and a new ${TOP_CHAT_LABEL} is created the next time you open it.`,
  );
}

export const ORG_URGENCY_LABEL: Record<OrgUrgency, string> = {
  blocked: 'blocked',
  running: 'running',
  idle: 'idle',
};

/** "3 · blocked" style badge text for an orchestrator row; null when it has nothing under it. */
export function orgRollupBadge(node: OrgTreeNode | null | undefined): { text: string; urgency: OrgUrgency; title: string } | null {
  if (!node) return null;
  const { workspaces, orchestrators, urgency } = node.rollup;
  if (workspaces === 0 && orchestrators === 0) return null;
  const parts = [
    workspaces ? `${workspaces} workspace${workspaces === 1 ? '' : 's'}` : null,
    orchestrators ? `${orchestrators} orchestrator${orchestrators === 1 ? '' : 's'}` : null,
  ].filter(Boolean);
  return {
    text: `${workspaces + orchestrators}`,
    urgency,
    title: `${parts.join(', ')} · most urgent: ${ORG_URGENCY_LABEL[urgency]}`,
  };
}
