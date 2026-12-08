/**
 * Org chart: orchestrators → sub-orchestrators → workspaces → agents.
 *
 * A hierarchy layer over `buildFleet` (`fleet.ts`), which already collapses
 * quota chains and assigns workspaces to their owner. This file adds the parent
 * links between orchestrators: a sub-orchestrator's `parentThreadId` (set by
 * `create_orchestrator`, which also stamps `subOrchestrator`), read from its
 * chain head because a continuation's parent is its earlier self. A fork of an
 * orchestrator has a parent too but no marker, so it stays top level. A parent that is archived or loops puts the
 * chat at the top level. Top-level orchestrators are the fleet's peers.
 *
 * Browser-safe (type imports + pure helpers only) so the desktop renderer can
 * alias it as `@sideboard/org-tree` and the MCP tools can share it.
 */
import {
  buildFleet,
  isFleetOrchestratorThread,
  orchestratorDisplayName,
  type FleetOrchestrator,
  type FleetThread,
  type FleetUrgency,
  type FleetWorkspace,
} from './fleet.js';
import { MAX_ORCHESTRATOR_ANCESTOR_HOPS } from './orchestrator-ancestor.js';

export { wouldCreateParentCycle } from '../threads/parent-cycle.js';

/** Deepest sub-orchestrator level (top-level orchestrators = 0), so three levels in all. */
export const MAX_ORCHESTRATOR_DEPTH = 2;
/** Most live orchestrators across the whole org chart (a quota chain counts once). */
export const MAX_ORCHESTRATORS_PER_ROOT = 16;

export type OrgUrgency = FleetUrgency;
export type OrgThread = FleetThread;
export type OrgWorkspace = FleetWorkspace;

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

export interface OrgTreeNode extends Omit<FleetOrchestrator, 'rollup'> {
  /** Tip id of the parent node; null at the top. */
  parentId: string | null;
  /** Top-level orchestrators = 0; their sub-orchestrators = 1. */
  depth: number;
  orchestrators: OrgTreeNode[];
  rollup: OrgRollup;
}

export const isOrgOrchestratorThread = isFleetOrchestratorThread;
export const orgDisplayName = orchestratorDisplayName;

const URGENCY_RANK: Record<OrgUrgency, number> = { blocked: 2, running: 1, idle: 0 };

function moreUrgent(a: OrgUrgency, b: OrgUrgency): OrgUrgency {
  return URGENCY_RANK[a] >= URGENCY_RANK[b] ? a : b;
}

/**
 * Build the org chart. Pass every thread you have (archived too, so a
 * continuation whose original was archived still finds its real parent).
 * Returns the top-level orchestrators, oldest first.
 */
export function buildOrgTree(threads: readonly OrgThread[]): OrgTreeNode[] {
  const fleet = buildFleet(threads);
  const byId = new Map(threads.map((t) => [t.id, t]));
  const nodeOf = new Map<string, FleetOrchestrator>();
  for (const n of fleet) for (const id of n.chainIds) nodeOf.set(id, n);

  const parentOf = new Map<FleetOrchestrator, FleetOrchestrator | null>();
  for (const n of fleet) {
    // Only create_orchestrator's marker makes a parent link a reporting line; an
    // orchestration fork also points at its source but stays top level.
    const head = byId.get(n.chainIds[0]!);
    const raw = head?.subOrchestrator ? head.parentThreadId?.trim() : undefined;
    const parent = raw ? nodeOf.get(raw) : undefined;
    parentOf.set(n, parent && parent !== n ? parent : null);
  }
  // A parent loop: the first member reached becomes top level.
  for (const n of fleet) {
    const seen = new Set<FleetOrchestrator>([n]);
    let cur = parentOf.get(n) ?? null;
    while (cur) {
      if (seen.has(cur)) {
        parentOf.set(n, null);
        break;
      }
      seen.add(cur);
      cur = parentOf.get(cur) ?? null;
    }
  }

  const childrenOf = new Map<FleetOrchestrator | null, FleetOrchestrator[]>();
  for (const n of fleet) {
    const key = parentOf.get(n) ?? null;
    childrenOf.set(key, [...(childrenOf.get(key) ?? []), n]);
  }

  const build = (n: FleetOrchestrator, depth: number, parentId: string | null): OrgTreeNode => {
    const kids = (childrenOf.get(n) ?? []).map((k) => build(k, depth + 1, n.id));
    const rollup: OrgRollup = { ...n.rollup, orchestrators: 0 };
    for (const kid of kids) {
      rollup.orchestrators += 1 + kid.rollup.orchestrators;
      rollup.workspaces += kid.rollup.workspaces;
      rollup.blocked += kid.rollup.blocked + (kid.urgency === 'blocked' ? 1 : 0);
      rollup.running += kid.rollup.running + (kid.urgency === 'running' ? 1 : 0);
      rollup.idle += kid.rollup.idle + (kid.urgency === 'idle' ? 1 : 0);
      rollup.urgency = moreUrgent(rollup.urgency, moreUrgent(kid.urgency, kid.rollup.urgency));
    }
    return { ...n, parentId, depth, orchestrators: kids, rollup };
  };
  return (childrenOf.get(null) ?? []).map((n) => build(n, 0, null));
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

/** Every orchestrator node in the forest. */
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

/** Depth the org chart gives this chat (top level = 0). Null when not a live orchestrator. */
export function orgDepthOf(roots: readonly OrgTreeNode[], id: string): number | null {
  return findOrgNode(roots, id)?.depth ?? null;
}

/** Live orchestrators in the org (quota chains counted once). */
export function orgOrchestratorCount(roots: readonly OrgTreeNode[]): number {
  return flattenOrgTree(roots).length;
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
  if (!parent) return `Parent ${parentId} is not a live orchestrator.`;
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
 * a top-level orchestrator, including a fork (parent link without `subOrchestrator`).
 */
export function orgReportsToName(
  thread: OrgThread,
  find: (id: string) => OrgThread | null | undefined,
): string | null {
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
    if (!earlierSelf) {
      // `current` is the chain head; only a create_orchestrator chat reports to its parent.
      if (!current.subOrchestrator) return null;
      return parent.status === 'archived' ? null : orgDisplayName(parent);
    }
    current = parent;
  }
  return null;
}
