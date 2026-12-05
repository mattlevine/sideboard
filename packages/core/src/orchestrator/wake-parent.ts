import { isOrchestratorThread } from '../store/orchestrator-thread.js';
import type { Thread } from '../types/thread.js';
import {
  resolveOrchestratorAncestor,
  type AncestorNode,
  type OrchestratorAncestor,
} from './orchestrator-ancestor.js';

/** Pure (no Node or store imports), like `orchestrator-ancestor.ts`. */
export type WakeNode = AncestorNode & Pick<Thread, 'rootOrchestrator'>;

export type WakeTarget<T> =
  | OrchestratorAncestor<T>
  /** The target is the Chief of Staff and the child is an orchestrator under it. */
  | { ok: false; reason: 'front-desk'; orchestrator: T; via: T | null };

/**
 * The one rule for automatic wakes: which chat, if any, Sideboard may `send`
 * into because of `child`'s state (halt notice, ask_user / notify_orchestrator,
 * a finished report, a GitHub edge, a listener). Every wake path asks this.
 *
 * The target is `resolveOrchestratorAncestor`'s (nearest orchestration
 * ancestor, followed to its live quota continuation). On top of that the
 * Chief of Staff is a front desk: an orchestrator never wakes it — its errors
 * and asks surface to the person on the sidebar instead. A workspace the
 * Chief of Staff opened itself (create_workspace) still wakes it.
 *
 * Every chat in the Chief of Staff's quota chain carries `rootOrchestrator`
 * (quota failover copies it to each continuation), so checking the resolved
 * target covers a child parented to any member of that chain.
 */
export function resolveWakeTarget<T extends WakeNode>(
  child: Pick<T, 'id' | 'parentThreadId' | 'sourceType' | 'repoPath'>,
  find: (id: string) => T | null | undefined,
): WakeTarget<T> {
  const target = resolveOrchestratorAncestor(child, find);
  if (target.ok && isOrchestratorThread(child) && target.orchestrator.rootOrchestrator) {
    return { ok: false, reason: 'front-desk', orchestrator: target.orchestrator, via: target.via };
  }
  return target;
}

export function shouldWakeParent<T extends WakeNode>(
  child: Pick<T, 'id' | 'parentThreadId' | 'sourceType' | 'repoPath'>,
  find: (id: string) => T | null | undefined,
): boolean {
  return resolveWakeTarget(child, find).ok;
}
