/**
 * The phone's Orchestration list in org-tree order (`listPhoneChats`): one row
 * per quota chain (the newest chat), each sub-orchestrator right under the
 * orchestrator it reports to, and the subtree badge. Same tree as the desktop
 * sidebar (`buildOrgTree`).
 */
import { buildOrgTree, flattenOrgTree, isOrgOrchestratorThread, type OrgTreeNode, type OrgUrgency } from '../orchestrator/org-tree.js';
import { isGlobalThread } from '../store/global-workspace.js';
import { listThreads, readThread } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';

export interface PhoneOrgRollup {
  workspaces: number;
  orchestrators: number;
  urgency: OrgUrgency;
}

/** Org fields on a phone Orchestration row. */
export interface PhoneOrgFields {
  /** Sub-orchestrator: id of the orchestrator row it reports to (listed right above it). */
  reportsTo?: string;
  /** Sub-orchestrator level under its top-level orchestrator (1 or 2). Absent at the top. */
  depth?: number;
  /** Earlier quota-chain chats this row stands for. Opening one of them opens this row. */
  earlierIds?: string[];
  /** Orchestrator rows with something under them: counts for the subtree and its most urgent state. */
  org?: PhoneOrgRollup;
}

/** Every chat, archived too, so a chain whose head was archived still collapses. */
function allThreads(): Thread[] {
  return listThreads({ includeArchived: true });
}

function orgRollupField(node: OrgTreeNode): Pick<PhoneOrgFields, 'org'> {
  const { workspaces, orchestrators, urgency } = node.rollup;
  return workspaces + orchestrators > 0 ? { org: { workspaces, orchestrators, urgency } } : {};
}

/**
 * Live Global chats in list order with their org fields. Top-level rows and
 * siblings: newest activity first, except `firstId` (the Lead), which leads
 * the top level with its subtree under it.
 */
export function phoneOrgRows(
  threads: readonly Thread[] = allThreads(),
  firstId?: string,
): Array<{ thread: Thread } & PhoneOrgFields> {
  const nodeOf = new Map<string, OrgTreeNode>();
  for (const node of flattenOrgTree(buildOrgTree(threads))) nodeOf.set(node.id, node);
  const hidden = new Set<string>();
  for (const node of nodeOf.values()) for (const id of node.chainIds) if (id !== node.id) hidden.add(id);
  const rows = threads.filter((t) => isGlobalThread(t) && t.status !== 'archived' && !hidden.has(t.id));
  const listed = new Set(rows.map((t) => t.id));
  const parentOf = (t: Thread) => {
    const parent = nodeOf.get(t.id)?.parentId;
    return parent && listed.has(parent) ? parent : null;
  };
  const newest = (a: Thread, b: Thread) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0);
  const order = (a: Thread, b: Thread) => Number(b.id === firstId) - Number(a.id === firstId) || newest(a, b);
  const children = new Map<string | null, Thread[]>();
  for (const t of rows) {
    const key = parentOf(t);
    children.set(key, [...(children.get(key) ?? []), t]);
  }
  const out: Array<{ thread: Thread } & PhoneOrgFields> = [];
  const walk = (parent: string | null, depth: number) => {
    for (const t of (children.get(parent) ?? []).sort(order)) {
      const node = nodeOf.get(t.id);
      const earlier = node ? node.chainIds.filter((id) => id !== t.id) : [];
      out.push({
        thread: t,
        ...(parent ? { reportsTo: parent, depth } : {}),
        ...(earlier.length > 0 ? { earlierIds: earlier } : {}),
        ...(node ? orgRollupField(node) : {}),
      });
      walk(t.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

/** An earlier quota-chain chat opens as the chain's newest live chat (what the list shows). */
export function phoneChainTip(thread: Thread): Thread {
  if (!isOrgOrchestratorThread(thread)) return thread;
  const node = flattenOrgTree(buildOrgTree(allThreads())).find((n) => n.chainIds.includes(thread.id));
  if (!node || node.id === thread.id) return thread;
  return readThread(node.id) ?? thread;
}
