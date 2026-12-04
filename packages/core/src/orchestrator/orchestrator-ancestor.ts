import { isOrchestratorThread } from '../store/global-workspace.js';
import { listThreads } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';

/** Hop cap for parent and quota-continuation walks (cycle guard backs it up). */
export const MAX_ORCHESTRATOR_ANCESTOR_HOPS = 16;

export type AncestorNode = Pick<
  Thread,
  | 'id'
  | 'title'
  | 'parentThreadId'
  | 'sourceType'
  | 'repoPath'
  | 'status'
  | 'quotaContinuedFromId'
  | 'createdAt'
>;

export type OrchestratorAncestorSkip =
  | 'no-parent'
  | 'not-found'
  | 'no-orchestrator'
  | 'archived'
  | 'cycle'
  | 'self';

export type OrchestratorAncestor<T> =
  | {
      ok: true;
      /** Chat to wake: the nearest orchestration ancestor, or its live quota continuation. */
      orchestrator: T;
      /** The child's direct parent when it is not the orchestration chat (fork / stack layer). */
      via: T | null;
    }
  | { ok: false; reason: OrchestratorAncestorSkip };

export interface ResolveOrchestratorAncestorOpts<T> {
  /** Threads whose `quotaContinuedFromId` is `id`. Defaults to a scan of the thread store. */
  continuationsOf?: (id: string) => T[];
}

/**
 * Nearest orchestration chat above `child`. `fork_workspace` and PR stack
 * layers parent a chat to the worktree chat it came from, so the
 * orchestrator can be a grandparent or further up. Archived worktree chats
 * on the way still describe lineage, so the walk passes through them. An
 * archived orchestrator does not wake — unless a live quota continuation of
 * it exists, which is where the user is working now.
 */
export function resolveOrchestratorAncestor<T extends AncestorNode>(
  child: Pick<T, 'id' | 'parentThreadId'>,
  find: (id: string) => T | null | undefined,
  opts?: ResolveOrchestratorAncestorOpts<T>,
): OrchestratorAncestor<T> {
  let nextId = child.parentThreadId?.trim();
  if (!nextId) return { ok: false, reason: 'no-parent' };
  const seen = new Set<string>([child.id]);
  let via: T | null = null;
  for (let hop = 0; hop < MAX_ORCHESTRATOR_ANCESTOR_HOPS && nextId; hop++) {
    if (seen.has(nextId)) return { ok: false, reason: 'cycle' };
    seen.add(nextId);
    const node = find(nextId);
    if (!node) return { ok: false, reason: hop === 0 ? 'not-found' : 'no-orchestrator' };
    if (isOrchestratorThread(node)) {
      const continuationsOf = opts?.continuationsOf ?? storeContinuationsOf<T>();
      const target = liveContinuationTip(node, continuationsOf) ?? node;
      if (target.status === 'archived') return { ok: false, reason: 'archived' };
      if (target.id === child.id) return { ok: false, reason: 'self' };
      return { ok: true, orchestrator: target, via };
    }
    via ??= node;
    nextId = node.parentThreadId?.trim();
  }
  return { ok: false, reason: nextId ? 'cycle' : 'no-orchestrator' };
}

/**
 * Newest live quota continuation of `orch`, followed to the end of the chain.
 * Children keep pointing at the chat that hit its quota; the continuation is
 * the one the user is using. Null when there is none.
 */
function liveContinuationTip<T extends AncestorNode>(
  orch: T,
  continuationsOf: (id: string) => T[],
): T | null {
  const seen = new Set<string>([orch.id]);
  let tip: T | null = null;
  let current = orch;
  for (let hop = 0; hop < MAX_ORCHESTRATOR_ANCESTOR_HOPS; hop++) {
    const next = continuationsOf(current.id)
      .filter((t) => t.status !== 'archived' && !seen.has(t.id) && isOrchestratorThread(t))
      .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0];
    if (!next) break;
    seen.add(next.id);
    tip = next;
    current = next;
  }
  return tip;
}

/** One store scan per resolve, only when an orchestration ancestor is found. */
function storeContinuationsOf<T extends AncestorNode>(): (id: string) => T[] {
  let byFrom: Map<string, T[]> | null = null;
  return (id) => {
    if (!byFrom) {
      byFrom = new Map();
      for (const t of listThreads()) {
        const from = t.quotaContinuedFromId?.trim();
        if (!from) continue;
        const list = byFrom.get(from) ?? [];
        list.push(t as unknown as T);
        byFrom.set(from, list);
      }
    }
    return byFrom.get(id) ?? [];
  };
}
