/**
 * Org chart: Chief Orchestrator → Orchestrators → workspaces → agents.
 *
 * Browser-safe (type imports + pure helpers only) so the desktop renderer can
 * alias it as `@sideboard/org-tree` and the MCP `list_org` tool can share it.
 *
 * Rules:
 * - An orchestrator is an orchestration chat (`sourceType: 'orchestration'` or a
 *   Global chat). The Chief Orchestrator is the one flagged `chiefOrchestrator`.
 * - A quota continuation (`quotaContinuedFromId`) is the same orchestrator on a
 *   new agent. The chain collapses into one node; the newest live member is
 *   the tip. A continuation never renders as a sub-orchestrator.
 * - An orchestrator with no live orchestrator parent reports to the Chief Orchestrator
 *   (`implicitParent`). Existing parentless chats are not migrated in data.
 * - Workspaces are worktree chats grouped by checkout under the orchestrator that
 *   created them (walking fork parents, like `connectedOrchestrator`).
 */
import { visibleAgentBlock } from '../board/agent-block-view.js';
import { normalizeWorktreePath } from '../git/worktree-labels.js';
import type { Thread, ThreadStatus } from '../types/thread.js';

import { TOP_CHAT_LABEL } from './top-chat-label.js';

export { wouldCreateParentCycle } from '../threads/parent-cycle.js';
export * from './top-chat-label.js';

/** Keep in sync with store/global-workspace GLOBAL_WORKSPACE_ID (that file imports Node). */
const GLOBAL_WORKSPACE_ID = '__global__';

/** Deepest orchestrator level below the Chief Orchestrator (top = 0, its reports = 1). */
export const MAX_ORCHESTRATOR_DEPTH = 3;
/** Most live orchestrators in one org (everything under the Chief Orchestrator). */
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
  chiefOrchestrator?: boolean;
  quotaContinuedFromId?: string | null;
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
  chiefOrchestrator: boolean;
  /** Tip id of the parent node; null at the top. */
  parentId: string | null;
  /** True when this chat has no live orchestrator parent and reports to the Chief Orchestrator in views only. */
  implicitParent: boolean;
  /** Chief Orchestrator = 0; its reports = 1. */
  depth: number;
  status: ThreadStatus;
  urgency: OrgUrgency;
  blockedReason: string | null;
  agent: Thread['agent'];
  orchestrators: OrgTreeNode[];
  workspaces: OrgWorkspace[];
  rollup: OrgRollup;
}

export function isOrgOrchestratorThread(
  thread: Pick<Thread, 'sourceType' | 'repoPath'> | null | undefined,
): boolean {
  return Boolean(
    thread && (thread.sourceType === 'orchestration' || thread.repoPath === GLOBAL_WORKSPACE_ID),
  );
}

export function isChiefOrchestratorThread(
  thread: (Pick<Thread, 'sourceType' | 'repoPath'> & { chiefOrchestrator?: boolean }) | null | undefined,
): boolean {
  return Boolean(thread?.chiefOrchestrator) && isOrgOrchestratorThread(thread);
}

/** User-facing name: TOP_CHAT_LABEL for the top chat, or "<title> orchestrator". */
export function orgDisplayName(
  thread: Pick<Thread, 'title'> & { chiefOrchestrator?: boolean },
): string {
  if (thread.chiefOrchestrator) return TOP_CHAT_LABEL;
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

/** Oldest member of a quota-continuation chain (cycle-safe). */
function chainHeadId(thread: OrgThread, byId: Map<string, OrgThread>): string {
  let current = thread;
  const seen = new Set<string>([current.id]);
  for (let hop = 0; hop < 64; hop++) {
    const fromId = current.quotaContinuedFromId?.trim();
    if (!fromId || seen.has(fromId)) break;
    const from = byId.get(fromId);
    if (!from || !isOrgOrchestratorThread(from)) break;
    seen.add(fromId);
    current = from;
  }
  return current.id;
}

type Chain = {
  headId: string;
  members: OrgThread[];
  tip: OrgThread;
};

/**
 * Build the org chart. Pass every thread you have (archived too, so a
 * continuation whose original was archived still finds its real parent).
 * Returns top-level nodes: the Chief Orchestrator (with every parentless orchestrator
 * under it) when it exists, otherwise the parentless orchestrators.
 */
export function buildOrgTree(threads: readonly OrgThread[]): OrgTreeNode[] {
  const byId = new Map<string, OrgThread>();
  for (const t of threads) byId.set(t.id, t);

  // 1. Collapse quota chains.
  const chainsByHead = new Map<string, OrgThread[]>();
  const headOf = new Map<string, string>();
  for (const t of threads) {
    if (!isOrgOrchestratorThread(t)) continue;
    const head = chainHeadId(t, byId);
    headOf.set(t.id, head);
    const list = chainsByHead.get(head) ?? [];
    list.push(t);
    chainsByHead.set(head, list);
  }
  const chains = new Map<string, Chain>();
  for (const [headId, members] of chainsByHead) {
    members.sort(byCreated);
    const liveMembers = members.filter(live);
    if (liveMembers.length === 0) continue;
    chains.set(headId, { headId, members, tip: liveMembers[liveMembers.length - 1]! });
  }

  // 2. Chief Orchestrator chain: any live member flagged; oldest wins.
  let cosHead: string | null = null;
  for (const chain of [...chains.values()].sort((a, b) => byCreated(a.members[0]!, b.members[0]!))) {
    if (chain.members.some((m) => live(m) && m.chiefOrchestrator)) {
      cosHead = chain.headId;
      break;
    }
  }

  // 3. Orchestrator parent links (chain → chain). Cycle or dead parent → implicit report.
  const parentChain = new Map<string, string | null>();
  for (const chain of chains.values()) {
    if (chain.headId === cosHead) {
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
  for (const t of threads) {
    if (!live(t) || isOrgOrchestratorThread(t)) continue;
    const owner = owningOrchestratorHead(t, byId, headOf);
    if (!owner || !chains.has(owner)) continue;
    const list = workspaceChats.get(owner) ?? [];
    list.push(t);
    workspaceChats.set(owner, list);
  }

  const childrenOf = new Map<string | null, string[]>();
  for (const [headId, parent] of parentChain) {
    let key = parent;
    if (key === null && cosHead && headId !== cosHead) key = cosHead;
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
    const isChief = headId === cosHead;
    return {
      id: tip.id,
      chainIds: chain.members.map((m) => m.id),
      title: tip.title?.trim() || 'Untitled',
      goal: (head.sourceRef || tip.sourceRef || '').trim(),
      chiefOrchestrator: isChief,
      parentId: parentTipId,
      implicitParent: !isChief && parentChain.get(headId) === null,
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

  if (cosHead) return [build(cosHead, 0, null, new Set())];
  return (childrenOf.get(null) ?? [])
    .sort((a, b) => byCreated(chains.get(a)!.members[0]!, chains.get(b)!.members[0]!))
    .map((id) => build(id, 1, null, new Set()));
}

/** Walk fork parents through worktree chats to the orchestrator that owns this workspace. */
function owningOrchestratorHead(
  thread: OrgThread,
  byId: Map<string, OrgThread>,
  headOf: Map<string, string>,
): string | null {
  const seen = new Set<string>([thread.id]);
  let current: OrgThread | undefined = thread;
  for (let hop = 0; hop < 6 && current; hop++) {
    const parentId = current.parentThreadId?.trim();
    if (!parentId || seen.has(parentId)) return null;
    seen.add(parentId);
    const parent = byId.get(parentId);
    if (!parent) return null;
    if (isOrgOrchestratorThread(parent)) return headOf.get(parent.id) ?? null;
    current = parent;
  }
  return null;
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

/** Every orchestrator node in the forest (Chief Orchestrator included). */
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

/** Live orchestrators in the org (Chief Orchestrator excluded, quota chains counted once). */
export function orgOrchestratorCount(roots: readonly OrgTreeNode[]): number {
  return flattenOrgTree(roots).filter((n) => !n.chiefOrchestrator).length;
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
 * the Chief Orchestrator and for parentless orchestrators (they report to it in views).
 */
export function orgReportsToName(
  thread: OrgThread,
  find: (id: string) => OrgThread | null | undefined,
): string | null {
  if (thread.chiefOrchestrator) return null;
  let head: OrgThread = thread;
  const seen = new Set<string>([head.id]);
  for (let hop = 0; hop < 64; hop++) {
    const fromId = head.quotaContinuedFromId?.trim();
    if (!fromId || seen.has(fromId)) break;
    const from = find(fromId);
    if (!from || !isOrgOrchestratorThread(from)) break;
    seen.add(fromId);
    head = from;
  }
  const parentId = head.parentThreadId?.trim();
  if (!parentId || seen.has(parentId)) return null;
  const parent = find(parentId);
  if (!parent || parent.status === 'archived' || !isOrgOrchestratorThread(parent)) return null;
  return orgDisplayName(parent);
}
