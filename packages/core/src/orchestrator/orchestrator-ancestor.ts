import { isOrchestratorThread } from '../store/orchestrator-thread.js';
import type { Thread } from '../types/thread.js';

/**
 * Which orchestration chat a worktree chat reports to. Pure (no Node or store
 * imports): core passes `readThread`, the desktop renderer aliases this file as
 * `@sideboard/orchestrator-ancestor` and passes its in-memory thread map. Every
 * wake (`notify_orchestrator`, child-halt notices), `get_orchestrator`, the
 * worktree turn reminder, and the desktop "Back to main agent" bar use it, so
 * they all name the same chat.
 */

/** Hop cap for parent and quota-continuation walks (the cycle guard backs it up). */
export const MAX_ORCHESTRATOR_ANCESTOR_HOPS = 16;

export type AncestorNode = Pick<
  Thread,
  | 'id'
  | 'title'
  | 'parentThreadId'
  | 'sourceType'
  | 'repoPath'
  | 'status'
  | 'quotaContinuationIds'
  | 'createdAt'
  | 'subOrchestrator'
> &
  Partial<Pick<Thread, 'reviewRequestedBy'>>;

export type OrchestratorAncestorSkip =
  | 'no-parent'
  | 'not-found'
  | 'no-orchestrator'
  | 'archived'
  | 'cycle'
  | 'too-deep'
  | 'self';

export type OrchestratorAncestor<T> =
  | {
      ok: true;
      /** Chat to wake: the nearest orchestration ancestor, or its live quota continuation. */
      orchestrator: T;
      /** The child's direct parent when it is not the orchestration chat (fork / stack layer). */
      via: T | null;
    }
  | { ok: false; reason: 'archived'; orchestrator: T; via: T | null }
  | { ok: false; reason: Exclude<OrchestratorAncestorSkip, 'archived'> };

/**
 * Nearest orchestration chat above `child`. `fork_workspace` and PR stack
 * layers parent a chat to the worktree chat it came from, so the
 * orchestrator can be a grandparent or further up. Archived worktree chats
 * on the way still describe lineage, so the walk passes through them. An
 * archived orchestrator does not wake (`reason: 'archived'` still names it) —
 * unless a live quota continuation of it exists, which is where the user is
 * working now. A quota continuation's parent link is its earlier self; the walk
 * passes through that chain to whoever the chain head reports to (`self` when
 * there is no one, as for a top-level orchestrator). An orchestrator reports
 * up only when its chain head is a `create_orchestrator` chat
 * (`subOrchestrator`): a fork of an orchestrator points at its source but is a
 * top-level orchestrator, so it wakes no one (`org-tree.ts` draws it the same way).
 * A Review chat `request_review` opened for an orchestrator reports to that
 * requester first (`reviewRequestedBy`, or its live quota continuation), even
 * when the workspace belongs to someone else or to no one; an archived
 * requester falls back to the parent walk.
 */
export function resolveOrchestratorAncestor<T extends AncestorNode>(
  child: Pick<T, 'id' | 'parentThreadId'> &
    Partial<Pick<T, 'sourceType' | 'repoPath' | 'subOrchestrator' | 'reviewRequestedBy'>>,
  find: (id: string) => T | null | undefined,
): OrchestratorAncestor<T> {
  const requester = child.reviewRequestedBy?.trim() ? find(child.reviewRequestedBy.trim()) : null;
  if (requester && requester.id !== child.id && isOrchestratorThread(requester)) {
    const live = liveContinuationTip(requester, find) ?? requester;
    if (live.status !== 'archived') return { ok: true, orchestrator: live, via: null };
  }
  let nextId = child.parentThreadId?.trim();
  if (!nextId) return { ok: false, reason: 'no-parent' };
  const seen = new Set<string>([child.id]);
  let via: T | null = null;
  /** Passed the child's own earlier quota-chain members (a continuation's parent is its earlier self). */
  let ownChain = false;
  /** Orchestrator child: the head of its own quota chain so far (its marker decides whether it reports up). */
  let head: { subOrchestrator?: boolean } | null =
    isOrchestratorThread(child as Pick<Thread, 'sourceType' | 'repoPath'>) ? child : null;
  for (let hop = 0; hop < MAX_ORCHESTRATOR_ANCESTOR_HOPS && nextId; hop++) {
    if (seen.has(nextId)) return { ok: false, reason: 'cycle' };
    seen.add(nextId);
    const node = find(nextId);
    if (!node) return { ok: false, reason: ownChain ? 'self' : hop === 0 ? 'not-found' : 'no-orchestrator' };
    const target = isOrchestratorThread(node) ? (liveContinuationTip(node, find) ?? node) : null;
    if (target?.id === child.id) {
      // `node` is this chat before a quota failover. Keep climbing from it, so a
      // continued sub-orchestrator still wakes the orchestrator it reports to.
      ownChain = true;
      head = node;
      nextId = node.parentThreadId?.trim();
      continue;
    }
    // An orchestration fork (parent link, no marker) is top level: it reports to no one.
    if (head && !head.subOrchestrator) return { ok: false, reason: ownChain ? 'self' : 'no-parent' };
    if (target) {
      if (target.status === 'archived') {
        return { ok: false, reason: 'archived', orchestrator: target, via };
      }
      return { ok: true, orchestrator: target, via };
    }
    via ??= node;
    nextId = node.parentThreadId?.trim();
  }
  return { ok: false, reason: nextId ? 'too-deep' : ownChain ? 'self' : 'no-orchestrator' };
}

/**
 * The orchestration chat to show as "connected" — the wake target, or the
 * archived orchestrator that would have been one. Null for orchestration
 * chats themselves and for chats with no orchestration ancestor.
 */
export function connectedOrchestrator<T extends AncestorNode>(
  thread: T,
  find: (id: string) => T | null | undefined,
): T | null {
  if (isOrchestratorThread(thread)) return null;
  const r = resolveOrchestratorAncestor(thread, find);
  return r.ok || r.reason === 'archived' ? r.orchestrator : null;
}

/**
 * Every quota continuation of `orch` (not `orch` itself), following the
 * forward links (`quotaContinuationIds`) to the end of the chain. Archived
 * continuations stay in the list — they still describe lineage. Cycle-safe and
 * hop-capped; no thread-store scan.
 */
export function quotaContinuations<T extends Pick<AncestorNode, 'id' | 'sourceType' | 'repoPath' | 'quotaContinuationIds'>>(
  orch: T,
  find: (id: string) => T | null | undefined,
): T[] {
  const seen = new Set<string>([orch.id]);
  const out: T[] = [];
  let frontier: T[] = [orch];
  for (let hop = 0; hop < MAX_ORCHESTRATOR_ANCESTOR_HOPS && frontier.length > 0; hop++) {
    const next: T[] = [];
    for (const node of frontier) {
      for (const id of node.quotaContinuationIds ?? []) {
        if (seen.has(id)) continue;
        seen.add(id);
        const t = find(id);
        if (!t || !isOrchestratorThread(t)) continue;
        next.push(t);
        out.push(t);
      }
    }
    frontier = next;
  }
  return out;
}

/**
 * The one definition of a quota chain's tip: the newest live continuation of
 * `orch` (through archived ones), or null when there is none. Children keep
 * pointing at the chat that hit its quota; the continuation is the one the
 * user is using. Wakes, list_org, peer notes and the org chart use it.
 */
export function liveContinuationTip<T extends AncestorNode>(
  orch: T,
  find: (id: string) => T | null | undefined,
): T | null {
  let tip: T | null = null;
  for (const t of quotaContinuations(orch, find)) {
    if (t.status === 'archived') continue;
    // Walk order is link depth, so a same-millisecond tie goes to the later link.
    if (!tip || (t.createdAt ?? '') >= (tip.createdAt ?? '')) tip = t;
  }
  return tip;
}
