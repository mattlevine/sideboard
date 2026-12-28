/**
 * The fleet: every orchestrator side by side, each with the workspaces it owns.
 *
 * Pure helpers over thread records; the MCP `list_org` tool and the
 * `send_to_chat` ownedBy hint share it.
 *
 * Rules:
 * - An orchestrator is an orchestration chat (`sourceType: 'orchestration'` or a
 *   Global chat). Orchestrators are flat peers: no orchestrator sits above
 *   another, whatever older `parentThreadId` links say.
 * - A quota continuation is the same orchestrator on a new agent. Chains follow
 *   the forward links (`quotaContinuationIds`, plus links derived from
 *   `quotaContinuedFromId` for chats continued before those existed) and
 *   collapse into one node whose tip is `liveContinuationTip` — the same tip
 *   wakes use.
 * - A workspace belongs to the orchestrator `resolveOrchestratorAncestor`
 *   names (the walk wakes use), grouped by checkout. Forks and stack layers
 *   nest under the worktree chat they came from and land on the same owner.
 * - Oldest first.
 */
import { visibleAgentBlock } from '../board/agent-block-view.js';
import { normalizeWorktreePath } from '../git/worktree-labels.js';
import { isOrchestratorThread } from '../store/orchestrator-thread.js';
import type { PeerNote } from '../types/peer-note.js';
import type { Thread, ThreadStatus } from '../types/thread.js';
import { liveContinuationTip, quotaContinuations, resolveOrchestratorAncestor } from './orchestrator-ancestor.js';

/** Most-urgent first. `blocked` includes a failed (error/broken) chat. */
export type FleetUrgency = 'blocked' | 'running' | 'idle';

const URGENCY_RANK: Record<FleetUrgency, number> = { blocked: 2, running: 1, idle: 0 };

export type FleetThread = Pick<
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
> & Partial<Pick<Thread, 'prUrl' | 'prState'>> & {
  quotaContinuedFromId?: string | null;
  quotaContinuationIds?: string[];
  subOrchestrator?: boolean;
  peerNotes?: PeerNote[];
  externalHost?: Thread['externalHost'];
  queue?: string[];
  messages?: Array<{ role: string; ts?: string; origin?: string }>;
};

export interface FleetWorkspace {
  /** Newest live chat on this checkout. */
  id: string;
  title: string;
  repoPath: string;
  worktreePath: string;
  status: ThreadStatus;
  urgency: FleetUrgency;
  blockedReason: string | null;
  chatIds: string[];
}

export interface FleetRollup {
  workspaces: number;
  blocked: number;
  running: number;
  idle: number;
  /** Most urgent across this orchestrator's workspaces (not the orchestrator itself). */
  urgency: FleetUrgency;
}

export interface FleetOrchestrator {
  /** Chain tip (the chat to open). */
  id: string;
  /** Oldest → newest; length > 1 when quota continuations collapsed. */
  chainIds: string[];
  title: string;
  goal: string;
  status: ThreadStatus;
  urgency: FleetUrgency;
  blockedReason: string | null;
  agent: Thread['agent'];
  workspaces: FleetWorkspace[];
  rollup: FleetRollup;
  /** Peer notes waiting for this orchestrator's next turn. */
  pendingNotes: number;
  /** Set when a chat in another app runs this orchestrator ("Claude", "Codex"). */
  runFrom?: string;
  /** That orchestrator's held queue: wakes and messages waiting for the outside chat. */
  held?: number;
}

/** Same predicate as `store/orchestrator-thread.ts` (kept under the fleet name). */
export const isFleetOrchestratorThread = isOrchestratorThread;

/** User-facing name: "<title> orchestrator". */
export function orchestratorDisplayName(thread: Pick<Thread, 'title'>): string {
  const title = thread.title?.trim() || 'Untitled';
  return /\borchestrator$/i.test(title) ? title : `${title} orchestrator`;
}

export function threadUrgency(thread: FleetThread): { urgency: FleetUrgency; reason: string | null } {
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

function moreUrgent(a: FleetUrgency, b: FleetUrgency): FleetUrgency {
  return URGENCY_RANK[a] >= URGENCY_RANK[b] ? a : b;
}

function live(t: { status: ThreadStatus }): boolean {
  return t.status !== 'archived';
}

function byCreated(a: FleetThread, b: FleetThread): number {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

/**
 * Threads by id with complete forward links: stored `quotaContinuationIds`
 * plus any chat whose `quotaContinuedFromId` points here (continued before
 * forward links existed).
 */
function withForwardLinks<T extends FleetThread>(threads: readonly T[]): Map<string, T> {
  const derived = new Map<string, string[]>();
  for (const t of threads) {
    const fromId = t.quotaContinuedFromId?.trim();
    if (!fromId || fromId === t.id) continue;
    derived.set(fromId, [...(derived.get(fromId) ?? []), t.id]);
  }
  const byId = new Map<string, T>();
  for (const t of threads) {
    const extra = derived.get(t.id);
    const links = extra ? [...new Set([...(t.quotaContinuationIds ?? []), ...extra])] : t.quotaContinuationIds;
    byId.set(t.id, links === t.quotaContinuationIds ? t : { ...t, quotaContinuationIds: links });
  }
  return byId;
}

type Chain = { headId: string; members: FleetThread[]; tip: FleetThread };

/** Quota chains of live orchestrators, keyed by head id, plus member → head. */
function orchestratorChains(byId: Map<string, FleetThread>): { chains: Map<string, Chain>; headOf: Map<string, string> } {
  const find = (id: string) => byId.get(id);
  // A head is an orchestrator no other orchestrator continues into (a looped chain falls back to its oldest).
  const orchestrators = [...byId.values()].filter(isFleetOrchestratorThread).sort(byCreated);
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
  return { chains, headOf };
}

/**
 * Build the fleet. Pass every thread you have (archived too, so a
 * continuation whose original was archived still collects its workspaces).
 * One node per live orchestrator (quota chains collapsed), oldest first.
 */
export function buildFleet(threads: readonly FleetThread[]): FleetOrchestrator[] {
  const byId = withForwardLinks(threads);
  const { chains, headOf } = orchestratorChains(byId);

  const { owned: workspaceChats } = assignWorkspaceChats(byId, chains, headOf);

  const out: FleetOrchestrator[] = [];
  for (const chain of chains.values()) {
    const { tip, members } = chain;
    const head = members[0]!;
    const own = threadUrgency(tip);
    const workspaces = groupWorkspaces(workspaceChats.get(chain.headId) ?? []);
    const rollup: FleetRollup = { workspaces: 0, blocked: 0, running: 0, idle: 0, urgency: 'idle' };
    for (const ws of workspaces) {
      rollup.workspaces += 1;
      rollup[ws.urgency] += 1;
      rollup.urgency = moreUrgent(rollup.urgency, ws.urgency);
    }
    out.push({
      id: tip.id,
      chainIds: members.map((m) => m.id),
      title: tip.title?.trim() || 'Untitled',
      goal: (head.sourceRef || tip.sourceRef || '').trim(),
      status: tip.status,
      urgency: own.urgency,
      blockedReason: own.reason,
      agent: tip.agent,
      workspaces,
      rollup,
      pendingNotes: members.reduce((n, m) => n + (m.peerNotes ?? []).filter((x) => !x.deliveredAt).length, 0),
      ...(tip.externalHost?.label ? { runFrom: tip.externalHost.label } : {}),
      ...(tip.externalHost && tip.queue?.length ? { held: tip.queue.length } : {}),
    });
  }
  const headCreated = (n: FleetOrchestrator) => byId.get(n.chainIds[0]!)!;
  return out.sort((a, b) => byCreated(headCreated(a), headCreated(b)));
}

/** Live workspace chats by owning orchestrator chain head, and the ones no live orchestrator owns. */
function assignWorkspaceChats(
  byId: Map<string, FleetThread>,
  chains: Map<string, unknown>,
  headOf: Map<string, string>,
): { owned: Map<string, FleetThread[]>; unowned: FleetThread[] } {
  const find = (id: string) => byId.get(id);
  const owned = new Map<string, FleetThread[]>(); // headId → chats
  const unowned: FleetThread[] = [];
  for (const t of byId.values()) {
    if (!live(t) || isFleetOrchestratorThread(t)) continue;
    const r = resolveOrchestratorAncestor(t, find);
    const owner = r.ok || r.reason === 'archived' ? headOf.get(r.orchestrator.id) : undefined;
    if (!owner || !chains.has(owner)) {
      unowned.push(t);
      continue;
    }
    owned.set(owner, [...(owned.get(owner) ?? []), t]);
  }
  return { owned, unowned };
}

/**
 * Workspaces no live orchestrator owns (started from the sidebar, the Board,
 * or a caller with no Sideboard chat). `buildFleet` leaves them out; the
 * outside fleet view lists them so nothing that caller started disappears.
 */
export function buildUnownedWorkspaces(threads: readonly FleetThread[]): FleetWorkspace[] {
  const byId = withForwardLinks(threads);
  const { chains, headOf } = orchestratorChains(byId);
  return groupWorkspaces(assignWorkspaceChats(byId, chains, headOf).unowned);
}

function groupWorkspaces(chats: FleetThread[]): FleetWorkspace[] {
  const byPath = new Map<string, FleetThread[]>();
  for (const chat of chats) {
    const key = chat.worktreePath?.trim() ? normalizeWorktreePath(chat.worktreePath) : `chat:${chat.id}`;
    byPath.set(key, [...(byPath.get(key) ?? []), chat]);
  }
  const out: FleetWorkspace[] = [];
  for (const group of byPath.values()) {
    group.sort(byCreated);
    let urgency: FleetUrgency = 'idle';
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

/** Orchestrator whose chain contains `id` (any member, not only the tip). */
export function findFleetOrchestrator(fleet: readonly FleetOrchestrator[], id: string): FleetOrchestrator | null {
  return fleet.find((n) => n.chainIds.includes(id)) ?? null;
}

/** Orchestrator that owns chat `id`: its own node, or the one a workspace chat resolves to. */
export function fleetOwnerOf(fleet: readonly FleetOrchestrator[], id: string): FleetOrchestrator | null {
  return (
    findFleetOrchestrator(fleet, id) ??
    fleet.find((n) => n.workspaces.some((ws) => ws.chatIds.includes(id))) ??
    null
  );
}
