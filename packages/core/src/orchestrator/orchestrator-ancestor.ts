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
>;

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
 * working now.
 */
export function resolveOrchestratorAncestor<T extends AncestorNode>(
  child: Pick<T, 'id' | 'parentThreadId'>,
  find: (id: string) => T | null | undefined,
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
      const target = liveContinuationTip(node, find) ?? node;
      if (target.id === child.id) return { ok: false, reason: 'self' };
      if (target.status === 'archived') {
        return { ok: false, reason: 'archived', orchestrator: target, via };
      }
      return { ok: true, orchestrator: target, via };
    }
    via ??= node;
    nextId = node.parentThreadId?.trim();
  }
  return { ok: false, reason: nextId ? 'too-deep' : 'no-orchestrator' };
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
 * user is using. Wakes, `findRootOrchestrator`, and the org chart all use it.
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
