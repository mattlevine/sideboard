/**
 * Org chart: Chief of Staff → Orchestrators → workspaces → agents.
 *
 * Browser-safe (type imports + pure helpers only) so the desktop renderer can
 * alias it as `@sideboard/org-tree` and the MCP `list_org` tool can share it.
 *
 * Rules:
 * - An orchestrator is an orchestration chat (`sourceType: 'orchestration'` or a
 *   Global chat). The Chief of Staff is the one flagged `rootOrchestrator`.
 * - A quota continuation is the same orchestrator on a new agent. Chains follow
 *   the forward links (`quotaContinuationIds`, plus links derived from
 *   `quotaContinuedFromId` for chats continued before those existed) and
 *   collapse into one node whose tip is `liveContinuationTip` — the same tip
 *   wakes use. A continuation never renders as a sub-orchestrator.
 * - An orchestrator with no live orchestrator parent reports to the Chief of Staff
 *   (`implicitParent`). Existing parentless chats are not migrated in data.
 * - Workspaces are worktree chats grouped by checkout under the orchestrator that
 *   created them (`resolveOrchestratorAncestor`, the same walk wakes use).
 */
import { visibleAgentBlock } from '../board/agent-block-view.js';
import { normalizeWorktreePath } from '../git/worktree-labels.js';
import { isOrchestratorThread } from '../store/orchestrator-thread.js';
import type { Thread, ThreadStatus } from '../types/thread.js';
import {
  liveContinuationTip,
  MAX_ORCHESTRATOR_ANCESTOR_HOPS,
  quotaContinuations,
  resolveOrchestratorAncestor,
} from './orchestrator-ancestor.js';
import { TOP_CHAT_LABEL } from './top-chat-label.js';

export { wouldCreateParentCycle } from '../threads/parent-cycle.js';
export * from './top-chat-label.js';

/** Deepest orchestrator level below the Chief of Staff (top = 0, its reports = 1). */
export const MAX_ORCHESTRATOR_DEPTH = 3;
/** Most live orchestrators in one org (everything under the Chief of Staff). */
export const MAX_ORCHESTRATORS_PER_ROOT = 16;

/** Most-urgent first. `blocked` includes a failed (error/broken) chat. */
export type OrgUrgency = 'blocked' | 'running' | 'idle';

const URGENCY_RANK: Record<OrgUrgency, number> = { blocked: 2, running: 1, idle: 0 };

export type OrgThread = Pick<
  Thread,
  | 'id'
  | 'title'
  | 'status'
  | 'sourceType'
  | 'sourceRef'
  | 'repoPath'
  | 'worktreePath'
  | 'parentThreadId'
  | 'createdAt'
  | 'agent'
  | 'agentBlock'
  | 'dismissedQuestionSignature'
  | 'lastError'
> & {
  rootOrchestrator?: boolean;
  quotaContinuedFromId?: string | null;
  quotaContinuationIds?: string[];
  messages?: Array<{ role: string; ts?: string; origin?: string }>;
};

export interface OrgWorkspace {
  /** Newest live chat on this checkout. */
  id: string;
  title: string;
  repoPath: string;
  worktreePath: string;
  status: ThreadStatus;
  urgency: OrgUrgency;
  blockedReason: string | null;
  chatIds: string[];
}

export interface OrgRollup {
  /** Workspaces in this subtree (own + every sub-orchestrator's). */
  workspaces: number;
  /** Orchestrators below this node. */
  orchestrators: number;
  blocked: number;
  running: number;
  idle: number;
  /** Most urgent across this node's workspaces and sub-orchestrators (not the node itself). */
  urgency: OrgUrgency;
}

export interface OrgTreeNode {
  /** Chain tip (the chat to open). */
  id: string;
  /** Oldest → newest; length > 1 when quota continuations collapsed. */
  chainIds: string[];
  title: string;
  goal: string;
  rootOrchestrator: boolean;
  /** Tip id of the parent node; null at the top. */
  parentId: string | null;
  /** True when this chat has no live orchestrator parent and reports to the Chief of Staff in views only. */
  implicitParent: boolean;
  /** Chief of Staff = 0; its reports = 1. */
  depth: number;
  status: ThreadStatus;
  urgency: OrgUrgency;
  blockedReason: string | null;
  agent: Thread['agent'];
  orchestrators: OrgTreeNode[];
  workspaces: OrgWorkspace[];
  rollup: OrgRollup;
}

/** Same predicate as `store/orchestrator-thread.ts` (kept under the org-chart name). */
export const isOrgOrchestratorThread = isOrchestratorThread;

export function isRootOrchestratorThread(
  thread: (Pick<Thread, 'sourceType' | 'repoPath'> & { rootOrchestrator?: boolean }) | null | undefined,
): boolean {
  return Boolean(thread?.rootOrchestrator) && isOrgOrchestratorThread(thread);
}

/** User-facing name: TOP_CHAT_LABEL for the top chat, or "<title> orchestrator". */
export function orgDisplayName(
  thread: Pick<Thread, 'title'> & { rootOrchestrator?: boolean },
): string {
  if (thread.rootOrchestrator) return TOP_CHAT_LABEL;
  const title = thread.title?.trim() || 'Untitled';
  return /\borchestrator$/i.test(title) ? title : `${title} orchestrator`;
}

export function threadUrgency(thread: OrgThread): { urgency: OrgUrgency; reason: string | null } {
  if (thread.status === 'error' || thread.status === 'broken') {
    return { urgency: 'blocked', reason: thread.lastError?.trim() || thread.status };
  }
  const block = visibleAgentBlock(thread);
  if (block) return { urgency: 'blocked', reason: block.reason };
  if (thread.status === 'running' || thread.status === 'queued') {
    return { urgency: 'running', reason: null };
  }
  return { urgency: 'idle', reason: null };
}

function moreUrgent(a: OrgUrgency, b: OrgUrgency): OrgUrgency {
  return URGENCY_RANK[a] >= URGENCY_RANK[b] ? a : b;
}

function live(t: { status: ThreadStatus }): boolean {
  return t.status !== 'archived';
}

function byCreated(a: OrgThread, b: OrgThread): number {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

/**
 * Threads by id with complete forward links: stored `quotaContinuationIds`
 * plus any chat whose `quotaContinuedFromId` points here (continued before
 * forward links existed).
 */
function withForwardLinks(threads: readonly OrgThread[]): Map<string, OrgThread> {
  const derived = new Map<string, string[]>();
  for (const t of threads) {
    const fromId = t.quotaContinuedFromId?.trim();
    if (!fromId || fromId === t.id) continue;
    derived.set(fromId, [...(derived.get(fromId) ?? []), t.id]);
  }
  const byId = new Map<string, OrgThread>();
  for (const t of threads) {
    const extra = derived.get(t.id);
    const links = extra ? [...new Set([...(t.quotaContinuationIds ?? []), ...extra])] : t.quotaContinuationIds;
    byId.set(t.id, links === t.quotaContinuationIds ? t : { ...t, quotaContinuationIds: links });
  }
  return byId;
}

type Chain = {
  headId: string;
  members: OrgThread[];
  tip: OrgThread;
};

/**
 * Build the org chart. Pass every thread you have (archived too, so a
 * continuation whose original was archived still finds its real parent).
 * Returns top-level nodes: the Chief of Staff (with every parentless orchestrator
 * under it) when it exists, otherwise the parentless orchestrators.
 */
export function buildOrgTree(threads: readonly OrgThread[]): OrgTreeNode[] {
  const byId = withForwardLinks(threads);
  const find = (id: string) => byId.get(id);

  // 1. Collapse quota chains along the forward links. A head is an orchestrator
  //    no other orchestrator continues into (a looped chain falls back to its oldest).
  const orchestrators = [...byId.values()].filter(isOrgOrchestratorThread).sort(byCreated);
  const continued = new Set(orchestrators.flatMap((t) => t.quotaContinuationIds ?? []));
  const heads = [
    ...orchestrators.filter((t) => !continued.has(t.id)),
    ...orchestrators.filter((t) => continued.has(t.id)),
  ];
  const headOf = new Map<string, string>();
  const chains = new Map<string, Chain>();
  for (const head of heads) {
    if (headOf.has(head.id)) continue;
    const members = [head, ...quotaContinuations(head, find).filter((m) => !headOf.has(m.id))].sort(byCreated);
    for (const m of members) headOf.set(m.id, head.id);
    const tip = liveContinuationTip(head, find) ?? (live(head) ? head : null);
    if (tip) chains.set(head.id, { headId: head.id, members, tip });
  }

  // 2. Chief of Staff chain: any live member flagged; oldest wins.
  let rootHead: string | null = null;
  for (const chain of [...chains.values()].sort((a, b) => byCreated(a.members[0]!, b.members[0]!))) {
    if (chain.members.some((m) => live(m) && m.rootOrchestrator)) {
      rootHead = chain.headId;
      break;
    }
  }

  // 3. Orchestrator parent links (chain → chain). Cycle or dead parent → implicit report.
  const parentChain = new Map<string, string | null>();
  for (const chain of chains.values()) {
    if (chain.headId === rootHead) {
      parentChain.set(chain.headId, null);
      continue;
    }
    const head = byId.get(chain.headId)!;
    const rawParent = head.parentThreadId?.trim();
    const parentHead = rawParent ? headOf.get(rawParent) : undefined;
    parentChain.set(
      chain.headId,
      parentHead && parentHead !== chain.headId && chains.has(parentHead) ? parentHead : null,
    );
  }
  for (const headId of chains.keys()) {
    const seen = new Set<string>([headId]);
    let cur = parentChain.get(headId) ?? null;
    while (cur) {
      if (seen.has(cur)) {
        parentChain.set(headId, null);
        break;
      }
      seen.add(cur);
      cur = parentChain.get(cur) ?? null;
    }
  }

  // 4. Workspaces → owning orchestrator chain.
  const workspaceChats = new Map<string, OrgThread[]>(); // headId → chats
  for (const t of byId.values()) {
    if (!live(t) || isOrgOrchestratorThread(t)) continue;
    const owner = owningOrchestratorHead(t, find, headOf);
    if (!owner || !chains.has(owner)) continue;
    const list = workspaceChats.get(owner) ?? [];
    list.push(t);
    workspaceChats.set(owner, list);
  }

  const childrenOf = new Map<string | null, string[]>();
  for (const [headId, parent] of parentChain) {
    let key = parent;
    if (key === null && rootHead && headId !== rootHead) key = rootHead;
    const list = childrenOf.get(key) ?? [];
    list.push(headId);
    childrenOf.set(key, list);
  }

  const build = (headId: string, depth: number, parentTipId: string | null, path: Set<string>): OrgTreeNode => {
    const chain = chains.get(headId)!;
    const tip = chain.tip;
    const head = chain.members[0]!;
    const own = threadUrgency(tip);
    const workspaces = groupWorkspaces(workspaceChats.get(headId) ?? []);
    const nextPath = new Set(path).add(headId);
    const kids = (childrenOf.get(headId) ?? [])
      .filter((id) => !nextPath.has(id))
      .sort((a, b) => byCreated(chains.get(a)!.members[0]!, chains.get(b)!.members[0]!))
      .map((id) => build(id, depth + 1, tip.id, nextPath));
    const rollup: OrgRollup = { workspaces: 0, orchestrators: 0, blocked: 0, running: 0, idle: 0, urgency: 'idle' };
    for (const ws of workspaces) {
      rollup.workspaces += 1;
      rollup[ws.urgency] += 1;
      rollup.urgency = moreUrgent(rollup.urgency, ws.urgency);
    }
    for (const kid of kids) {
      rollup.orchestrators += 1 + kid.rollup.orchestrators;
      rollup.workspaces += kid.rollup.workspaces;
      rollup.blocked += kid.rollup.blocked + (kid.urgency === 'blocked' ? 1 : 0);
      rollup.running += kid.rollup.running + (kid.urgency === 'running' ? 1 : 0);
      rollup.idle += kid.rollup.idle + (kid.urgency === 'idle' ? 1 : 0);
      rollup.urgency = moreUrgent(rollup.urgency, moreUrgent(kid.urgency, kid.rollup.urgency));
    }
    const isRoot = headId === rootHead;
    return {
      id: tip.id,
      chainIds: chain.members.map((m) => m.id),
      title: tip.title?.trim() || 'Untitled',
      goal: (head.sourceRef || tip.sourceRef || '').trim(),
      rootOrchestrator: isRoot,
      parentId: parentTipId,
      implicitParent: !isRoot && parentChain.get(headId) === null,
      depth,
      status: tip.status,
      urgency: own.urgency,
      blockedReason: own.reason,
      agent: tip.agent,
      orchestrators: kids,
      workspaces,
      rollup,
    };
  };

  if (rootHead) return [build(rootHead, 0, null, new Set())];
  return (childrenOf.get(null) ?? [])
    .sort((a, b) => byCreated(chains.get(a)!.members[0]!, chains.get(b)!.members[0]!))
    .map((id) => build(id, 1, null, new Set()));
}

/** The orchestrator chain that owns this workspace — the same resolve wakes use. */
function owningOrchestratorHead(
  thread: OrgThread,
  find: (id: string) => OrgThread | undefined,
  headOf: Map<string, string>,
): string | null {
  const r = resolveOrchestratorAncestor(thread, find);
  return r.ok || r.reason === 'archived' ? (headOf.get(r.orchestrator.id) ?? null) : null;
}

function groupWorkspaces(chats: OrgThread[]): OrgWorkspace[] {
  const byPath = new Map<string, OrgThread[]>();
  for (const chat of chats) {
    const key = chat.worktreePath?.trim() ? normalizeWorktreePath(chat.worktreePath) : `chat:${chat.id}`;
    const list = byPath.get(key) ?? [];
    list.push(chat);
    byPath.set(key, list);
  }
  const out: OrgWorkspace[] = [];
  for (const group of byPath.values()) {
    group.sort(byCreated);
    let urgency: OrgUrgency = 'idle';
    let reason: string | null = null;
    let status: ThreadStatus = group[group.length - 1]!.status;
    for (const chat of group) {
      const u = threadUrgency(chat);
      if (URGENCY_RANK[u.urgency] > URGENCY_RANK[urgency]) {
        urgency = u.urgency;
        reason = u.reason;
        status = chat.status;
      }
    }
    const primary = group[0]!;
    out.push({
      id: group[group.length - 1]!.id,
      title: primary.title?.trim() || 'Untitled',
      repoPath: primary.repoPath,
      worktreePath: primary.worktreePath,
      status,
      urgency,
      blockedReason: reason,
      chatIds: group.map((c) => c.id),
    });
  }
  return out.sort((a, b) => URGENCY_RANK[b.urgency] - URGENCY_RANK[a.urgency]);
}

/** Node whose chain contains `id` (any member, not only the tip). */
export function findOrgNode(roots: readonly OrgTreeNode[], id: string): OrgTreeNode | null {
  for (const node of roots) {
    if (node.chainIds.includes(id)) return node;
    const hit = findOrgNode(node.orchestrators, id);
    if (hit) return hit;
  }
  return null;
}

/** Every orchestrator node in the forest (Chief of Staff included). */
export function flattenOrgTree(roots: readonly OrgTreeNode[]): OrgTreeNode[] {
  const out: OrgTreeNode[] = [];
  const walk = (nodes: readonly OrgTreeNode[]) => {
    for (const n of nodes) {
      out.push(n);
      walk(n.orchestrators);
    }
  };
  walk(roots);
  return out;
}

/** Depth the org chart gives this chat (top = 0, parentless orchestrators = 1). Null when not a live orchestrator. */
export function orgDepthOf(roots: readonly OrgTreeNode[], id: string): number | null {
  return findOrgNode(roots, id)?.depth ?? null;
}

/** Live orchestrators in the org (Chief of Staff excluded, quota chains counted once). */
export function orgOrchestratorCount(roots: readonly OrgTreeNode[]): number {
  return flattenOrgTree(roots).filter((n) => !n.rootOrchestrator).length;
}

/**
 * Whether a new orchestrator may report to `parentId`. Null when allowed;
 * otherwise the reason to show the coordinator.
 */
export function createOrchestratorBlockedReason(
  roots: readonly OrgTreeNode[],
  parentId: string,
): string | null {
  const parent = findOrgNode(roots, parentId);
  if (!parent) return `Parent ${parentId} is not a live orchestrator or the ${TOP_CHAT_LABEL}.`;
  const depth = parent.depth + 1;
  if (depth > MAX_ORCHESTRATOR_DEPTH) {
    return `Orchestrator depth cap (${MAX_ORCHESTRATOR_DEPTH}) reached: ${orgDisplayName(parent)} is already at depth ${parent.depth}. Open a workspace with create_workspace instead, or delegate to an existing orchestrator.`;
  }
  const count = orgOrchestratorCount(roots);
  if (count >= MAX_ORCHESTRATORS_PER_ROOT) {
    return `Orchestrator cap (${MAX_ORCHESTRATORS_PER_ROOT}) reached for this org (${count} live orchestrators). Reuse an existing orchestrator (list_org) or archive one that is done.`;
  }
  return null;
}

/**
 * Display name of the orchestrator this chat reports to, for the turn reminder.
 * Skips quota continuations (their parent link is the earlier self). Null for
 * the Chief of Staff and for parentless orchestrators (they report to it in views).
 */
export function orgReportsToName(
  thread: OrgThread,
  find: (id: string) => OrgThread | null | undefined,
): string | null {
  if (thread.rootOrchestrator) return null;
  let current: OrgThread = thread;
  const seen = new Set<string>([current.id]);
  for (let hop = 0; hop < MAX_ORCHESTRATOR_ANCESTOR_HOPS; hop++) {
    const parentId = current.parentThreadId?.trim();
    if (!parentId || seen.has(parentId)) return null;
    seen.add(parentId);
    const parent = find(parentId);
    if (!parent || !isOrgOrchestratorThread(parent)) return null;
    // A quota continuation's parent link is its earlier self; keep climbing.
    const earlierSelf =
      parent.quotaContinuationIds?.includes(current.id) || current.quotaContinuedFromId === parent.id;
    if (!earlierSelf) return parent.status === 'archived' ? null : orgDisplayName(parent);
    current = parent;
  }
  return null;
}
