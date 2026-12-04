import type { Thread } from '@sideboard-ai/core';
import {
  buildOrgTree,
  findOrgNode,
  isChiefOfStaffThread,
  isOrgOrchestratorThread,
  type OrgTreeNode,
  type OrgUrgency,
} from '@sideboard/org-tree';
import { applyTopChatLabel } from './top-chat-label';

export type { OrgTreeNode, OrgUrgency };
export { buildOrgTree, findOrgNode, isChiefOfStaffThread };

/**
 * Workspace chats on an orchestrator's Agents roster: children of any chat in its
 * quota chain (a continuation keeps the workspaces its earlier self opened).
 * Sub-orchestrators are not agents; the org chart shows them.
 */
export function orgRosterChildren(threads: readonly Thread[], selected: Thread): Thread[] {
  const node = isOrgOrchestratorThread(selected) ? findOrgNode(buildOrgTree(threads), selected.id) : null;
  const parents = new Set(node?.chainIds ?? [selected.id]);
  return threads.filter(
    (t) =>
      t.status !== 'archived' &&
      t.parentThreadId != null &&
      parents.has(t.parentThreadId) &&
      !isOrgOrchestratorThread(t),
  );
}

/** UI archive of the Chief of Staff needs an explicit yes. */
export function confirmChiefOfStaffArchive(
  ids: readonly string[],
  threads: readonly Thread[],
  confirm: (message: string) => boolean = (m) => window.confirm(m),
): boolean {
  const hit = threads.some((t) => ids.includes(t.id) && isChiefOfStaffThread(t));
  if (!hit) return true;
  return confirm(
    applyTopChatLabel(
      'Archive the Chief of Staff? Orchestrators keep working and a new Chief of Staff is created the next time you open it.',
    ),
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
